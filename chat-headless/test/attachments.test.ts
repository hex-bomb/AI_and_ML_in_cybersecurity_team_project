import { allSettled, fork } from "effector";
import { describe, expect, it } from "vitest";
import { withAttachments } from "../src/factories/attachments";
import type { AttachmentConfig } from "../src/factories/attachments";
import { createChatCore } from "../src/factories/core";
import type { Attachment, AttachmentApi, Outgoing } from "../src/types";
import { chat, createFakeApi, tick } from "./fake-api";

const file = (name = "a.txt", size = 4, type = "text/plain"): File =>
  new File([new Uint8Array(size)], name, { type });

const deferred = () => {
  let resolve!: (value: Attachment) => void;
  const promise = new Promise<Attachment>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

const setup = (config: Partial<AttachmentConfig> = {}) => {
  const fake = createFakeApi({ chats: [chat("a")] });
  const core = createChatCore({
    api: fake.api,
    describeError: (error) => (error as Error).message,
  });

  const forwarded: { text: string; attachments?: Attachment[] }[] = [];
  core.messageSubmitted.watch((payload) => forwarded.push(payload));

  const bot = withAttachments(core, {
    api: fake.api as AttachmentApi,
    describeError: (error) => (error as Error).message,
    ...config,
  });
  const outgoing: Outgoing[] = [];
  bot.sendStage.watch((payload) => outgoing.push(payload));

  const scope = fork({
    values: [
      [bot.$chats, [chat("a")]],
      [bot.$currentChatId, "a"],
    ],
  });

  return { ...fake, bot, scope, forwarded, outgoing };
};

describe("attachments", () => {
  it("uploads an accepted file and exposes it as ready", async () => {
    const { bot, scope, api } = setup();
    const upload = deferred();
    api.upload = () => upload.promise;

    const adding = allSettled(bot.attachmentAdded, {
      scope,
      params: [file()],
    });
    await tick();

    expect(scope.getState(bot.$isUploading)).toBe(true);
    expect(scope.getState(bot.$attachments)[0]).toMatchObject({
      name: "a.txt",
      status: "uploading",
    });

    upload.resolve({
      id: "srv-1",
      name: "a.txt",
      size: 4,
      type: "text/plain",
      url: "memory://a.txt",
    });
    await adding;

    expect(scope.getState(bot.$attachments)[0]).toMatchObject({
      id: "srv-1",
      status: "ready",
    });
    expect(scope.getState(bot.$readyAttachments)).toEqual([
      {
        id: "srv-1",
        name: "a.txt",
        size: 4,
        type: "text/plain",
        url: "memory://a.txt",
      },
    ]);
  });

  it("rejects an oversized file without creating a draft", async () => {
    const { bot, scope, calls } = setup({ maxBytes: 3 });

    await allSettled(bot.attachmentAdded, {
      scope,
      params: [file("big.txt", 4)],
    });

    expect(scope.getState(bot.$attachments)).toEqual([]);
    expect(scope.getState(bot.$attachmentError)).toBe("File is too large");
    expect(calls.some((call) => call.startsWith("upload:"))).toBe(false);
  });

  it("rejects a file whose type is not accepted", async () => {
    const { bot, scope } = setup({ accept: ["image/"] });

    await allSettled(bot.attachmentAdded, { scope, params: [file()] });

    expect(scope.getState(bot.$attachments)).toEqual([]);
    expect(scope.getState(bot.$attachmentError)).toBe(
      "File type is not allowed"
    );
  });

  it("forwards the text and ready attachments to core", async () => {
    const { bot, scope, forwarded, outgoing } = setup();

    await allSettled(bot.attachmentAdded, { scope, params: [file()] });
    await allSettled(bot.messageSubmitted, {
      scope,
      params: { text: "hello" },
    });

    expect(forwarded).toEqual([
      {
        text: "hello",
        attachments: [
          {
            id: "file-1",
            name: "a.txt",
            size: 4,
            type: "text/plain",
            url: "memory://a.txt",
          },
        ],
      },
    ]);
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]).toMatchObject({ chatId: "a", text: "hello" });
    expect(outgoing[0]?.attachments).toEqual([
      {
        id: "file-1",
        name: "a.txt",
        size: 4,
        type: "text/plain",
        url: "memory://a.txt",
      },
    ]);
    expect(scope.getState(bot.$attachments)).toEqual([]);
  });

  it("queues a submit while an upload is in flight and flushes it once done", async () => {
    const { bot, scope, api, outgoing } = setup();
    const upload = deferred();
    api.upload = () => upload.promise;

    const adding = allSettled(bot.attachmentAdded, {
      scope,
      params: [file()],
    });
    await tick();

    // not awaited yet: `allSettled` waits for the scope to go idle, and the
    // deferred upload keeps it busy
    const submitting = allSettled(bot.messageSubmitted, {
      scope,
      params: { text: "later" },
    });
    await tick();
    expect(outgoing).toEqual([]);

    upload.resolve({ id: "srv-1", name: "a.txt", size: 4, type: "text/plain" });
    await Promise.all([adding, submitting]);
    await tick();

    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]).toMatchObject({ chatId: "a", text: "later" });
    expect(outgoing[0]?.attachments).toEqual([
      { id: "srv-1", name: "a.txt", size: 4, type: "text/plain" },
    ]);
    expect(scope.getState(bot.$attachments)).toEqual([]);
  });

  it("marks a failed upload and retries it", async () => {
    const { bot, scope, failures } = setup();
    failures.upload = new Error("boom");

    await allSettled(bot.attachmentAdded, { scope, params: [file()] });

    const failed = scope.getState(bot.$attachments)[0];
    expect(failed).toMatchObject({ status: "error", error: "boom" });
    expect(scope.getState(bot.$attachmentError)).toBe("boom");

    failures.upload = null;
    await allSettled(bot.uploadRetried, { scope, params: failed?.id ?? "" });

    expect(scope.getState(bot.$attachments)[0]).toMatchObject({
      id: "file-1",
      status: "ready",
    });
  });

  it("accepts a file-only submit", async () => {
    const { bot, scope, outgoing } = setup();

    await allSettled(bot.attachmentAdded, { scope, params: [file()] });
    await allSettled(bot.messageSubmitted, { scope, params: { text: "" } });

    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.chatId).toBe("a");
    expect(outgoing[0]?.text).toBe("");
    expect(outgoing[0]?.attachments).toHaveLength(1);
  });

  it("clears drafts after sendStage and on session close", async () => {
    const { bot, scope } = setup();

    await allSettled(bot.attachmentAdded, { scope, params: [file()] });
    await allSettled(bot.messageSubmitted, {
      scope,
      params: { text: "hi" },
    });
    expect(scope.getState(bot.$attachments)).toEqual([]);

    await allSettled(bot.attachmentAdded, {
      scope,
      params: [file("b.txt")],
    });
    expect(scope.getState(bot.$attachments)).toHaveLength(1);

    await allSettled(bot.sessionClosed, { scope });
    expect(scope.getState(bot.$attachments)).toEqual([]);
    expect(scope.getState(bot.$attachmentError)).toBeNull();
  });

  it("forwards attachments passed to messageSubmitted", async () => {
    const { bot, scope, outgoing } = setup();
    const explicit = {
      id: "srv-9",
      name: "x.png",
      size: 2,
      type: "image/png",
    };

    await allSettled(bot.messageSubmitted, {
      scope,
      params: { text: "hi", attachments: [explicit] },
    });

    expect(outgoing[0]?.attachments).toEqual([explicit]);
  });

  it("keeps a failed draft after the message is sent without it", async () => {
    const { bot, scope, failures, outgoing } = setup();
    failures.upload = new Error("boom");

    await allSettled(bot.attachmentAdded, { scope, params: [file()] });
    await allSettled(bot.messageSubmitted, { scope, params: { text: "hi" } });

    expect(outgoing[0]?.attachments).toBeUndefined();
    expect(scope.getState(bot.$attachments)[0]).toMatchObject({
      status: "error",
    });
  });
});
