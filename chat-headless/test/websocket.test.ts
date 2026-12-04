import { describe, expect, it } from "vitest";
import { createWebSocketTransport } from "../src/transport/websocket";
import type { WebSocketConfig } from "../src/transport/websocket";
import type { TransportPaths } from "../src/transport/http";
import type { AssistantReply } from "../src/types";
import { tick } from "./fake-api";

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

/** The slice of `WebSocket` the transport actually touches. */
class FakeSocket {
  readyState = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: (() => void) | null = null;

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.drop();
  }

  open(): void {
    this.readyState = 1;
    this.onopen?.();
  }

  emit(payload: unknown): void {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }

  drop(): void {
    this.readyState = 3;
    this.onclose?.();
  }
}

const setup = (overrides: Partial<WebSocketConfig> = {}) => {
  const sockets: FakeSocket[] = [];
  const api = createWebSocketTransport({
    paths,
    url: (chatId) => `ws://test/${chatId}`,
    reconnect: { attempts: 0 },
    createSocket: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
    ...overrides,
  });
  return { api, sockets };
};

const collect = () => {
  const chunks: string[] = [];
  let reply: AssistantReply | undefined;
  let failure: Error | undefined;
  return {
    chunks,
    get reply() {
      return reply;
    },
    get failure() {
      return failure;
    },
    handlers: {
      onChunk: (text: string) => chunks.push(text),
      onDone: (result: AssistantReply) => {
        reply = result;
      },
      onError: (error: Error) => {
        failure = error;
      },
    },
  };
};

describe("websocket transport", () => {
  it("streams deltas and resolves the final message", async () => {
    const { api, sockets } = setup();
    const seen = collect();

    const finished = api.startStream(
      { chatId: "c1", text: "hi", clientId: "c1", meta: {} },
      seen.handlers
    );
    const socket = sockets[0]!;
    expect(socket.url).toBe("ws://test/c1");

    socket.open();
    await tick();

    expect(socket.sent).toHaveLength(1);
    const sent = JSON.parse(socket.sent[0]!);
    expect(sent).toMatchObject({ content: "hi", chats_id: "c1" });
    expect(typeof sent.request_id).toBe("string");

    socket.emit({ type: "delta", text: "Hel" });
    socket.emit({ type: "delta", text: "lo" });
    socket.emit({
      type: "done",
      request_id: sent.request_id,
      assistant_message: { messages_id: 5, role: "assistant", content: "" },
    });

    await finished;

    expect(seen.chunks.join("")).toBe("Hello");
    expect(seen.reply).toMatchObject({ chatId: "c1", text: "Hello", id: "5" });
    expect(seen.failure).toBeUndefined();
  });

  it("reports an error event", async () => {
    const { api, sockets } = setup();
    const seen = collect();

    const finished = api.startStream(
      { chatId: "c1", text: "hi", clientId: "c1", meta: {} },
      seen.handlers
    );
    const socket = sockets[0]!;
    socket.open();
    await tick();

    socket.emit({ type: "error", message: "boom" });
    await finished;

    expect(seen.failure?.message).toBe("boom");
    expect(seen.reply).toBeUndefined();
  });

  it("resolves on abort without calling handlers", async () => {
    const { api, sockets } = setup();
    const seen = collect();

    const finished = api.startStream(
      { chatId: "c1", text: "hi", clientId: "c1", meta: {} },
      seen.handlers
    );
    const socket = sockets[0]!;
    socket.open();
    await tick();

    api.abort("c1");
    await finished;

    const frames = socket.sent.map((raw) => JSON.parse(raw));
    expect(frames.some((frame) => frame.type === "abort")).toBe(true);
    expect(seen.chunks).toEqual([]);
    expect(seen.reply).toBeUndefined();
    expect(seen.failure).toBeUndefined();
  });

  it("fails pending requests when the socket closes", async () => {
    const { api, sockets } = setup();
    const seen = collect();

    const finished = api.startStream(
      { chatId: "c1", text: "hi", clientId: "c1", meta: {} },
      seen.handlers
    );
    const socket = sockets[0]!;
    socket.open();
    await tick();

    socket.drop();
    await finished;

    expect(seen.failure?.message).toBe("connection closed");
    expect(seen.reply).toBeUndefined();
  });

  it("drops a frame whose request_id belongs to a finished request", async () => {
    const { api, sockets } = setup();
    const first = collect();
    const firstDone = api.startStream(
      { chatId: "c1", text: "one", clientId: "1", meta: {} },
      first.handlers
    );
    const socket = sockets[0]!;
    socket.open();
    await tick();
    const sent = JSON.parse(socket.sent[0]!);

    socket.emit({ type: "done", request_id: sent.request_id, text: "first" });
    await firstDone;

    const second = collect();
    void api.startStream(
      { chatId: "c1", text: "two", clientId: "2", meta: {} },
      second.handlers
    );
    await tick();

    socket.emit({
      type: "delta",
      request_id: sent.request_id,
      chats_id: "c1",
      text: "STALE",
    });

    expect(second.chunks).toEqual([]);
    api.abort("c1");
  });

  it("rejects another chat when the url function returns a different url", async () => {
    const { api, sockets } = setup();
    const first = collect();
    void api.startStream(
      { chatId: "c1", text: "one", clientId: "1", meta: {} },
      first.handlers
    );
    sockets[0]!.open();
    await tick();

    const second = collect();
    await api.startStream(
      { chatId: "c2", text: "two", clientId: "2", meta: {} },
      second.handlers
    );

    expect(second.failure?.message).toMatch(/one socket/);
    expect(sockets).toHaveLength(1);
    api.abortAll();
  });
});
