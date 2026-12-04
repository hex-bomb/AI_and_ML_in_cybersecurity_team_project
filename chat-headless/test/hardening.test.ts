import { allSettled, fork, scopeBind } from "effector";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatBot } from "../src/index";
import { createChatCore } from "../src/factories/core";
import { withAttachments } from "../src/factories/attachments";
import { withStreaming } from "../src/factories/streaming";
import { parseFaqTree, parseMessages } from "../src/contracts";
import { hasReplyContent } from "../src/util";
import { createHttpTransport, fill } from "../src/transport/http";
import type { TransportPaths } from "../src/transport/http";
import { createSseTransport } from "../src/transport/sse";
import { createWebSocketTransport } from "../src/transport/websocket";
import type {
  Chat,
  ChatMeta,
  Message,
  Outgoing,
  StreamHandlers,
} from "../src/types";
import { NO_MEDIA } from "../src/types";
import { chat, createFakeApi, tick } from "./fake-api";

const paths: TransportPaths = {
  listChats: "/chats",
  chatMessages: "/chats/{chats_id}/messages",
  createChat: "/chats",
  closeChat: "/chats/{chats_id}",
  sendStream: "/chats/{chats_id}/messages/stream",
  faqTree: "/contexts/{contexts_id}/topics",
  faqAnswer: "/chats/{chats_id}/faq/{qa_pairs_id}",
  rate: "/chats/{chats_id}/messages/{messages_id}/rating",
};

const outgoingOf = (
  chatId: string,
  text = "hi",
  meta: ChatMeta = {}
): Outgoing => ({ chatId, text, clientId: "client-1", meta });

const noopHandlers = (sink?: (error: Error) => void): StreamHandlers => ({
  onChunk: () => {},
  onDone: () => {},
  onError: (error) => sink?.(error),
});

const historyMessage = (id: string, text: string): Message => ({
  id,
  chatId: "a",
  role: "user",
  text,
  createdAt: "2024-01-01T00:00:00.000Z",
  media: NO_MEDIA,
});

describe("transport hardening", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("fails a WebSocket request that goes idle instead of hanging forever", async () => {
    const sockets: FakeSocket[] = [];
    const api = createWebSocketTransport({
      paths,
      url: "wss://test",
      timeoutMs: 50,
      reconnect: { attempts: 0 },
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });

    let failure: Error | undefined;
    void api.startStream(
      outgoingOf("c1"),
      noopHandlers((error) => (failure = error))
    );
    await vi.advanceTimersByTimeAsync(0);
    sockets[0]?.open();
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(60);

    expect(failure?.message).toBe("Stream idle for too long");
  });

  it("never routes an id-less frame to the wrong chat when two streams are in flight", async () => {
    const sockets: FakeSocket[] = [];
    const api = createWebSocketTransport({
      paths,
      url: "wss://test",
      reconnect: { attempts: 0 },
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });

    const gotA: string[] = [];
    const gotB: string[] = [];
    void api.startStream(outgoingOf("a"), {
      onChunk: (text) => gotA.push(text),
      onDone: () => {},
      onError: () => {},
    });
    void api.startStream(outgoingOf("b"), {
      onChunk: (text) => gotB.push(text),
      onDone: () => {},
      onError: () => {},
    });
    await vi.advanceTimersByTimeAsync(0);
    const socket = sockets[0]!;
    socket.open();
    await vi.advanceTimersByTimeAsync(0);

    socket.emit({ type: "delta", text: "who-am-i" });
    expect(gotA).toEqual([]);
    expect(gotB).toEqual([]);

    socket.emit({ type: "delta", chats_id: "b", text: "for-b" });
    expect(gotA).toEqual([]);
    expect(gotB).toEqual(["for-b"]);
  });

  it("fails an SSE stream that stays silent after the headers", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start() {
        // open, never produce, never close
      },
    });
    const api = createSseTransport({
      paths,
      timeoutMs: 50,
      fetch: async () => new Response(stream, { status: 200 }),
    });

    let failure: Error | undefined;
    void api.startStream(
      outgoingOf("c1"),
      noopHandlers((error) => (failure = error))
    );
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(60);

    expect(failure?.message).toBe("Stream idle for too long");
  });

  it("reports an SSE connect timeout as a network failure, not a cancel", async () => {
    const api = createSseTransport({
      paths,
      connectTimeoutMs: 20,
      // The request never opens; aborting it rejects the fetch.
      fetch: ((_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("aborted", "AbortError"))
          );
        })) as typeof fetch,
    });

    let failure: Error | undefined;
    let done = false;
    void api.startStream(outgoingOf("c1"), {
      onChunk: () => {},
      onDone: () => {
        done = true;
      },
      onError: (error) => {
        failure = error;
      },
    });
    await vi.advanceTimersByTimeAsync(30);

    expect(done).toBe(false);
    expect(failure?.name).toBe("HttpError");
    expect((failure as { kind?: string } | undefined)?.kind).toBe("network");
  });

  it("accepts a plain {text} answer over HTTP", async () => {
    const http = createHttpTransport({
      paths,
      fetch: async () =>
        new Response(JSON.stringify({ text: "plain" }), { status: 200 }),
    });

    let reply: { text?: string; chatId?: string } | undefined;
    await http.startStream(outgoingOf("c1"), {
      onChunk: () => {},
      onDone: (result) => {
        reply = result;
      },
      onError: () => {},
    });

    expect(reply).toMatchObject({ chatId: "c1", text: "plain" });
  });
});

class FakeSocket {
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;
  sent: string[] = [];

  constructor() {
    setTimeout(() => this.onopen?.(), 0);
  }

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {}

  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  emit(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

describe("core lifecycle", () => {
  it("does not surface a cancellation as an error when the chat changes", async () => {
    const api = createHttpTransport({
      paths,
      fetch: (_input, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            const error = new Error("aborted");
            error.name = "AbortError";
            reject(error);
          });
        }),
    });
    const model = createChatCore({ api });
    const scope = fork({
      values: [[model.$chats, [chat("a"), chat("b")]]],
    });

    scopeBind(model.chatSelected, { scope })("a");
    await tick();
    scopeBind(model.chatSelected, { scope })("b");
    await tick();

    expect(scope.getState(model.$error)).toBeNull();
  });

  it("keeps a retry for chat A when chat B answers", async () => {
    const fake = createFakeApi({ chats: [chat("a"), chat("b")] });
    const model = createChatCore({ api: fake.api });
    const outgoing: string[] = [];
    model.sendStage.watch((item) =>
      outgoing.push(`${item.chatId}:${item.text}`)
    );
    const scope = fork({
      values: [
        [model.$chats, [chat("a"), chat("b")]],
        [model.$currentChatId, "a"],
      ],
    });

    const submit = scopeBind(model.messageSubmitted, { scope });
    const fail = scopeBind(model.replyFailed, { scope });
    const reply = scopeBind(model.assistantReplied, { scope });
    const select = scopeBind(model.chatSelected, { scope });
    const retry = scopeBind(model.messageRetryRequested, { scope });

    submit({ text: "one" });
    await tick();
    fail({ chatId: "a", text: "one", reason: "network" });
    await tick();

    select("b");
    await tick();
    submit({ text: "two" });
    await tick();
    reply({ chatId: "b", text: "ok" });
    await tick();

    select("a");
    await tick();
    retry("a");
    await tick();

    expect(outgoing).toEqual(["a:one", "b:two", "a:one"]);
  });

  it("ignores a chat created under a context that is already gone", async () => {
    let resolveCreate: (value: Chat) => void = () => {};
    const fake = createFakeApi();
    fake.api.createChat = () =>
      new Promise<Chat>((resolve) => {
        resolveCreate = resolve;
      });
    fake.api.listChats = async ({ contextId }) => [
      { id: `chat-${contextId}`, contextId, closed: false },
    ];
    const model = createChatCore({ api: fake.api, contextId: "ctx-1" });
    const scope = fork();

    scopeBind(model.messageSubmitted, { scope })({ text: "hello" });
    await tick();
    scopeBind(model.contextChanged, { scope })("ctx-2");
    await tick();

    resolveCreate({ id: "created-old", contextId: "ctx-1", closed: false });
    await tick();

    expect(scope.getState(model.$chats).map((item) => item.id)).toEqual([
      "chat-ctx-2",
    ]);
    expect(scope.getState(model.$currentChatId)).toBeNull();
  });

  it("keeps the first message draft when chat creation fails", async () => {
    const fake = createFakeApi();
    fake.api.createChat = async () => {
      throw new Error("cannot create");
    };
    const model = createChatCore({
      api: fake.api,
      describeError: (error) => (error as Error).message,
    });
    const scope = fork();

    await allSettled(model.messageSubmitted, {
      scope,
      params: { text: "hello" },
    });

    expect(scope.getState(model.$pendingMessage)).toMatchObject({
      text: "hello",
    });
    expect(scope.getState(model.$error)).toMatchObject({
      chatId: null,
      message: "cannot create",
    });
  });

  it("drops a late mutation failure after the session closed", async () => {
    let rejectCreate: (error: Error) => void = () => {};
    const fake = createFakeApi();
    fake.api.createChat = () =>
      new Promise((_resolve, reject) => {
        rejectCreate = reject;
      });
    const model = createChatCore({
      api: fake.api,
      describeError: (error) => (error as Error).message,
    });
    const scope = fork();

    scopeBind(model.messageSubmitted, { scope })({ text: "hello" });
    await tick();
    scopeBind(model.sessionClosed, { scope })();
    rejectCreate(new Error("boom"));
    await tick();

    expect(scope.getState(model.$error)).toBeNull();
  });

  it("merges history instead of wiping a message that is still sending", async () => {
    const fake = createFakeApi({ chats: [chat("a")], messages: [] });
    const model = withStreaming(createChatCore({ api: fake.api }), {
      api: fake.api,
      schedule: (run) => run(),
    });
    const scope = fork({
      values: [
        [model.$chats, [chat("a")]],
        [model.$currentChatId, "a"],
      ],
    });

    scopeBind(model.messageSubmitted, { scope })({ text: "hi" });
    await tick();
    scopeBind(model.messagesRefreshRequested, { scope })();
    await tick();

    expect(scope.getState(model.$messages).map((item) => item.text)).toEqual([
      "hi",
    ]);

    fake.streams[0]?.handlers.onDone({ chatId: "a", text: "answer" });
    fake.streams[0]?.settle();
    await tick();

    expect(
      scope.getState(model.$messages).map((item) => [item.role, item.text])
    ).toEqual([
      ["user", "hi"],
      ["assistant", "answer"],
    ]);
  });

  it("keeps history that lands while a local message is in flight", async () => {
    let resolveHistory: (messages: Message[]) => void = () => {};
    const fake = createFakeApi({ chats: [chat("a")] });
    fake.api.getMessages = () =>
      new Promise<Message[]>((resolve) => {
        resolveHistory = resolve;
      });
    const model = createChatCore({ api: fake.api });
    const scope = fork({
      values: [
        [model.$chats, [chat("a")]],
        [model.$currentChatId, "a"],
      ],
    });

    scopeBind(model.messagesRefreshRequested, { scope })();
    await tick();
    scopeBind(model.messageSubmitted, { scope })({ text: "hi" });
    await tick();
    resolveHistory([historyMessage("h1", "old history")]);
    await tick();

    expect(scope.getState(model.$messages).map((item) => item.text)).toEqual([
      "old history",
      "hi",
    ]);
  });
});

describe("attachments", () => {
  const setup = () => {
    const fake = createFakeApi({ chats: [chat("a"), chat("b")] });
    const model = withAttachments(createChatCore({ api: fake.api }), {
      api: { upload: fake.api.upload! },
    });
    const scope = fork({
      values: [
        [model.$chats, [chat("a"), chat("b")]],
        [model.$currentChatId, "a"],
      ],
    });
    return { fake, model, scope };
  };

  it("drops drafts when the chat changes", async () => {
    const { model, scope } = setup();
    scopeBind(model.attachmentAdded, { scope })([
      new File(["x"], "a.txt", { type: "text/plain" }),
    ]);
    await tick();
    expect(scope.getState(model.$attachments)).toHaveLength(1);

    scopeBind(model.chatSelected, { scope })("b");
    await tick();

    expect(scope.getState(model.$attachments)).toEqual([]);
  });

  it("drops drafts when the context changes", async () => {
    const { model, scope } = setup();
    scopeBind(model.attachmentAdded, { scope })([
      new File(["x"], "a.txt", { type: "text/plain" }),
    ]);
    await tick();

    scopeBind(model.contextChanged, { scope })("other");
    await tick();

    expect(scope.getState(model.$attachments)).toEqual([]);
  });
});

describe("faq shortcut", () => {
  it("falls through to delivery when the message has attachments", async () => {
    const fake = createFakeApi({
      chats: [chat("a")],
      faq: [{ id: 7, question: "Как войти?", answer: "a", media: NO_MEDIA }],
    });
    const bot = createChatBot(fake.api);
    const scope = fork({
      values: [
        [bot.$chats, [chat("a")]],
        [bot.$currentChatId, "a"],
      ],
    });

    scopeBind(bot.sessionOpened, { scope })();
    await tick();
    scopeBind(bot.attachmentAdded!, { scope })([
      new File(["x"], "a.txt", { type: "text/plain" }),
    ]);
    await tick();

    scopeBind(bot.messageSubmitted, { scope })({ text: "как войти" });
    await tick();

    expect(fake.answered).toEqual([]);
    expect(fake.streams).toHaveLength(1);
    expect(fake.streams[0]?.outgoing.attachments).toHaveLength(1);
    expect(scope.getState(bot.$attachments!)).toEqual([]);
  });
});

describe("meta", () => {
  it("merges session meta with the per-message patch", async () => {
    const fake = createFakeApi({ chats: [chat("a")] });
    const model = createChatCore({
      api: fake.api,
      meta: { botModel: "gpt-5" } as ChatMeta,
    });
    const outgoing: Outgoing[] = [];
    model.sendStage.watch((item) => outgoing.push(item));
    const scope = fork({
      values: [
        [model.$chats, [chat("a")]],
        [model.$currentChatId, "a"],
      ],
    });

    scopeBind(model.metaChanged, { scope })({ clientId: "c-42" });
    scopeBind(model.messageSubmitted, { scope })({
      text: "hi",
      meta: { locale: "en" },
    });
    await tick();

    expect(scope.getState(model.$meta)).toEqual({
      botModel: "gpt-5",
      clientId: "c-42",
    });
    expect(outgoing[0]?.meta).toEqual({
      botModel: "gpt-5",
      clientId: "c-42",
      locale: "en",
    });
  });

  it("keeps metaChanged attributes across a context switch", async () => {
    const fake = createFakeApi({ chats: [chat("a")] });
    const model = createChatCore({ api: fake.api });
    const scope = fork();

    scopeBind(model.metaChanged, { scope })({ clientId: "c-42" });
    await allSettled(model.contextChanged, { scope, params: "second" });

    // Another dialog context is not another user: the identity stays.
    expect(scope.getState(model.$meta)).toEqual({ clientId: "c-42" });

    await allSettled(model.sessionClosed, { scope });
    expect(scope.getState(model.$meta)).toEqual({});
  });

  it("turns request meta into headers automatically", async () => {
    let captured: Record<string, string> = {};
    const api = createHttpTransport({
      paths,
      fetch: async (_input, init) => {
        captured = init?.headers as Record<string, string>;
        return new Response("[]", { status: 200 });
      },
    });

    await api.listChats(
      { contextId: "x" },
      { meta: { clientId: "c-42", botModel: "gpt-5" } }
    );

    expect(captured["X-Chat-Client-Id"]).toBe("c-42");
    expect(captured["X-Chat-Bot-Model"]).toBe("gpt-5");
  });

  it("lets an explicit header win over generated meta", async () => {
    let captured: Record<string, string> = {};
    const api = createHttpTransport({
      paths,
      headers: () => ({ "X-Chat-Client-Id": "server" }),
      fetch: async (_input, init) => {
        captured = init?.headers as Record<string, string>;
        return new Response("[]", { status: 200 });
      },
    });

    await api.listChats({ contextId: "x" }, { meta: { clientId: "c-42" } });

    expect(captured["X-Chat-Client-Id"]).toBe("server");
  });
});

describe("send pipeline", () => {
  it("rejects a second sender on the same tail", () => {
    const fake = createFakeApi();
    const core = createChatCore({ api: fake.api });
    const once = withStreaming(core, { api: fake.api });
    expect(() => withStreaming(once, { api: fake.api })).toThrow(
      /before the sender/
    );
  });

  it("keeps the tail guard when another layer sits between the senders", () => {
    const fake = createFakeApi();
    const core = createChatCore({ api: fake.api });
    const streamed = withStreaming(core, { api: fake.api });
    // `withAttachments` returns a fresh object; the guard must still fire for
    // the tail event the streaming layer already owns.
    const withFiles = withAttachments(streamed, {
      api: {
        upload: async () => ({ id: "f", name: "n", size: 1, type: "t" }),
      },
    });
    expect(() => withStreaming(withFiles, { api: fake.api })).toThrow(
      /before the sender/
    );
  });

  it("fails loudly on a path placeholder typo", () => {
    expect(() => fill("/chats/{chats_id}", { chat_id: "1" })).toThrow(
      /Missing path variable/
    );
  });

  it("counts a2ui-only answers as delivered content", () => {
    expect(
      hasReplyContent({
        chatId: "a",
        text: "",
        a2ui: [{ type: "card", props: { title: "Hi" } }],
      })
    ).toBe(true);
  });
});

describe("contracts hardening", () => {
  it("keeps a media-only message whose content is null", () => {
    const messages = parseMessages([
      {
        messages_id: 1,
        role: "assistant",
        content: null,
        images: [{ url: "https://img", alt_text: "pic" }],
      },
      { messages_id: 2, role: "assistant" },
    ]);

    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({ id: "1", text: "" });
    expect(messages[0]?.media.images).toHaveLength(1);
  });

  it("drops script-bearing URLs", () => {
    const messages = parseMessages([
      {
        messages_id: 1,
        role: "assistant",
        content: "",
        images: [{ url: "javascript:alert(1)" }, { url: "/ok.png" }],
        links: [
          { url: "data:text/html,x", title: "bad", link_type: "external" },
        ],
      },
    ]);

    expect(messages[0]?.media.images).toEqual([{ url: "/ok.png", alt: "" }]);
    expect(messages[0]?.media.links).toEqual([]);
  });

  it("reads questions from a topic whose wrapper has a different shape", () => {
    const items = parseFaqTree([
      {
        id: 1,
        name: "root",
        questions: [{ qa_pairs_id: 1, question: "a", answer: "A" }],
      },
    ]);

    expect(items.map((item) => item.id)).toEqual([1]);
  });
});

describe("transport dispose", () => {
  it("releases the socket through the model", async () => {
    const sockets: FakeSocket[] = [];
    const api = createWebSocketTransport({
      paths,
      url: "wss://test",
      reconnect: { attempts: 0 },
      createSocket: () => {
        const socket = new FakeSocket();
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });
    const model = withStreaming(createChatCore({ api }), { api });
    const scope = fork({
      values: [
        [model.$chats, [chat("a")]],
        [model.$currentChatId, "a"],
      ],
    });

    expect(() => scopeBind(model.dispose, { scope })()).not.toThrow();
    expect(scope.getState(model.$streamingChats)).toEqual({});
  });
});
