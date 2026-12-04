import { allSettled, fork, scopeBind } from "effector";
import { describe, expect, it } from "vitest";
import { createChatCore } from "../src/factories/core";
import type { Attachment, Chat, ChatId, Message, Outgoing } from "../src/types";
import { chat, createFakeApi, tick } from "./fake-api";

const message = (
  id: string,
  chatId: ChatId,
  role: Message["role"],
  text: string
): Message => ({
  id,
  chatId,
  role,
  text,
  createdAt: "2024-01-01T00:00:00.000Z",
  media: { images: [], files: [], links: [] },
});

const attachment: Attachment = {
  id: "file-1",
  name: "report.pdf",
  size: 10,
  type: "application/pdf",
};

describe("core races", () => {
  it("keeps a reply that lands while a slow history load is in flight", async () => {
    let resolveHistory: (messages: Message[]) => void = () => {};
    const history = new Promise<Message[]>((resolve) => {
      resolveHistory = resolve;
    });
    const fake = createFakeApi({ chats: [chat("a")] });
    fake.api.getMessages = () => history;
    const model = createChatCore({ api: fake.api });
    const scope = fork({ values: [[model.$chats, [chat("a")]]] });

    scopeBind(model.chatSelected, { scope })("a");
    await tick();

    const submit = scopeBind(model.messageSubmitted, { scope });
    const reply = scopeBind(model.assistantReplied, { scope });
    submit({ text: "hi" });
    reply({ chatId: "a", text: "hello", id: "r1" });
    await tick();

    // the history response started before the local messages and lands after
    resolveHistory([message("h1", "a", "user", "old history")]);
    await tick();

    expect(
      scope.getState(model.$messages).map((item) => [item.role, item.text])
    ).toEqual([
      ["user", "old history"],
      ["user", "hi"],
      ["assistant", "hello"],
    ]);
  });

  it("drops a history response that arrives for a previous chat", async () => {
    const resolvers = new Map<ChatId, (messages: Message[]) => void>();
    const fake = createFakeApi();
    fake.api.getMessages = (chatId) =>
      new Promise<Message[]>((resolve) => resolvers.set(chatId, resolve));
    const model = createChatCore({ api: fake.api });
    const scope = fork({
      values: [[model.$chats, [chat("a"), chat("b")]]],
    });

    const select = scopeBind(model.chatSelected, { scope });
    select("a");
    select("b");
    await tick();

    resolvers.get("a")?.([message("a1", "a", "user", "from a")]);
    await tick();
    expect(scope.getState(model.$messages)).toEqual([]);

    resolvers.get("b")?.([message("b1", "b", "user", "from b")]);
    await tick();
    expect(scope.getState(model.$messages).map((item) => item.text)).toEqual([
      "from b",
    ]);
  });

  it("resets state and reloads chats for the new context", async () => {
    const contexts: string[] = [];
    const fake = createFakeApi();
    fake.api.listChats = async ({ contextId }) => {
      contexts.push(contextId);
      return [{ id: "c2", contextId, closed: false }];
    };
    const model = createChatCore({ api: fake.api, contextId: "ctx-1" });
    const scope = fork({
      values: [
        [model.$chats, [chat("a")]],
        [model.$currentChatId, "a"],
        [model.$messagesByChat, { a: [message("m1", "a", "user", "hello")] }],
        [model.$error, { chatId: null, kind: "unknown", message: "boom" }],
      ],
    });

    await allSettled(model.contextChanged, { scope, params: "ctx-2" });

    expect(scope.getState(model.$contextId)).toBe("ctx-2");
    expect(scope.getState(model.$currentChatId)).toBeNull();
    expect(scope.getState(model.$messages)).toEqual([]);
    expect(scope.getState(model.$error)).toBeNull();
    expect(contexts).toEqual(["ctx-2"]);
    expect(scope.getState(model.$chats).map((item) => item.id)).toEqual(["c2"]);
  });

  it("restores the selection when closing the chat fails", async () => {
    const fake = createFakeApi({ chats: [chat("a")] });
    fake.api.closeChat = async () => {
      throw new Error("no");
    };
    const model = createChatCore({
      api: fake.api,
      describeError: (error) => (error as Error).message,
    });
    const scope = fork({
      values: [
        [model.$chats, [chat("a")]],
        [model.$currentChatId, "a"],
      ],
    });

    await allSettled(model.chatCloseRequested, { scope, params: "a" });

    expect(scope.getState(model.$currentChatId)).toBe("a");
    expect(scope.getState(model.$error)?.message).toBe("no");
  });

  it("retries with the same attachments", async () => {
    const fake = createFakeApi({ chats: [chat("a")] });
    const model = createChatCore({ api: fake.api });
    const outgoing: Outgoing[] = [];
    model.sendStage.watch((payload) => outgoing.push(payload));
    const scope = fork({
      values: [
        [model.$chats, [chat("a")]],
        [model.$currentChatId, "a"],
      ],
    });

    const submit = scopeBind(model.messageSubmitted, { scope });
    const fail = scopeBind(model.replyFailed, { scope });
    const retry = scopeBind(model.messageRetryRequested, { scope });

    submit({ text: "", attachments: [attachment] });
    await tick();

    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]).toMatchObject({ chatId: "a", text: "" });
    expect(outgoing[0]?.attachments).toEqual([attachment]);
    const optimistic = scope.getState(model.$messages)[0] as Message & {
      attachments?: Attachment[];
    };
    expect(optimistic.attachments).toEqual([attachment]);

    fail({ chatId: "a", text: "", reason: "network" });
    await tick();
    retry("a");
    await tick();

    expect(outgoing.map((item) => [item.chatId, item.text])).toEqual([
      ["a", ""],
      ["a", ""],
    ]);
    expect(outgoing[0]?.attachments).toEqual([attachment]);
    expect(outgoing[0]?.clientId).toBe(outgoing[1]?.clientId);
    expect(scope.getState(model.$isBusy)).toBe(true);
  });

  it("accepts an empty text when an attachment is present", async () => {
    const fake = createFakeApi({ chats: [chat("a")] });
    const model = createChatCore({ api: fake.api });
    const outgoing: Outgoing[] = [];
    model.sendStage.watch((payload) => outgoing.push(payload));
    const scope = fork({
      values: [
        [model.$chats, [chat("a")]],
        [model.$currentChatId, "a"],
      ],
    });

    await allSettled(model.messageSubmitted, {
      scope,
      params: { text: "   ", attachments: [attachment] },
    });

    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]).toMatchObject({ chatId: "a", text: "" });
    expect(outgoing[0]?.attachments).toEqual([attachment]);
    expect(scope.getState(model.$messages)).toHaveLength(1);
  });

  it("keeps the newest chat list when responses arrive out of order", async () => {
    const resolvers: ((chats: Chat[]) => void)[] = [];
    const fake = createFakeApi();
    fake.api.listChats = () =>
      new Promise<Chat[]>((resolve) => resolvers.push(resolve));
    const model = createChatCore({ api: fake.api });
    const scope = fork();

    const open = scopeBind(model.sessionOpened, { scope });
    const refresh = scopeBind(model.chatsRefreshRequested, { scope });

    open();
    await tick();
    refresh();
    await tick();
    expect(resolvers).toHaveLength(2);

    resolvers[0]?.([chat("old")]);
    await tick();
    expect(scope.getState(model.$chats)).toEqual([]);

    resolvers[1]?.([chat("new")]);
    await tick();
    expect(scope.getState(model.$chats).map((item) => item.id)).toEqual([
      "new",
    ]);
  });

  it("aborts an in-flight history request on session close", async () => {
    let captured: AbortSignal | undefined;
    const fake = createFakeApi({ chats: [chat("a")] });
    fake.api.getMessages = (_chatId, options) =>
      new Promise<Message[]>((_resolve, reject) => {
        captured = options?.signal;
        options?.signal?.addEventListener("abort", () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        });
      });
    const model = createChatCore({ api: fake.api });
    const scope = fork({ values: [[model.$chats, [chat("a")]]] });

    scopeBind(model.chatSelected, { scope })("a");
    await tick();
    expect(captured).toBeDefined();

    await allSettled(model.sessionClosed, { scope });

    expect(captured?.aborted).toBe(true);
    expect(scope.getState(model.$currentChatId)).toBeNull();
  });

  it("keeps an answer that lands while another chat is open", async () => {
    const fake = createFakeApi({ chats: [chat("a"), chat("b")] });
    const model = createChatCore({ api: fake.api });
    const scope = fork();

    await allSettled(model.sessionOpened, { scope });
    await allSettled(model.chatSelected, { scope, params: "a" });
    await allSettled(model.messageSubmitted, {
      scope,
      params: { text: "вопрос" },
    });
    await allSettled(model.chatSelected, { scope, params: "b" });
    await allSettled(model.assistantReplied, {
      scope,
      params: { chatId: "a", text: "ответ" },
    });

    // Chat b is open: it must not show a's messages.
    expect(scope.getState(model.$messages)).toEqual([]);
    expect(
      scope.getState(model.$messagesByChat).a?.map((item) => item.text)
    ).toEqual(["вопрос", "ответ"]);

    // Returning to a shows the question and the guaranteed answer even while
    // the history request is in flight.
    void allSettled(model.chatSelected, { scope, params: "a" });
    await tick();
    await tick();
    expect(scope.getState(model.$messages).map((item) => item.text)).toEqual([
      "вопрос",
      "ответ",
    ]);
  });
});
