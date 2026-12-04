import { allSettled, fork, scopeBind } from "effector";
import { describe, expect, it } from "vitest";
import { createChatCore } from "../src/factories/core";
import { withStreaming } from "../src/factories/streaming";
import type { ChatBotApi } from "../src/types";
import { chat, createFakeApi, flushScheduled, tick } from "./fake-api";

const setup = (overrides: Partial<ChatBotApi> = {}) => {
  const fake = createFakeApi({ chats: [chat("a")] });
  const api: ChatBotApi = { ...fake.api, ...overrides };
  const scheduled: (() => void)[] = [];
  const model = withStreaming(
    createChatCore({
      api,
      describeError: (error) => (error as Error).message,
    }),
    {
      api,
      schedule: (run) => scheduled.push(run),
      describeError: (error) => (error as Error).message,
    }
  );
  const scope = fork({
    values: [
      [model.$chats, [chat("a")]],
      [model.$currentChatId, "a"],
    ],
  });
  return { ...fake, model, scope, scheduled };
};

describe("streaming", () => {
  it("batches chunks per frame and commits the reply once", async () => {
    const { model, scope, scheduled, streams } = setup();

    const submission = allSettled(model.messageSubmitted, {
      scope,
      params: { text: "hi" },
    });
    await tick();
    const call = streams[0];
    if (!call) throw new Error("stream was not started");
    expect(call.outgoing).toMatchObject({ chatId: "a", text: "hi" });
    expect(typeof call.outgoing.clientId).toBe("string");

    call.handlers.onChunk("Hel");
    call.handlers.onChunk("lo");

    expect(scope.getState(model.$streamText)).toEqual({ a: "" });
    expect(scope.getState(model.$liveMessages)).toHaveLength(1);

    flushScheduled(scheduled);

    expect(scope.getState(model.$streamText)).toEqual({ a: "Hello" });
    expect(scope.getState(model.$liveMessages).at(-1)).toMatchObject({
      role: "assistant",
      status: "streaming",
      text: "Hello",
    });

    call.handlers.onDone({ chatId: "a", text: "Hello" });
    call.settle();
    await submission;

    expect(scope.getState(model.$streamText)).toEqual({});
    expect(scope.getState(model.$isStreaming)).toBe(false);
    expect(scope.getState(model.$isBusy)).toBe(false);
    expect(
      scope
        .getState(model.$messages)
        .map((item) => [item.role, item.text, item.status])
    ).toEqual([
      ["user", "hi", undefined],
      ["assistant", "Hello", undefined],
    ]);
  });

  it("keeps the partial answer when the stream is cancelled", async () => {
    const { model, scope, scheduled, streams, aborted } = setup();

    const submission = allSettled(model.messageSubmitted, {
      scope,
      params: { text: "hi" },
    });
    await tick();
    streams[0]?.handlers.onChunk("partial");
    flushScheduled(scheduled);

    await allSettled(model.cancelStreamRequested, { scope, params: "a" });
    await submission;

    expect(aborted).toContain("a");
    expect(scope.getState(model.$streamText)).toEqual({});
    expect(scope.getState(model.$messages).at(-1)).toMatchObject({
      role: "assistant",
      text: "partial",
    });
    expect(scope.getState(model.$isBusy)).toBe(false);
  });

  it("marks the user message failed when the transport errors", async () => {
    const { model, scope, streams } = setup();

    const submission = allSettled(model.messageSubmitted, {
      scope,
      params: { text: "hi" },
    });
    await tick();
    streams[0]?.handlers.onError(new Error("boom"));
    streams[0]?.settle();
    await submission;

    expect(scope.getState(model.$messages)[0]).toMatchObject({
      role: "user",
      status: "error",
    });
    expect(scope.getState(model.$error)?.message).toBe("boom");
    expect(scope.getState(model.$lastFailedSend).a).toMatchObject({
      chatId: "a",
      text: "hi",
    });
    expect(scope.getState(model.$isBusy)).toBe(false);
  });

  it("treats an empty final answer as a failure and allows a retry", async () => {
    const { model, scope, streams } = setup();

    const submission = allSettled(model.messageSubmitted, {
      scope,
      params: { text: "hi" },
    });
    await tick();
    streams[0]?.handlers.onDone({ chatId: "a", text: "" });
    streams[0]?.settle();
    await submission;

    expect(scope.getState(model.$messages)).toHaveLength(1);
    expect(scope.getState(model.$messages)[0]).toMatchObject({
      role: "user",
      status: "error",
    });
    expect(scope.getState(model.$error)?.message).toBe("Empty answer");
    expect(scope.getState(model.$lastFailedSend).a).toMatchObject({
      chatId: "a",
      text: "hi",
    });
    expect(scope.getState(model.$isBusy)).toBe(false);

    const retry = allSettled(model.messageRetryRequested, {
      scope,
      params: "a",
    });
    await tick();
    const again = streams[1];
    if (!again) throw new Error("retry did not start a stream");
    expect(again.outgoing).toMatchObject({ chatId: "a", text: "hi" });
    again.handlers.onDone({ chatId: "a", text: "ok" });
    again.settle();
    await retry;

    expect(
      scope
        .getState(model.$messages)
        .map((item) => [item.role, item.text, item.status])
    ).toEqual([
      ["user", "hi", undefined],
      ["assistant", "ok", undefined],
    ]);
  });

  it("drops stream state on session close", async () => {
    const { model, scope, streams } = setup();

    const submission = allSettled(model.messageSubmitted, {
      scope,
      params: { text: "hi" },
    });
    await tick();
    streams[0]?.handlers.onChunk("x");

    await allSettled(model.sessionClosed, { scope });
    await submission;

    expect(scope.getState(model.$streamText)).toEqual({});
    expect(scope.getState(model.$streamingChats)).toEqual({});
  });

  it("ignores a late chunk after the session closed", async () => {
    const { model, scope, scheduled, streams } = setup();

    const submission = allSettled(model.messageSubmitted, {
      scope,
      params: { text: "hi" },
    });
    await tick();

    await allSettled(model.sessionClosed, { scope });
    await submission;

    streams[0]?.handlers.onChunk("late");
    flushScheduled(scheduled);

    expect(scope.getState(model.$streamText)).toEqual({});
    expect(scope.getState(model.$streamingChats)).toEqual({});
    expect(scope.getState(model.$liveMessages)).toEqual([]);
  });

  it("ends in a failed state when the transport throws synchronously", async () => {
    const { model, scope } = setup({
      startStream: () => {
        throw new Error("down");
      },
    });

    await allSettled(model.messageSubmitted, { scope, params: { text: "hi" } });

    expect(scope.getState(model.$messages)[0]).toMatchObject({
      role: "user",
      status: "error",
    });
    expect(scope.getState(model.$error)?.message).toBe("down");
    expect(scope.getState(model.$isStreaming)).toBe(false);
    expect(scope.getState(model.$isBusy)).toBe(false);
    expect(scope.getState(model.$streamingChats)).toEqual({});
    expect(scope.getState(model.$streamText)).toEqual({});
  });

  it("ends in a failed state when the transport rejects", async () => {
    const { model, scope } = setup({
      startStream: () => Promise.reject(new Error("down")),
    });

    await allSettled(model.messageSubmitted, { scope, params: { text: "hi" } });

    expect(scope.getState(model.$messages)[0]).toMatchObject({
      role: "user",
      status: "error",
    });
    expect(scope.getState(model.$error)?.message).toBe("down");
    expect(scope.getState(model.$isBusy)).toBe(false);
    expect(scope.getState(model.$streamingChats)).toEqual({});
    expect(scope.getState(model.$streamText)).toEqual({});
  });

  it("reports an abort failure instead of swallowing it", async () => {
    const { model, scope } = setup({
      abort: () => {
        throw new Error("abort down");
      },
    });

    await allSettled(model.cancelStreamRequested, { scope, params: "a" });

    expect(scope.getState(model.$error)?.message).toBe("abort down");
  });

  it("treats an abort reported through onError as a cancel, not a failure", async () => {
    const { model, scope, streams } = setup();

    const submission = allSettled(model.messageSubmitted, {
      scope,
      params: { text: "hi" },
    });
    await tick();
    const abort = new Error("cancelled");
    abort.name = "AbortError";
    streams[0]?.handlers.onError(abort);
    streams[0]?.settle();
    await submission;

    expect(scope.getState(model.$error)).toBeNull();
    expect(scope.getState(model.$lastFailedSend)).toEqual({});
    expect(scope.getState(model.$messages)[0]?.status).toBeUndefined();
    expect(scope.getState(model.$isBusy)).toBe(false);
  });

  it("drops a terminal event from a stream of a closed session", async () => {
    const { model, scope, streams } = setup({ abortAll: () => {} });

    void allSettled(model.messageSubmitted, {
      scope,
      params: { text: "hi" },
    });
    await tick();

    scopeBind(model.sessionClosed, { scope })();
    scopeBind(model.sessionOpened, { scope })();
    await tick();

    streams[0]?.handlers.onError(new Error("old boom"));
    streams[0]?.settle();
    await tick();

    expect(scope.getState(model.$error)).toBeNull();
    expect(scope.getState(model.$messages)).toEqual([]);
  });

  it("stops the stream when the context changes", async () => {
    const { model, scope } = setup();

    const submission = allSettled(model.messageSubmitted, {
      scope,
      params: { text: "hi" },
    });
    await tick();
    expect(scope.getState(model.$isStreaming)).toBe(true);

    await allSettled(model.contextChanged, { scope, params: "other" });
    await submission;

    expect(scope.getState(model.$isStreaming)).toBe(false);
    expect(scope.getState(model.$streamingChats)).toEqual({});
    expect(scope.getState(model.$streamText)).toEqual({});
  });
});
