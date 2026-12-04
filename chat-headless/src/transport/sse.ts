import { toA2ui, toMedia } from "../contracts";
import { parseReply } from "./reply";
import { createSseParser } from "./sse-parser";
import {
  createBaseApi,
  createTransportClient,
  encodeOutgoing,
  fill,
  HttpError,
  toError,
} from "./http";
import type { TransportConfig } from "./http";
import type {
  A2uiBlock,
  AssistantReply,
  ChatBotApi,
  ChatId,
  Media,
  Outgoing,
  StreamHandlers,
} from "../types";
import { NO_MEDIA } from "../types";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

export interface SseConfig extends TransportConfig {
  connectTimeoutMs?: number;
  idleTimeoutMs?: number;
}

export const createSseTransport = (config: SseConfig): ChatBotApi => {
  const client = createTransportClient(config);
  const base = createBaseApi(client, config);
  const encode = config.encodeMessage ?? encodeOutgoing;
  const controllers = new Map<ChatId, AbortController>();
  // Connect and idle limits are separate from the request timeout.
  const connectTimeoutMs = config.connectTimeoutMs ?? client.timeoutMs;
  const idleTimeoutMs = config.idleTimeoutMs ?? client.timeoutMs;

  const abortAll = (): void => {
    for (const controller of controllers.values()) controller.abort();
    controllers.clear();
  };

  const startStream = async (
    outgoing: Outgoing,
    handlers: StreamHandlers
  ): Promise<void> => {
    const { chatId } = outgoing;
    controllers.get(chatId)?.abort();
    const controller = new AbortController();
    controllers.set(chatId, controller);

    let timedOut = false;
    const connectTimer = setTimeout(() => {
      timedOut = true;
      controller.abort(new DOMException("timeout", "TimeoutError"));
    }, connectTimeoutMs);

    let settled = false;
    const finish = (reply: AssistantReply): void => {
      if (settled) return;
      settled = true;
      handlers.onDone(reply);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      handlers.onError(error);
    };
    const failTimeout = (message: string): void => {
      fail(
        new HttpError(message, {
          status: 0,
          kind: "network",
          retryable: true,
        })
      );
    };

    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const armIdle = (): void => {
      if (idleTimer !== null) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        controller.abort(new DOMException("timeout", "TimeoutError"));
        failTimeout("Stream idle for too long");
      }, idleTimeoutMs);
    };
    const disarmIdle = (): void => {
      if (idleTimer !== null) clearTimeout(idleTimer);
      idleTimer = null;
    };

    try {
      const response = await client.stream({
        method: "POST",
        path: fill(config.paths.sendStream, { chats_id: chatId }),
        body: encode(outgoing),
        signal: controller.signal,
        meta: outgoing.meta,
      });
      clearTimeout(connectTimer);
      if (!response.body) throw new Error("Response body is missing");

      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let text = "";
      let media: Media = NO_MEDIA;
      let a2ui: A2uiBlock[] = [];
      let terminal = false;

      const parser = createSseParser(({ event, data }) => {
        if (terminal) return;
        const payload = parseJson(data);
        switch (event) {
          case "delta": {
            const chunk =
              isRecord(payload) && typeof payload.text === "string"
                ? payload.text
                : "";
            if (chunk) {
              text += chunk;
              handlers.onChunk(chunk);
            }
            break;
          }
          case "media":
            media = toMedia(isRecord(payload) ? payload : null);
            break;
          case "a2ui":
            a2ui = toA2ui(
              isRecord(payload) ? payload.components ?? payload : payload
            );
            break;
          case "done": {
            terminal = true;
            finish(
              parseReply(payload, chatId, {
                text,
                media,
                a2ui,
              })
            );
            break;
          }
          case "error": {
            terminal = true;
            fail(
              new Error(
                isRecord(payload) && typeof payload.message === "string"
                  ? payload.message
                  : "Stream error"
              )
            );
            break;
          }
          default:
            break;
        }
      });

      armIdle();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        armIdle();
        parser.push(decoder.decode(value, { stream: true }));
        // Stop once the answer is complete; the server may keep the socket open.
        if (terminal) break;
      }

      if (terminal) {
        reader.cancel().catch(() => {});
        return;
      }
      // Flush the decoder: the last bytes may split a character.
      parser.push(decoder.decode());
      parser.end();
      if (!settled) fail(new Error("Stream ended without a result"));
    } catch (error) {
      if (!settled) {
        if (timedOut) failTimeout("Stream connect timed out");
        else if (!controller.signal.aborted) fail(toError(error));
      }
    } finally {
      clearTimeout(connectTimer);
      disarmIdle();
      if (controllers.get(chatId) === controller) controllers.delete(chatId);
    }
  };

  return {
    ...base,
    startStream,
    abort: (chatId) => {
      controllers.get(chatId)?.abort();
      controllers.delete(chatId);
    },
    abortAll,
    dispose: abortAll,
  };
};

export const createSseApi = createSseTransport;

export type { SsePaths } from "./http";
