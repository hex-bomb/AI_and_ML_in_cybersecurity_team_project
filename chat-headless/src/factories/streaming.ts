import {
  combine,
  createEffect,
  createEvent,
  createStore,
  sample,
  scopeBind,
} from "effector";
import type { Effect, EventCallable, Store } from "effector";
import type {
  AssistantReply,
  ChatId,
  Message,
  Outgoing,
  ReplyFailure,
  StreamingApi,
} from "../types";
import { NO_MEDIA } from "../types";
import {
  assertTailOpen,
  failureKind,
  hasReplyContent,
  sealTail,
  without,
} from "../util";
import type { ChatCoreModel } from "./core";

export interface StreamConfig {
  api: StreamingApi;
  schedule?: (run: () => void) => void;
  now?: () => string;
  describeError?: (error: unknown) => string;
}

export interface StreamingLayer {
  $streamText: Store<Record<ChatId, string>>;
  $streamingChats: Store<Record<ChatId, boolean>>;
  $streamPreview: Store<Message | null>;
  $liveMessages: Store<Message[]>;
  $isStreaming: Store<boolean>;
  streamChunk: EventCallable<{ chatId: ChatId; text: string }>;
  streamFinished: EventCallable<AssistantReply>;
  streamFailed: EventCallable<ReplyFailure>;
  cancelStreamRequested: EventCallable<ChatId>;
  startStreamFx: Effect<Outgoing, void, Error>;
  dispose: EventCallable<void>;
}

const defaultSchedule = (run: () => void): void => {
  if (typeof requestAnimationFrame === "function")
    requestAnimationFrame(() => run());
  else setTimeout(run, 16);
};

interface StreamStart {
  outgoing: Outgoing;
  startedAt: string;
  token: number;
}

export const withStreaming = <T extends ChatCoreModel<any>>(
  model: T,
  config: StreamConfig
): T & StreamingLayer => {
  assertTailOpen(model);
  sealTail(model);

  // One store update per frame, not per token.
  const schedule = config.schedule ?? defaultSchedule;
  const now = config.now ?? (() => new Date().toISOString());
  const describeError =
    config.describeError ??
    ((error: unknown) =>
      error instanceof Error ? error.message : "Request failed");

  const $streamText = createStore<Record<ChatId, string>>({});
  const $streamingChats = createStore<Record<ChatId, boolean>>({});
  const $streamStartedAt = createStore<Record<ChatId, string>>({});
  const $streamToken = createStore<Record<ChatId, number>>({});

  const streamStarted = createEvent<StreamStart>();
  const streamStopped = createEvent<ChatId>();
  const streamChunk = createEvent<{ chatId: ChatId; text: string }>();
  const streamFinished = createEvent<AssistantReply>();
  const streamFailed = createEvent<ReplyFailure>();
  const streamCancelled = createEvent<{ chatId: ChatId; text: string }>();
  const cancelStreamRequested = createEvent<ChatId>();
  const dispose = createEvent();

  const startStreamFx = createEffect((outgoing: Outgoing): Promise<void> => {
    // Bound to the caller's fork scope, or callbacks leak across scopes.
    const emitChunk = scopeBind(streamChunk, { safe: true });
    const emitDone = scopeBind(streamFinished, { safe: true });
    const emitError = scopeBind(streamFailed, { safe: true });
    const emitCancel = scopeBind(streamCancelled, { safe: true });

    let buffered = "";
    let received = "";
    let scheduled = false;
    let settled = false;

    const flush = (): void => {
      if (!buffered) return;
      const text = buffered;
      buffered = "";
      emitChunk({ chatId: outgoing.chatId, text });
    };

    const push = (text: string): void => {
      buffered += text;
      received += text;
      if (scheduled) return;
      scheduled = true;
      schedule(() => {
        scheduled = false;
        flush();
      });
    };

    // Exactly one terminal callback wins.
    const claim = (): boolean => {
      if (settled) return false;
      settled = true;
      flush();
      return true;
    };

    const fail = (error: unknown): void => {
      if (claim())
        emitError({
          chatId: outgoing.chatId,
          text: outgoing.text,
          reason: describeError(error),
          kind: failureKind(error),
          attachments: outgoing.attachments,
        });
    };

    const started = config.api.startStream(outgoing, {
      onChunk: push,
      onDone: (reply) => {
        if (claim()) emitDone({ ...reply, chatId: outgoing.chatId });
      },
      onError: fail,
    });

    return Promise.resolve(started).then(() => {
      if (claim()) emitCancel({ chatId: outgoing.chatId, text: received });
    }, fail);
  });

  $streamText
    .on(streamStarted, (texts, { outgoing }) => ({
      ...texts,
      [outgoing.chatId]: "",
    }))
    .on(streamChunk, (texts, { chatId, text }) =>
      chatId in texts
        ? { ...texts, [chatId]: (texts[chatId] ?? "") + text }
        : texts
    )
    .on(streamStopped, without)
    .reset([model.sessionClosed, model.contextChanged]);

  $streamingChats
    .on(streamStarted, (chats, { outgoing }) => ({
      ...chats,
      [outgoing.chatId]: true,
    }))
    .on(streamStopped, without)
    .reset([model.sessionClosed, model.contextChanged]);

  $streamStartedAt
    .on(streamStarted, (times, { outgoing, startedAt }) => ({
      ...times,
      [outgoing.chatId]: startedAt,
    }))
    .on(streamStopped, without)
    .reset([model.sessionClosed, model.contextChanged]);

  $streamToken
    .on(streamStarted, (tokens, { outgoing, token }) => ({
      ...tokens,
      [outgoing.chatId]: token,
    }))
    .reset([model.sessionClosed, model.contextChanged]);

  // Not cleared on stop: the terminal sample of the same event still reads it.
  const $outgoing = createStore<Record<ChatId, Outgoing>>({})
    .on(streamStarted, (byChat, { outgoing }) => ({
      ...byChat,
      [outgoing.chatId]: outgoing,
    }))
    .reset([model.sessionClosed, model.contextChanged]);

  const fromCurrentSession = (
    state: { tokens: Record<ChatId, number>; session: number },
    chatId: ChatId
  ): boolean => state.tokens[chatId] === state.session;

  sample({
    clock: model.sendStage,
    source: $streamingChats,
    filter: (streaming, { chatId }) => !streaming[chatId],
    fn: (_, outgoing) => outgoing,
    target: startStreamFx,
  });
  sample({
    clock: startStreamFx,
    source: model.$session,
    fn: (token, outgoing): StreamStart => ({
      outgoing,
      startedAt: now(),
      token,
    }),
    target: streamStarted,
  });
  sample({
    clock: startStreamFx.fail,
    fn: ({ params, error }): ReplyFailure => ({
      chatId: params.chatId,
      text: params.text,
      reason: describeError(error),
      kind: failureKind(error),
      attachments: params.attachments,
    }),
    target: streamFailed,
  });

  sample({
    clock: [streamFinished, streamFailed, streamCancelled],
    source: { tokens: $streamToken, session: model.$session },
    filter: ({ tokens, session }, payload) =>
      tokens[payload.chatId] === session,
    fn: (_, payload) => payload.chatId,
    target: streamStopped,
  });
  sample({
    clock: streamFinished,
    source: { tokens: $streamToken, session: model.$session },
    filter: ({ tokens, session }, reply) =>
      fromCurrentSession({ tokens, session }, reply.chatId) &&
      hasReplyContent(reply),
    fn: (_, reply) => reply,
    target: model.assistantReplied,
  });
  // An empty answer is a failed delivery: keep the retry path.
  sample({
    clock: streamFinished,
    source: {
      tokens: $streamToken,
      session: model.$session,
      outgoing: $outgoing,
    },
    filter: ({ tokens, session }, reply) =>
      fromCurrentSession({ tokens, session }, reply.chatId) &&
      !hasReplyContent(reply),
    fn: ({ outgoing }, reply): ReplyFailure => ({
      chatId: reply.chatId,
      text: outgoing[reply.chatId]?.text ?? "",
      reason: "Empty answer",
      kind: "domain",
      attachments: outgoing[reply.chatId]?.attachments,
    }),
    target: model.replyFailed,
  });
  // An abort reported by the transport is a cancel, not an error.
  sample({
    clock: streamFailed,
    source: { tokens: $streamToken, session: model.$session },
    filter: ({ tokens, session }, failure) =>
      fromCurrentSession({ tokens, session }, failure.chatId) &&
      failure.kind === "abort",
    fn: (_, failure): { chatId: ChatId } => ({ chatId: failure.chatId }),
    target: model.replyCancelled,
  });
  sample({
    clock: streamFailed,
    source: { tokens: $streamToken, session: model.$session },
    filter: ({ tokens, session }, failure) =>
      fromCurrentSession({ tokens, session }, failure.chatId) &&
      failure.kind !== "abort",
    fn: (_, failure) => failure,
    target: model.replyFailed,
  });
  sample({
    clock: streamCancelled,
    source: { tokens: $streamToken, session: model.$session },
    filter: ({ tokens, session }, payload) =>
      fromCurrentSession({ tokens, session }, payload.chatId) &&
      payload.text.trim().length > 0,
    fn: (_, payload) => payload,
    target: model.assistantReplied,
  });
  sample({
    clock: streamCancelled,
    source: { tokens: $streamToken, session: model.$session },
    filter: ({ tokens, session }, payload) =>
      fromCurrentSession({ tokens, session }, payload.chatId) &&
      payload.text.trim().length === 0,
    fn: (_, payload): { chatId: ChatId } => ({ chatId: payload.chatId }),
    target: model.replyCancelled,
  });

  const abortFx = createEffect((chatId: ChatId) => {
    config.api.abort(chatId);
  });
  const abortAllFx = createEffect(() => {
    config.api.abortAll();
  });
  const disposeApiFx = createEffect(() => {
    config.api.dispose?.();
  });

  sample({ clock: cancelStreamRequested, target: abortFx });
  sample({ clock: model.chatCloseRequested, target: abortFx });
  sample({
    clock: [model.sessionClosed, model.contextChanged],
    target: abortAllFx,
  });
  sample({
    clock: dispose,
    target: [abortAllFx, model.sessionClosed, disposeApiFx],
  });
  sample({
    clock: [abortFx.failData, abortAllFx.failData],
    fn: describeError,
    target: model.errorReported,
  });

  const $streamPreview = combine(
    model.$currentChatId,
    $streamText,
    $streamingChats,
    $streamStartedAt,
    (chatId, texts, streaming, times): Message | null => {
      if (!chatId || !streaming[chatId]) return null;
      const text = texts[chatId] ?? "";
      const createdAt = times[chatId];
      if (!text || !createdAt) return null;
      return {
        id: `stream:${chatId}`,
        chatId,
        role: "assistant",
        text,
        createdAt,
        status: "streaming",
        media: NO_MEDIA,
      };
    }
  );

  // Convenience only: copies the whole list on every frame.
  const $liveMessages = combine(
    model.$messages,
    $streamPreview,
    (messages, preview) => (preview ? [...messages, preview] : messages)
  );

  const $isStreaming = combine(
    $streamingChats,
    model.$currentChatId,
    (streaming, chatId) => (chatId ? Boolean(streaming[chatId]) : false)
  );

  const layer = {
    ...model,
    $streamText,
    $streamingChats,
    $streamPreview,
    $liveMessages,
    $isStreaming,
    streamChunk,
    streamFinished,
    streamFailed,
    cancelStreamRequested,
    startStreamFx,
    dispose,
  } as T & StreamingLayer;
  return layer;
};
