import { describe, expect, it } from "vitest";
import { createSseTransport } from "../src/transport/sse";
import { HttpError, createHttpTransport } from "../src/transport/http";
import type { TransportPaths } from "../src/transport/http";
import type { AssistantReply } from "../src/types";

const paths: TransportPaths = {
  listChats: "/chats",
  chatMessages: "/chats/{chats_id}/messages",
  createChat: "/chats",
  closeChat: "/chats/{chats_id}",
  sendStream: "/chats/{chats_id}/messages/stream",
  faqTree: "/contexts/{contexts_id}/topics",
  faqAnswer: "/chats/{chats_id}/faq/{qa_pairs_id}",
  rate: "/chats/{chats_id}/messages/{messages_id}/rating",
  upload: "/uploads",
};

const responseOf = (frames: string, chunkSize = frames.length): Response => {
  const bytes = new TextEncoder().encode(frames);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        controller.enqueue(bytes.slice(offset, offset + chunkSize));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
};

/** A stream that delivered its frames but never closes. */
const openResponseOf = (frames: string): Response => {
  const bytes = new TextEncoder().encode(frames);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
    },
  });
  return new Response(stream, { status: 200 });
};

const doneFrame =
  'event: done\ndata: {"assistant_message":{"messages_id":5,"role":"assistant","content":""}}\n\n';

describe("sse transport", () => {
  it("streams deltas and resolves the final message", async () => {
    let requestUrl = "";
    let actorHeader = "";
    let sentBody = "";
    const frames = [
      'event: delta\ndata: {"text":"Hel"}\n\n',
      'event: delta\ndata: {"text":"lo"}\n\n',
      doneFrame,
    ].join("");

    const api = createSseTransport({
      baseUrl: "https://api.example",
      paths,
      actorId: () => "actor-1",
      fetch: async (input, init) => {
        requestUrl = String(input);
        actorHeader =
          (init?.headers as Record<string, string>)?.["X-Actor-ID"] ?? "";
        sentBody = String(init?.body);
        return responseOf(frames, 7);
      },
    });

    const chunks: string[] = [];
    let reply: AssistantReply | undefined;

    await api.startStream(
      { chatId: "c1", text: "hi", clientId: "c1", meta: {} },
      {
        onChunk: (chunk) => chunks.push(chunk),
        onDone: (result) => {
          reply = result;
        },
        onError: (error) => {
          throw error;
        },
      }
    );

    expect(requestUrl).toBe("https://api.example/chats/c1/messages/stream");
    expect(actorHeader).toBe("actor-1");
    expect(JSON.parse(sentBody)).toMatchObject({
      content: "hi",
      client_id: "c1",
    });
    expect(chunks.join("")).toBe("Hello");
    expect(reply).toMatchObject({ chatId: "c1", text: "Hello", id: "5" });
  });

  it("resolves on `done` even when the stream stays open", async () => {
    const frames = 'event: delta\ndata: {"text":"late"}\n\n' + doneFrame;
    const api = createSseTransport({
      paths,
      fetch: async () => openResponseOf(frames),
    });

    let reply: AssistantReply | undefined;
    await api.startStream(
      { chatId: "c1", text: "hi", clientId: "c1", meta: {} },
      {
        onChunk: () => {},
        onDone: (result) => {
          reply = result;
        },
        onError: (error) => {
          throw error;
        },
      }
    );

    expect(reply).toMatchObject({ text: "late", id: "5" });
  });

  it("reports a stream error event", async () => {
    const api = createSseTransport({
      paths,
      fetch: async () =>
        responseOf('event: error\ndata: {"message":"модель недоступна"}\n\n'),
    });

    let reason = "";
    await api.startStream(
      { chatId: "c1", text: "hi", clientId: "c1", meta: {} },
      {
        onChunk: () => {},
        onDone: () => {},
        onError: (error) => {
          reason = error.message;
        },
      }
    );

    expect(reason).toBe("модель недоступна");
  });

  it("keeps a media event when `done` also carries an assistant message", async () => {
    const frames =
      'event: media\ndata: {"images":[{"url":"https://x.test/a.png","alt_text":"a"}]}\n\n' +
      doneFrame;
    const api = createSseTransport({
      paths,
      fetch: async () => responseOf(frames),
    });

    let reply: AssistantReply | undefined;
    await api.startStream(
      { chatId: "c1", text: "hi", clientId: "c1", meta: {} },
      {
        onChunk: () => {},
        onDone: (result) => {
          reply = result;
        },
        onError: (error) => {
          throw error;
        },
      }
    );

    expect(reply?.media?.images).toEqual([
      { url: "https://x.test/a.png", alt: "a" },
    ]);
  });
});

describe("http transport", () => {
  it("delivers a plain answer through onDone", async () => {
    const api = createHttpTransport({
      paths,
      fetch: async () =>
        new Response(
          JSON.stringify({
            assistant_message: {
              messages_id: 9,
              role: "assistant",
              content: "answer",
            },
          }),
          { status: 200 }
        ),
    });

    let reply: AssistantReply | undefined;
    await api.startStream(
      { chatId: "c1", text: "hi", clientId: "c1", meta: {} },
      {
        onChunk: () => {},
        onDone: (result) => {
          reply = result;
        },
        onError: (error) => {
          throw error;
        },
      }
    );

    expect(reply).toMatchObject({ chatId: "c1", text: "answer", id: "9" });
  });

  it("reports a failed answer through onError without rejecting", async () => {
    const api = createHttpTransport({
      paths,
      fetch: async () => new Response("down", { status: 503 }),
    });

    let failure: Error | undefined;
    await api.startStream(
      { chatId: "c1", text: "hi", clientId: "c1", meta: {} },
      {
        onChunk: () => {},
        onDone: () => {},
        onError: (error) => {
          failure = error;
        },
      }
    );

    expect(failure?.message).toMatch(/HTTP 503/);
  });

  it("treats a 204 No Content as success for close/rate/unrate", async () => {
    const methods: string[] = [];
    const api = createHttpTransport({
      paths,
      fetch: async (_input, init) => {
        methods.push(String(init?.method));
        return new Response(null, { status: 204 });
      },
    });

    await expect(api.closeChat("c1")).resolves.toBeUndefined();
    await expect(api.rate!("c1", "m1", 1)).resolves.toBeUndefined();
    await expect(api.unrate!("c1", "m1")).resolves.toBeUndefined();
    expect(methods).toEqual(["PATCH", "PUT", "DELETE"]);
  });

  it("rejects a 503 with a retryable HttpError", async () => {
    const api = createHttpTransport({
      paths,
      fetch: async () => new Response("nope", { status: 503 }),
    });

    const error = await api.listChats({ contextId: "x" }).then(
      () => undefined,
      (caught: unknown) => caught
    );

    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).status).toBe(503);
    expect((error as HttpError).retryable).toBe(true);
    expect((error as HttpError).message).toMatch(/HTTP 503/);
  });

  it("rejects a response that violates the contract", async () => {
    const api = createHttpTransport({
      paths,
      fetch: async () =>
        new Response(JSON.stringify({ chats_id: { bad: true } }), {
          status: 200,
        }),
    });

    await expect(api.listChats({ contextId: "x" })).rejects.toThrow(
      /Invalid chats payload/
    );
  });

  it("rejects an empty body on a read endpoint instead of returning undefined", async () => {
    const api = createHttpTransport({
      paths,
      fetch: async () => new Response("", { status: 200 }),
    });

    await expect(api.listChats({ contextId: "x" })).rejects.toThrow(
      /Empty response body/
    );
    await expect(api.getMessages("c1")).rejects.toThrow(/Empty response body/);
    await expect(api.createChat({ contextId: "x" })).rejects.toThrow(
      /Empty response body/
    );
  });

  it("uploads a file as multipart FormData", async () => {
    let requestUrl = "";
    let captured: RequestInit | undefined;

    const api = createHttpTransport({
      baseUrl: "https://api.example",
      paths,
      fetch: async (input, init) => {
        requestUrl = String(input);
        captured = init;
        return new Response(
          JSON.stringify({
            id: 7,
            name: "a.txt",
            size: 3,
            type: "text/plain",
          }),
          { status: 200 }
        );
      },
    });

    const upload = api.upload;
    expect(upload).toBeTypeOf("function");

    const file = new File(["abc"], "a.txt", { type: "text/plain" });
    const attachment = await upload!(file, { chatId: "c1" });

    expect(requestUrl).toBe("https://api.example/uploads");
    expect(captured?.method).toBe("POST");
    const form = captured?.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    expect((form.get("file") as File).name).toBe("a.txt");
    expect(form.get("chats_id")).toBe("c1");
    expect(
      (captured?.headers as Record<string, string>)?.["Content-Type"]
    ).toBeUndefined();
    expect(attachment).toEqual({
      id: "7",
      name: "a.txt",
      size: 3,
      type: "text/plain",
    });
  });
});
