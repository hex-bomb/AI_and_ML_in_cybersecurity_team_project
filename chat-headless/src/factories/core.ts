import {
  combine,
  createEffect,
  createEvent,
  createStore,
  sample,
} from "effector";
import type {
  AssistantReply,
  Attachment,
  Chat,
  ChatApi,
  ChatFailure,
  ChatId,
  ChatMeta,
  Message,
  Outgoing,
  ReplyFailure,
} from "../types";
import { NO_MEDIA } from "../types";
import { isAbort, mergeHistory, toFailure, trimText, without } from "../util";

export interface ChatCoreConfig<M extends ChatMeta = ChatMeta> {
  api: ChatApi;
  contextId?: string;
  meta?: M;
  titleFromText?: (text: string) => string;
  now?: () => string;
  nextId?: () => string;
  describeError?: (error: unknown) => string;
}

export interface PendingMessage<M extends ChatMeta> {
  text: string;
  attachments?: Attachment[];
  meta?: Partial<M>;
}

export interface ListChatsParams<M extends ChatMeta = ChatMeta> {
  contextId: string;
  revision: number;
  token: number;
  meta: M;
}

export interface HistoryParams<M extends ChatMeta = ChatMeta> {
  chatId: ChatId;
  revision: number;
  token: number;
  meta: M;
  // Set when the request follows a chat switch: the cached list wins.
  keepLocal?: boolean;
}

export interface CreateChatParams<M extends ChatMeta = ChatMeta> {
  contextId: string;
  token: number;
  meta: M;
}

export interface CloseChatParams<M extends ChatMeta = ChatMeta> {
  chatId: ChatId;
  token: number;
  meta: M;
}

const files = (attachments?: Attachment[]): { attachments?: Attachment[] } =>
  attachments && attachments.length > 0 ? { attachments } : {};

const EMPTY_MESSAGES: Message[] = Object.freeze([]) as unknown as Message[];

// Core owns state and CRUD; delivery is a sender layer on `sendStage`.
export const createChatCore = <M extends ChatMeta = ChatMeta>(
  config: ChatCoreConfig<M>
) => {
  const contextId = config.contextId ?? "default";
  const titleFromText =
    config.titleFromText ?? ((text: string) => text.slice(0, 60));
  const now = config.now ?? (() => new Date().toISOString());
  const describeError =
    config.describeError ??
    ((error: unknown) =>
      error instanceof Error ? error.message : "Request failed");
  let idCounter = 0;
  const nextId =
    config.nextId ??
    (() => {
      const randomUUID = globalThis.crypto?.randomUUID;
      if (typeof randomUUID === "function")
        return randomUUID.call(globalThis.crypto);
      idCounter += 1;
      return `id-${Date.now().toString(36)}-${idCounter}`;
    });

  const sessionOpened = createEvent();
  const sessionClosed = createEvent();
  const metaChanged = createEvent<Partial<M>>();
  const chatsRefreshRequested = createEvent();
  const messagesRefreshRequested = createEvent();
  const chatSelected = createEvent<ChatId>();
  const chatCreationRequested = createEvent();
  const chatCloseRequested = createEvent<ChatId>();
  const contextChanged = createEvent<string>();
  const messageSubmitted = createEvent<{
    text: string;
    attachments?: Attachment[];
    meta?: Partial<M>;
  }>();
  const messageRetryRequested = createEvent<ChatId>();
  const messagePatched = createEvent<{
    messageId: string;
    patch: Partial<Message>;
  }>();
  const errorDismissed = createEvent();
  const errorReported = createEvent<ChatFailure | string>();

  const assistantReplied = createEvent<AssistantReply>();
  const replyFailed = createEvent<ReplyFailure>();
  const replyCancelled = createEvent<{ chatId: ChatId }>();
  const sendStage = createEvent<Outgoing<M>>();

  let listController: AbortController | null = null;
  const historyControllers = new Map<ChatId, AbortController>();
  let sessionController = new AbortController();
  const sessionSignal = (): AbortSignal => sessionController.signal;

  const listChatsFx = createEffect(
    ({ contextId: id, meta }: ListChatsParams<M>) => {
      listController?.abort();
      const controller = new AbortController();
      listController = controller;
      return config.api
        .listChats({ contextId: id }, { signal: controller.signal, meta })
        .finally(() => {
          if (listController === controller) listController = null;
        });
    }
  );
  const getMessagesFx = createEffect(({ chatId, meta }: HistoryParams<M>) => {
    for (const controller of historyControllers.values()) controller.abort();
    historyControllers.clear();
    const controller = new AbortController();
    historyControllers.set(chatId, controller);
    return config.api
      .getMessages(chatId, { signal: controller.signal, meta })
      .finally(() => {
        if (historyControllers.get(chatId) === controller)
          historyControllers.delete(chatId);
      });
  });
  const createChatFx = createEffect(
    ({ contextId: id, meta }: CreateChatParams<M>) =>
      config.api.createChat(
        { contextId: id },
        { signal: sessionSignal(), meta }
      )
  );
  const closeChatFx = createEffect(({ chatId, meta }: CloseChatParams<M>) =>
    config.api.closeChat(chatId, { signal: sessionSignal(), meta })
  );

  const abortRequestsFx = createEffect(() => {
    const error = new Error("aborted");
    error.name = "AbortError";
    sessionController.abort(error);
    sessionController = new AbortController();
    listController?.abort();
    listController = null;
    for (const controller of historyControllers.values()) controller.abort();
    historyControllers.clear();
  });

  sample({
    clock: [sessionClosed, contextChanged],
    fn: () => undefined,
    target: abortRequestsFx,
  });

  const $chats = createStore<Chat[]>([]);
  const $chatsLoading = createStore(false).on(
    listChatsFx.pending,
    (_, pending) => pending
  );
  const $currentChatId = createStore<ChatId | null>(null);
  const $messagesLoading = createStore(false).on(
    getMessagesFx.pending,
    (_, pending) => pending
  );
  const $contextId = createStore<string>(contextId);
  const $meta = createStore<M>(config.meta ?? ({} as M))
    .on(metaChanged, (meta, patch) => ({ ...meta, ...patch }))
    .reset(sessionClosed);
  const $error = createStore<ChatFailure | null>(null);
  const $awaitingReply = createStore<Record<ChatId, boolean>>({});
  const $lastFailedSend = createStore<Record<ChatId, Outgoing<M>>>({});
  // Session token: results from an older session are dropped.
  const $session = createStore(0).on(
    [sessionOpened, sessionClosed, contextChanged],
    (token) => token + 1
  );

  const chatRetitled = createEvent<{ chatId: ChatId; title: string }>();
  const chatCreated = createEvent<{
    chat: Chat;
    message: PendingMessage<M> | null;
  }>();
  const messageAdded = createEvent<{ message: Message }>();
  const messagesSettled = createEvent<{ chatId: ChatId; ok: boolean }>();
  const historyLoaded = createEvent<{ chatId: ChatId; messages: Message[] }>();
  const messageAccepted = createEvent<Outgoing<M> & { fresh?: boolean }>();
  const retryAccepted = createEvent<Outgoing<M>>();
  const replyFailedHandled = createEvent<{
    chatId: ChatId;
    last: Outgoing<M>;
  }>();
  const failureReported = createEvent<{
    chatId: ChatId | null;
    error: unknown;
  }>();
  const closedChatRestored = createEvent<ChatId>();
  const $pendingMessage = createStore<PendingMessage<M> | null>(null);

  // Local mutations invalidate an in-flight history replacement.
  const $revision = createStore(0)
    .on(chatSelected, (revision) => revision + 1)
    .on(messageAdded, (revision) => revision + 1)
    .on(messagePatched, (revision) => revision + 1)
    .on(messagesSettled, (revision) => revision + 1)
    .on(retryAccepted, (revision) => revision + 1)
    .on(sessionClosed, (revision) => revision + 1)
    .on(contextChanged, (revision) => revision + 1);

  const $listRevision = createStore(0).on(
    listChatsFx,
    (_, { revision }) => revision
  );

  const $inflight = createStore<Record<ChatId, Outgoing<M>>>({})
    .on(
      [messageAccepted, retryAccepted],
      (map, { chatId, text, attachments, clientId, meta }) => ({
        ...map,
        [chatId]: { chatId, text, ...files(attachments), clientId, meta },
      })
    )
    .on([assistantReplied, replyCancelled], (map, { chatId }) =>
      without(map, chatId)
    )
    .on(replyFailedHandled, (map, { chatId }) => without(map, chatId))
    .reset([sessionClosed, contextChanged]);

  $chats
    .on(chatCreated, (chats, { chat }) => [
      chat,
      ...chats.filter((item) => item.id !== chat.id),
    ])
    .on(chatCloseRequested, (chats, chatId) =>
      chats.filter((item) => item.id !== chatId)
    )
    .on(chatRetitled, (chats, { chatId, title }) =>
      chats.some((item) => item.id === chatId && !item.title)
        ? chats.map((item) =>
            item.id === chatId && !item.title ? { ...item, title } : item
          )
        : chats
    )
    .reset([contextChanged, sessionClosed]);

  sample({
    clock: [sessionOpened, chatsRefreshRequested, contextChanged],
    source: {
      contextId: $contextId,
      revision: $listRevision,
      token: $session,
      meta: $meta,
    },
    fn: ({ contextId: id, revision, token, meta }) => ({
      contextId: id,
      revision: revision + 1,
      token,
      meta,
    }),
    target: listChatsFx,
  });
  sample({
    clock: listChatsFx.done,
    source: { revision: $listRevision, token: $session },
    filter: ({ revision, token }, { params }) =>
      token === params.token && revision === params.revision,
    fn: (_, { result }) => result,
    target: $chats,
  });

  sample({
    clock: listChatsFx.fail,
    source: $session,
    filter: (token, { params, error }) =>
      token === params.token && !isAbort(error),
    fn: (_, { error }) => ({ chatId: null, error }),
    target: failureReported,
  });

  sample({
    clock: chatCreationRequested,
    source: { contextId: $contextId, token: $session, meta: $meta },
    fn: ({ contextId: id, token, meta }): CreateChatParams<M> => ({
      contextId: id,
      token,
      meta,
    }),
    target: createChatFx,
  });

  sample({
    clock: chatCloseRequested,
    source: { token: $session, meta: $meta },
    fn: ({ token, meta }, chatId): CloseChatParams<M> => ({
      chatId,
      token,
      meta,
    }),
    target: closeChatFx,
  });

  sample({
    clock: closeChatFx.fail,
    source: $session,
    filter: (token, { params, error }) =>
      token === params.token && !isAbort(error),
    fn: (_, { error }) => ({ chatId: null, error }),
    target: failureReported,
  });
  sample({
    clock: closeChatFx.fail,
    source: {
      token: $session,
      contextId: $contextId,
      revision: $listRevision,
      meta: $meta,
    },
    filter: (state, { params }) => state.token === params.token,
    fn: ({ contextId: id, revision, token, meta }): ListChatsParams<M> => ({
      contextId: id,
      revision: revision + 1,
      token,
      meta,
    }),
    target: listChatsFx,
  });
  sample({
    clock: closeChatFx.fail,
    source: { current: $currentChatId, token: $session },
    filter: ({ current, token }, { params, error }) =>
      current === null && token === params.token && !isAbort(error),
    fn: (_, { params }) => params.chatId,
    target: closedChatRestored,
  });
  sample({
    clock: closedChatRestored,
    source: { revision: $revision, token: $session, meta: $meta },
    fn: ({ revision, token, meta }, chatId): HistoryParams<M> => ({
      chatId,
      revision,
      token,
      meta,
      keepLocal: false,
    }),
    target: getMessagesFx,
  });

  $currentChatId
    .on(chatSelected, (_, chatId) => chatId)
    .on(chatCreated, (_, { chat }) => chat.id)
    .on(closedChatRestored, (_, chatId) => chatId)
    .on(chatCloseRequested, (current, chatId) =>
      current === chatId ? null : current
    )
    .reset([sessionClosed, contextChanged]);

  // Per chat, so a background answer is not thrown away.
  const $messagesByChat = createStore<Record<ChatId, Message[]>>({})
    .on(messageAdded, (byChat, { message }) => {
      const list = byChat[message.chatId] ?? EMPTY_MESSAGES;
      const next = list.some((item) => item.id === message.id)
        ? list.map((item) => (item.id === message.id ? message : item))
        : [...list, message];
      return { ...byChat, [message.chatId]: next };
    })
    .on(messagePatched, (byChat, { messageId, patch }) => {
      let changed = false;
      const next: Record<ChatId, Message[]> = {};
      for (const [chatId, list] of Object.entries(byChat)) {
        const patched = list.map((message) =>
          message.id === messageId ? { ...message, ...patch } : message
        );
        if (patched.some((message, index) => message !== list[index])) {
          changed = true;
          next[chatId] = patched;
        } else next[chatId] = list;
      }
      return changed ? next : byChat;
    })
    .on(messagesSettled, (byChat, { chatId, ok }) => {
      const list = byChat[chatId];
      if (!list) return byChat;
      let changed = false;
      const next = list.map((message) => {
        if (message.status !== "sending") return message;
        changed = true;
        return ok
          ? { ...message, status: undefined }
          : { ...message, status: "error" as const };
      });
      return changed ? { ...byChat, [chatId]: next } : byChat;
    })
    .on(retryAccepted, (byChat, { chatId, clientId }) => {
      const list = byChat[chatId];
      if (!list) return byChat;
      let changed = false;
      const next = list.map((message) => {
        if (message.id !== clientId || message.status !== "error")
          return message;
        changed = true;
        return { ...message, status: "sending" as const };
      });
      return changed ? { ...byChat, [chatId]: next } : byChat;
    })
    .on(historyLoaded, (byChat, { chatId, messages }) => ({
      ...byChat,
      [chatId]: messages,
    }))
    .on(chatCloseRequested, (byChat, chatId) => without(byChat, chatId))
    .reset([sessionClosed, contextChanged]);

  // What a widget renders: the open chat only.
  const $messages = combine($messagesByChat, $currentChatId, (byChat, chatId) =>
    chatId ? byChat[chatId] ?? EMPTY_MESSAGES : EMPTY_MESSAGES
  );

  // keepLocal: show the cached list while history reloads.
  sample({
    clock: chatSelected,
    source: { revision: $revision, token: $session, meta: $meta },
    fn: ({ revision, token, meta }, chatId): HistoryParams<M> => ({
      chatId,
      revision,
      token,
      meta,
      keepLocal: true,
    }),
    target: getMessagesFx,
  });
  sample({
    clock: messagesRefreshRequested,
    source: {
      chatId: $currentChatId,
      revision: $revision,
      token: $session,
      meta: $meta,
    },
    filter: ({ chatId }) => chatId !== null,
    fn: ({ chatId, revision, token, meta }): HistoryParams<M> => ({
      chatId: chatId as ChatId,
      revision,
      token,
      meta,
      keepLocal: false,
    }),
    target: getMessagesFx,
  });

  // Merge when local messages changed while the request flew.
  sample({
    clock: getMessagesFx.done,
    source: {
      currentChatId: $currentChatId,
      revision: $revision,
      token: $session,
      messages: $messages,
    },
    filter: ({ currentChatId, token }, { params }) =>
      currentChatId === params.chatId && token === params.token,
    fn: (
      { revision, messages },
      { params, result }
    ): {
      chatId: ChatId;
      messages: Message[];
    } => ({
      chatId: params.chatId,
      messages: mergeHistory(
        messages,
        result,
        params.keepLocal || revision !== params.revision
      ),
    }),
    target: historyLoaded,
  });
  sample({
    clock: getMessagesFx.fail,
    source: $session,
    filter: (token, { params, error }) =>
      token === params.token && !isAbort(error),
    fn: (_, { params, error }) => ({ chatId: params.chatId, error }),
    target: failureReported,
  });

  sample({
    clock: getMessagesFx.done,
    source: $chats,
    filter: (chats, { params, result }) =>
      !chats.find((chat) => chat.id === params.chatId)?.title &&
      result.some((message) => message.role === "user"),
    fn: (_, { params, result }) => ({
      chatId: params.chatId,
      title: titleFromText(
        result.find((message) => message.role === "user")?.text ?? ""
      ),
    }),
    target: chatRetitled,
  });

  sample({
    clock: messageSubmitted,
    source: {
      chatId: $currentChatId,
      awaiting: $awaitingReply,
      creating: createChatFx.pending,
      meta: $meta,
    },
    filter: ({ chatId, awaiting, creating }, { text, attachments }) =>
      (trimText(text).length > 0 || (attachments?.length ?? 0) > 0) &&
      !creating &&
      chatId !== null &&
      !awaiting[chatId],
    fn: (
      { chatId, meta },
      { text, attachments, meta: patch }
    ): Outgoing<M> => ({
      chatId: chatId as ChatId,
      text: trimText(text),
      ...files(attachments),
      clientId: nextId(),
      meta: { ...meta, ...patch },
    }),
    target: messageAccepted,
  });

  sample({
    clock: messageSubmitted,
    source: { chatId: $currentChatId, creating: createChatFx.pending },
    filter: ({ chatId, creating }, { text, attachments }) =>
      !chatId &&
      !creating &&
      (trimText(text).length > 0 || (attachments?.length ?? 0) > 0),
    fn: (_, { text, attachments, meta }): PendingMessage<M> => ({
      text: trimText(text),
      ...files(attachments),
      meta,
    }),
    target: $pendingMessage,
  });
  sample({
    clock: messageSubmitted,
    source: { chatId: $currentChatId, creating: createChatFx.pending },
    filter: ({ chatId, creating }, { text, attachments }) =>
      !chatId &&
      !creating &&
      (trimText(text).length > 0 || (attachments?.length ?? 0) > 0),
    target: chatCreationRequested,
  });

  sample({
    clock: createChatFx.done,
    source: { token: $session, pending: $pendingMessage },
    filter: ({ token }, { params }) => token === params.token,
    fn: (
      { pending },
      { result: chat }
    ): {
      chat: Chat;
      message: PendingMessage<M> | null;
    } => ({
      chat:
        pending && trimText(pending.text).length > 0
          ? { ...chat, title: titleFromText(trimText(pending.text)) }
          : chat,
      message: pending,
    }),
    target: chatCreated,
  });
  sample({
    clock: createChatFx.fail,
    source: $session,
    filter: (token, { params, error }) =>
      token === params.token && !isAbort(error),
    fn: (_, { error }) => ({ chatId: null, error }),
    target: failureReported,
  });
  $pendingMessage.reset(
    chatCreated,
    messageAccepted,
    sessionClosed,
    contextChanged
  );

  sample({
    clock: chatCreated,
    source: $meta,
    filter: ({ message }) => message !== null,
    fn: (meta, { chat, message }): Outgoing<M> & { fresh: true } => ({
      chatId: chat.id,
      text: message?.text ?? "",
      ...files(message?.attachments),
      clientId: nextId(),
      meta: { ...meta, ...message?.meta },
      fresh: true,
    }),
    target: messageAccepted,
  });

  $awaitingReply
    .on([messageAccepted, retryAccepted], (awaiting, { chatId }) => ({
      ...awaiting,
      [chatId]: true,
    }))
    .on(assistantReplied, (awaiting, { chatId }) => without(awaiting, chatId))
    .on(replyFailed, (awaiting, { chatId }) => without(awaiting, chatId))
    .on(replyCancelled, (awaiting, { chatId }) => without(awaiting, chatId))
    .reset([sessionClosed, contextChanged]);

  sample({
    clock: messageAccepted,
    source: $currentChatId,
    filter: (current, { chatId, fresh }) =>
      fresh === true || current === chatId,
    fn: (_, { chatId, text, attachments, clientId }) => ({
      message: {
        id: clientId,
        chatId,
        role: "user" as const,
        text,
        createdAt: now(),
        status: "sending" as const,
        media: NO_MEDIA,
        clientId,
        ...files(attachments),
      },
    }),
    target: messageAdded,
  });
  sample({
    clock: messageAccepted,
    source: $chats,
    filter: (chats, { chatId, text }) =>
      text.length > 0 && !chats.find((chat) => chat.id === chatId)?.title,
    fn: (_, { chatId, text }) => ({ chatId, title: titleFromText(text) }),
    target: chatRetitled,
  });
  sample({
    clock: messageAccepted,
    fn: ({ fresh: _fresh, ...outgoing }) => outgoing,
    target: sendStage,
  });

  // The reply belongs to its chat, not to the open one.
  sample({
    clock: assistantReplied,
    fn: (reply) => ({
      message: {
        id: reply.id ?? nextId(),
        chatId: reply.chatId,
        role: "assistant" as const,
        text: reply.text,
        createdAt: reply.createdAt ?? now(),
        rating: reply.rating ?? null,
        media: reply.media ?? NO_MEDIA,
        ...(reply.a2ui && reply.a2ui.length > 0 ? { a2ui: reply.a2ui } : {}),
      },
    }),
    target: messageAdded,
  });
  sample({
    clock: [assistantReplied, replyCancelled],
    fn: (payload): { chatId: ChatId; ok: true } => ({
      chatId: payload.chatId,
      ok: true,
    }),
    target: messagesSettled,
  });
  sample({
    clock: replyFailed,
    filter: (failure) => failure.kind !== "abort",
    fn: (failure): { chatId: ChatId; ok: false } => ({
      chatId: failure.chatId,
      ok: false,
    }),
    target: messagesSettled,
  });

  sample({
    clock: replyFailed,
    source: $inflight,
    filter: (_, failure) => failure.kind !== "abort",
    fn: (inflight, failure): { chatId: ChatId; last: Outgoing<M> } => ({
      chatId: failure.chatId,
      last: inflight[failure.chatId] ?? {
        chatId: failure.chatId,
        text: failure.text,
        clientId: nextId(),
        meta: {} as M,
      },
    }),
    target: replyFailedHandled,
  });

  sample({
    clock: replyFailed,
    filter: (failure) => failure.kind === "abort",
    fn: (failure): { chatId: ChatId } => ({ chatId: failure.chatId }),
    target: replyCancelled,
  });

  $lastFailedSend
    .on(replyFailedHandled, (map, { last }) => ({
      ...map,
      [last.chatId]: last,
    }))
    .on([assistantReplied, messageAccepted, retryAccepted], (map, { chatId }) =>
      without(map, chatId)
    )
    .reset([sessionClosed, contextChanged]);
  sample({
    clock: replyFailed,
    filter: (failure) => failure.kind !== "abort",
    fn: (failure): ChatFailure => ({
      chatId: failure.chatId,
      kind: failure.kind ?? "unknown",
      message: failure.reason,
    }),
    target: $error,
  });

  sample({
    clock: messageRetryRequested,
    source: {
      failed: $lastFailedSend,
      current: $currentChatId,
      awaiting: $awaitingReply,
    },
    filter: ({ failed, current, awaiting }, chatId) =>
      failed[chatId] !== undefined && current === chatId && !awaiting[chatId],
    fn: ({ failed }, chatId) => failed[chatId] as Outgoing<M>,
    target: retryAccepted,
  });

  sample({ clock: retryAccepted, target: sendStage });

  $contextId.on(contextChanged, (_, context) => context);

  sample({
    clock: failureReported,
    filter: ({ error }) => !isAbort(error),
    fn: ({ chatId, error }) => toFailure(error, chatId, describeError),
    target: $error,
  });
  sample({
    clock: errorReported,
    fn: (payload): ChatFailure =>
      typeof payload === "string"
        ? { chatId: null, kind: "domain", message: payload }
        : payload,
    target: $error,
  });

  $error.reset([sessionClosed, contextChanged, chatSelected, errorDismissed]);

  const $currentChat = combine(
    $chats,
    $currentChatId,
    (chats, chatId) => chats.find((chat) => chat.id === chatId) ?? null
  );
  const $isBusy = combine($awaitingReply, $currentChatId, (awaiting, chatId) =>
    chatId ? Boolean(awaiting[chatId]) : false
  );

  return {
    $chats,
    $chatsLoading,
    $currentChat,
    $currentChatId,
    $messages,
    $messagesByChat,
    $messagesLoading,
    $contextId,
    $meta,
    $session,
    $error,
    $isBusy,
    $awaitingReply,
    $lastFailedSend,
    $pendingMessage,

    sessionOpened,
    sessionClosed,
    metaChanged,
    chatsRefreshRequested,
    messagesRefreshRequested,
    chatSelected,
    chatCreationRequested,
    chatCloseRequested,
    contextChanged,
    messageSubmitted,
    messageRetryRequested,
    messagePatched,
    errorDismissed,
    errorReported,

    assistantReplied,
    replyFailed,
    replyCancelled,
    sendStage,

    listChatsFx,
    getMessagesFx,
    createChatFx,
    closeChatFx,
  };
};

export type ChatCoreModel<M extends ChatMeta = ChatMeta> = ReturnType<
  typeof createChatCore<M>
>;
