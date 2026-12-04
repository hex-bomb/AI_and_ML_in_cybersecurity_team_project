/**
 * Contract tests against a mocked backend (MSW).
 *
 * These pin the wire format the transports assume: paths, meta headers,
 * idempotency `client_id`, multipart upload, SSE framing and error mapping.
 * A real fetch is used, so a mismatch is caught here and not in production.
 */
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";
import { createHttpTransport } from "../src/transport/http";
import { HttpError } from "../src/transport/http";
import type { TransportPaths } from "../src/transport/http";
import { createSseTransport } from "../src/transport/sse";
import type { AssistantReply, Outgoing } from "../src/types";

const BASE = "https://api.test";

const paths: TransportPaths = {
  listChats: "/contexts/{contexts_id}/chats",
  chatMessages: "/chats/{chats_id}/messages",
  createChat: "/chats",
  closeChat: "/chats/{chats_id}",
  sendStream: "/chats/{chats_id}/messages/stream",
  faqTree: "/contexts/{contexts_id}/topics",
  faqAnswer: "/chats/{chats_id}/faq/{qa_pairs_id}",
  rate: "/chats/{chats_id}/messages/{messages_id}/rating",
  upload: "/files",
};

const outgoing = (chatId = "c1"): Outgoing => ({
  chatId,
  text: "hi",
  clientId: "client-1",
  meta: { clientId: "c-42", botModel: "gpt-5" },
});

interface Captured {
  method: string;
  path: string;
  headers: Headers;
  body: string;
}

let seen: Captured[] = [];
let streamMode: "json" | "sse" = "json";

const capture = async (request: Request): Promise<void> => {
  seen.push({
    method: request.method,
    path: new URL(request.url).pathname,
    headers: request.headers,
    body: await request.clone().text(),
  });
};

const sseReply = (frames: string): Response => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(frames));
      controller.close();
    },
  });
  return new HttpResponse(stream, {
    headers: { "content-type": "text/event-stream" },
  });
};

const server = setupServer(
  http.get(`${BASE}/contexts/:contextId/chats`, async ({ request }) => {
    await capture(request);
    return HttpResponse.json([
      { chats_id: 1, title: "Support", is_closed: false },
    ]);
  }),
  http.post(`${BASE}/chats`, async ({ request }) => {
    await capture(request);
    return HttpResponse.json({ chats_id: 9, contexts_id: "ctx" });
  }),
  http.patch(`${BASE}/chats/:chatId`, async ({ request }) => {
    await capture(request);
    return new HttpResponse(null, { status: 204 });
  }),
  http.get(`${BASE}/chats/:chatId/messages`, async ({ request }) => {
    await capture(request);
    return HttpResponse.json([
      { messages_id: 1, role: "user", content: "hello", chats_id: "c1" },
      { messages_id: 2, role: "assistant", content: null },
    ]);
  }),
  http.put(
    `${BASE}/chats/:chatId/messages/:messageId/rating`,
    async ({ request }) => {
      await capture(request);
      return new HttpResponse(null, { status: 204 });
    }
  ),
  http.delete(
    `${BASE}/chats/:chatId/messages/:messageId/rating`,
    async ({ request }) => {
      await capture(request);
      return new HttpResponse(null, { status: 204 });
    }
  ),
  http.get(`${BASE}/contexts/:contextId/topics`, async ({ request }) => {
    await capture(request);
    return HttpResponse.json([
      {
        topics_tree_id: 1,
        title: "root",
        questions: [
          { qa_pairs_id: 7, question: "Как войти?", answer: "Через портал" },
        ],
      },
    ]);
  }),
  http.post(`${BASE}/chats/:chatId/faq/:faqId`, async ({ request }) => {
    await capture(request);
    return HttpResponse.json({
      assistant_message: { messages_id: 11, role: "assistant", content: "faq" },
    });
  }),
  http.post(`${BASE}/files`, async ({ request }) => {
    await capture(request);
    const form = await request.formData();
    const file = form.get("file") as File;
    return HttpResponse.json({
      id: 5,
      name: file.name,
      size: file.size,
      type: file.type,
      url: "https://files/x.txt",
    });
  }),
  http.post(`${BASE}/chats/:chatId/messages/stream`, async ({ request }) => {
    await capture(request);
    if (streamMode === "sse") {
      return sseReply(
        [
          'event: delta\ndata: {"text":"Hel"}\n\n',
          'event: delta\ndata: {"text":"lo"}\n\n',
          'event: done\ndata: {"assistant_message":{"messages_id":5,"role":"assistant","content":""},"assistant_media":{"images":[{"url":"https://img","alt_text":"pic"}]}}\n\n',
        ].join("")
      );
    }
    return HttpResponse.json({
      assistant_message: {
        messages_id: 4,
        role: "assistant",
        content: "answer",
      },
    });
  })
);

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
beforeEach(() => {
  seen = [];
  streamMode = "json";
});
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const last = (): Captured => {
  const entry = seen.at(-1);
  if (!entry) throw new Error("no request was captured");
  return entry;
};

const collect = () => {
  const chunks: string[] = [];
  let reply: AssistantReply | undefined;
  let error: Error | undefined;
  return {
    chunks,
    get reply() {
      return reply;
    },
    get error() {
      return error;
    },
    handlers: {
      onChunk: (text: string) => chunks.push(text),
      onDone: (result: AssistantReply) => {
        reply = result;
      },
      onError: (failure: Error) => {
        error = failure;
      },
    },
  };
};

describe("http transport contract", () => {
  it("calls every CRUD endpoint with the expected path and body", async () => {
    const api = createHttpTransport({ baseUrl: BASE, paths });

    const chats = await api.listChats(
      { contextId: "ctx" },
      { meta: { clientId: "c-42" } }
    );
    expect(chats[0]).toMatchObject({ id: "1", title: "Support" });
    expect(last()).toMatchObject({
      method: "GET",
      path: "/contexts/ctx/chats",
    });
    expect(last().headers.get("x-chat-client-id")).toBe("c-42");

    const chat = await api.createChat({ contextId: "ctx" });
    expect(chat.id).toBe("9");
    expect(last()).toMatchObject({ method: "POST", path: "/chats" });
    expect(JSON.parse(last().body)).toEqual({ contexts_id: "ctx" });

    await api.closeChat("c1");
    expect(last()).toMatchObject({ method: "PATCH", path: "/chats/c1" });
    expect(JSON.parse(last().body)).toEqual({ is_closed: true });

    await api.rate!("c1", "m1", 1);
    expect(last()).toMatchObject({
      method: "PUT",
      path: "/chats/c1/messages/m1/rating",
    });
    expect(JSON.parse(last().body)).toEqual({ rating: 1 });

    await api.unrate!("c1", "m1");
    expect(last()).toMatchObject({
      method: "DELETE",
      path: "/chats/c1/messages/m1/rating",
    });

    const faq = await api.getFaqTree!("ctx");
    expect(faq.map((item) => item.id)).toEqual([7]);

    const answer = await api.answerFaq!("c1", 7);
    expect(answer).toMatchObject({ chatId: "c1", text: "faq", id: "11" });
    expect(last()).toMatchObject({ method: "POST", path: "/chats/c1/faq/7" });

    const messages = await api.getMessages("c1");
    expect(messages.map((message) => [message.role, message.text])).toEqual([
      ["user", "hello"],
      ["assistant", ""],
    ]);
  });

  it("uploads a file as multipart with the chat id", async () => {
    const api = createHttpTransport({ baseUrl: BASE, paths });
    const file = new File(["abc"], "a.txt", { type: "text/plain" });

    const attachment = await api.upload!(file, {
      chatId: "c1",
      meta: { botModel: "gpt-5" },
    });

    expect(attachment).toMatchObject({ id: "5", name: "a.txt", size: 3 });
    expect(last()).toMatchObject({ method: "POST", path: "/files" });
    expect(last().headers.get("x-chat-bot-model")).toBe("gpt-5");
  });

  it("delivers a single HTTP answer and sends the idempotency key", async () => {
    const api = createHttpTransport({ baseUrl: BASE, paths });
    const result = collect();

    await api.startStream(outgoing(), result.handlers);

    expect(result.reply).toMatchObject({
      chatId: "c1",
      text: "answer",
      id: "4",
    });
    expect(result.error).toBeUndefined();
    expect(JSON.parse(last().body)).toMatchObject({
      content: "hi",
      client_id: "client-1",
    });
    expect(last().headers.get("x-chat-bot-model")).toBe("gpt-5");
  });

  it("maps a 5xx to a retryable HttpError", async () => {
    server.use(
      http.get(
        `${BASE}/contexts/:contextId/chats`,
        () => new HttpResponse("down", { status: 503 })
      )
    );
    const api = createHttpTransport({ baseUrl: BASE, paths });

    const error = await api.listChats({ contextId: "ctx" }).then(
      () => undefined,
      (caught: unknown) => caught
    );

    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).retryable).toBe(true);
  });
});

describe("sse transport contract", () => {
  it("streams deltas and the terminal media", async () => {
    streamMode = "sse";
    const api = createSseTransport({ baseUrl: BASE, paths });
    const result = collect();

    await api.startStream(outgoing(), result.handlers);

    expect(result.chunks.join("")).toBe("Hello");
    expect(result.reply).toMatchObject({
      chatId: "c1",
      text: "Hello",
      id: "5",
    });
    expect(result.reply?.media?.images).toEqual([
      { url: "https://img", alt: "pic" },
    ]);
    expect(last().headers.get("x-chat-client-id")).toBe("c-42");
  });

  it("resolves on abort without reporting an error", async () => {
    server.use(
      http.post(`${BASE}/chats/:chatId/messages/stream`, ({ request }) => {
        const hanging = new ReadableStream<Uint8Array>({
          start(controller) {
            // MSW does not cancel a synthesized body on abort: mirror what a
            // real server does when the client disconnects.
            request.signal.addEventListener("abort", () => {
              controller.error(new DOMException("aborted", "AbortError"));
            });
          },
        });
        return new HttpResponse(hanging, {
          headers: { "content-type": "text/event-stream" },
        });
      })
    );
    const api = createSseTransport({ baseUrl: BASE, paths });
    const result = collect();

    const finished = api.startStream(outgoing(), result.handlers);
    await new Promise((resolve) => setTimeout(resolve, 10));
    api.abort("c1");
    await finished;

    expect(result.error).toBeUndefined();
    expect(result.reply).toBeUndefined();
  });
});
