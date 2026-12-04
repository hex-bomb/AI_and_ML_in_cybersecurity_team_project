import { allSettled, fork, scopeBind } from "effector";
import { describe, expect, it, vi } from "vitest";
import { createChatCore } from "../src/factories/core";
import type { Message, Outgoing } from "../src/types";
import { chat, createFakeApi, tick } from "./fake-api";

const message = (id: string, role: Message["role"], text: string): Message => ({
  id,
  chatId: "a",
  role,
  text,
  createdAt: "2024-01-01T00:00:00.000Z",
  media: { images: [], files: [], links: [] },
});

const setup = (options: Parameters<typeof createFakeApi>[0] = {}) => {
  const fake = createFakeApi(options);
  const model = createChatCore({
    api: fake.api,
    describeError: (error) =>
      error instanceof Error ? error.message : "failed",
  });
  return { ...fake, model };
};

const sent = (model: ReturnType<typeof setup>["model"]) => {
  const events: Outgoing[] = [];
  model.sendStage.watch((outgoing) => events.push(outgoing));
  return events;
};

describe("core", () => {
  it("creates a chat for the first message and sends it", async () => {
    const { model } = setup();
    const outgoing = sent(model);
    const scope = fork();

    await allSettled(model.messageSubmitted, {
      scope,
      params: { text: "  привет  " },
    });

    expect(scope.getState(model.$chats)).toHaveLength(1);
    expect(scope.getState(model.$currentChatId)).toBe("created");
    expect(scope.getState(model.$messages)).toMatchObject([
      { role: "user", text: "привет", status: "sending" },
    ]);
    expect(scope.getState(model.$isBusy)).toBe(true);
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]).toMatchObject({ chatId: "created", text: "привет" });
    expect(typeof outgoing[0]?.clientId).toBe("string");
    expect(outgoing[0]?.meta).toEqual({});
  });

  it("appends the reply and clears the busy flag", async () => {
    const { model } = setup();
    const scope = fork({
      values: [
        [model.$chats, [chat("a")]],
        [model.$currentChatId, "a"],
      ],
    });

    await allSettled(model.messageSubmitted, { scope, params: { text: "hi" } });
    await allSettled(model.assistantReplied, {
      scope,
      params: { chatId: "a", text: "hello", id: "m2" },
    });

    expect(
      scope
        .getState(model.$messages)
        .map((item) => [item.role, item.text, item.status])
    ).toEqual([
      ["user", "hi", undefined],
      ["assistant", "hello", undefined],
    ]);
    expect(scope.getState(model.$isBusy)).toBe(false);
  });

  it("retries only the failed message that is being resent", async () => {
    const { model } = setup();
    const scope = fork({
      values: [
        [model.$chats, [chat("a")]],
        [model.$currentChatId, "a"],
      ],
    });

    await allSettled(model.messageSubmitted, {
      scope,
      params: { text: "first" },
    });
    await allSettled(model.replyFailed, {
      scope,
      params: { chatId: "a", text: "first", reason: "down" },
    });
    await allSettled(model.messageSubmitted, {
      scope,
      params: { text: "second" },
    });
    await allSettled(model.replyFailed, {
      scope,
      params: { chatId: "a", text: "second", reason: "down" },
    });

    await allSettled(model.messageRetryRequested, { scope, params: "a" });

    expect(
      scope.getState(model.$messages).map((item) => [item.text, item.status])
    ).toEqual([
      ["first", "error"],
      ["second", "sending"],
    ]);

    await allSettled(model.assistantReplied, {
      scope,
      params: { chatId: "a", text: "ok" },
    });

    // The older failure is not marked delivered by someone else's answer.
    expect(
      scope.getState(model.$messages).map((item) => [item.text, item.status])
    ).toEqual([
      ["first", "error"],
      ["second", undefined],
      ["ok", undefined],
    ]);
  });

  it("reloads history when closing the chat fails", async () => {
    const fake = createFakeApi({ chats: [chat("a")] });
    fake.api.closeChat = async () => {
      throw new Error("close down");
    };
    fake.api.getMessages = async () => [message("m1", "user", "from server")];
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
    expect(scope.getState(model.$messages).map((item) => item.text)).toEqual([
      "from server",
    ]);
    expect(scope.getState(model.$error)?.message).toBe("close down");
  });

  it("ignores a second submit while the first reply is pending", async () => {
    const { model } = setup();
    const outgoing = sent(model);
    const scope = fork({
      values: [
        [model.$chats, [chat("a")]],
        [model.$currentChatId, "a"],
      ],
    });

    await allSettled(model.messageSubmitted, {
      scope,
      params: { text: "first" },
    });
    await allSettled(model.messageSubmitted, {
      scope,
      params: { text: "second" },
    });

    expect(outgoing).toHaveLength(1);
    expect(scope.getState(model.$messages)).toHaveLength(1);
  });

  it("drops a stale history load when the chat changed", async () => {
    let resolveA: (value: Message[]) => void = () => {};
    const slowA = new Promise<Message[]>((resolve) => {
      resolveA = resolve;
    });

    const fake = createFakeApi({ chats: [chat("a"), chat("b")] });
    const model = createChatCore({
      api: {
        ...fake.api,
        getMessages: (chatId) =>
          chatId === "a"
            ? slowA
            : Promise.resolve([message("b1", "user", "from b")]),
      },
    });
    const scope = fork({ values: [[model.$chats, [chat("a"), chat("b")]]] });

    const select = scopeBind(model.chatSelected, { scope });
    select("a");
    select("b");

    resolveA([message("a1", "user", "from a")]);
    await tick();

    expect(scope.getState(model.$currentChatId)).toBe("b");
    expect(scope.getState(model.$messages).map((item) => item.text)).toEqual([
      "from b",
    ]);
  });

  it("marks the user message failed and retries the same text", async () => {
    const { model } = setup();
    const outgoing = sent(model);
    const scope = fork({
      values: [
        [model.$chats, [chat("a")]],
        [model.$currentChatId, "a"],
      ],
    });

    await allSettled(model.messageSubmitted, {
      scope,
      params: { text: "question" },
    });
    await allSettled(model.replyFailed, {
      scope,
      params: { chatId: "a", text: "question", reason: "network" },
    });

    expect(scope.getState(model.$messages)[0]).toMatchObject({
      role: "user",
      status: "error",
    });
    expect(scope.getState(model.$error)?.message).toBe("network");

    await allSettled(model.messageRetryRequested, { scope, params: "a" });

    expect(outgoing.map((item) => [item.chatId, item.text])).toEqual([
      ["a", "question"],
      ["a", "question"],
    ]);
    expect(outgoing[0]?.clientId).toBe(outgoing[1]?.clientId);
    expect(scope.getState(model.$messages)[0]).toMatchObject({
      status: "sending",
    });
    expect(scope.getState(model.$isBusy)).toBe(true);
  });

  it("stores a reply for a chat that is no longer current", async () => {
    const { model } = setup();
    const scope = fork({
      values: [
        [model.$chats, [chat("a"), chat("b")]],
        [model.$currentChatId, "b"],
      ],
    });

    await allSettled(model.assistantReplied, {
      scope,
      params: { chatId: "a", text: "late" },
    });

    expect(scope.getState(model.$messages)).toEqual([]);
    expect(
      scope.getState(model.$messagesByChat).a?.map((item) => item.text)
    ).toEqual(["late"]);
  });

  it("keeps two instances isolated", async () => {
    const first = setup();
    const second = setup();
    const scopeA = fork({
      values: [
        [first.model.$chats, [chat("a")]],
        [first.model.$currentChatId, "a"],
      ],
    });
    const scopeB = fork({
      values: [
        [second.model.$chats, [chat("b")]],
        [second.model.$currentChatId, "b"],
      ],
    });

    await allSettled(first.model.messageSubmitted, {
      scope: scopeA,
      params: { text: "one" },
    });
    await allSettled(second.model.messageSubmitted, {
      scope: scopeB,
      params: { text: "two" },
    });

    expect(
      scopeA.getState(first.model.$messages).map((item) => item.text)
    ).toEqual(["one"]);
    expect(
      scopeB.getState(second.model.$messages).map((item) => item.text)
    ).toEqual(["two"]);
  });

  it("reports a list failure through the error store", async () => {
    const fake = createFakeApi();
    fake.api.listChats = vi.fn(async () => {
      throw new Error("offline");
    });
    const model = createChatCore({
      api: fake.api,
      describeError: (error) => (error as Error).message,
    });
    const scope = fork();

    await allSettled(model.sessionOpened, { scope });

    expect(scope.getState(model.$error)?.message).toBe("offline");
    expect(scope.getState(model.$chatsLoading)).toBe(false);
  });

  it("never keeps the previous chat list after the session closes", async () => {
    const fake = createFakeApi({ chats: [chat("a")] });
    const model = createChatCore({ api: fake.api });
    const scope = fork();

    await allSettled(model.sessionOpened, { scope });
    expect(scope.getState(model.$chats)).toHaveLength(1);

    await allSettled(model.sessionClosed, { scope });
    expect(scope.getState(model.$chats)).toEqual([]);
  });
});
