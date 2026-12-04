import { parseReply } from "./reply";
import { toMedia } from "../contracts";
import {
  createBaseApi,
  createTransportClient,
  encodeOutgoing,
  toError,
} from "./http";
import type { TransportConfig } from "./http";
import type {
  AssistantReply,
  ChatBotApi,
  ChatId,
  Media,
  Outgoing,
  StreamHandlers,
} from "../types";

export type WsEvent =
  | { type: "delta"; text: string }
  | { type: "done"; reply: AssistantReply }
  | { type: "error"; message: string }
  | { type: "media"; media: Media };

export interface WebSocketConfig extends TransportConfig {
  url: string | ((chatId: ChatId) => string);
  protocols?: string[];
  connectTimeoutMs?: number;
  reconnect?: { attempts?: number; baseDelayMs?: number; maxDelayMs?: number };
  encode?: (outgoing: Outgoing) => unknown;
  decode?: (raw: unknown) => WsEvent;
  createSocket?: (url: string) => WebSocket;
}

const OPEN = 1;

const ONE_SOCKET =
  "WebSocket transport uses one socket; the url function returned a different url for this chat";

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const mediaOf = (reply: AssistantReply): Media | undefined => {
  const media = reply.media;
  if (!media) return undefined;
  const count = media.images.length + media.files.length + media.links.length;
  return count > 0 ? media : undefined;
};

const decodeDefault = (raw: unknown): WsEvent => {
  const record = isRecord(raw) ? raw : {};
  switch (record.type) {
    case "delta":
      return {
        type: "delta",
        text: typeof record.text === "string" ? record.text : "",
      };
    case "media":
      return { type: "media", media: toMedia(record) };
    case "done":
      return {
        type: "done",
        reply: parseReply(
          record,
          record.chats_id == null ? "" : String(record.chats_id)
        ),
      };
    case "error":
      return {
        type: "error",
        message:
          typeof record.message === "string" ? record.message : "Stream error",
      };
    default:
      throw new Error(`Unknown event type: ${String(record.type)}`);
  }
};

interface Pending {
  requestId: string;
  chatId: ChatId;
  handlers: StreamHandlers;
  text: string;
  media?: Media;
  timer: ReturnType<typeof setTimeout> | null;
  resolve: () => void;
}

export const createWebSocketTransport = (
  config: WebSocketConfig
): ChatBotApi => {
  const client = createTransportClient(config);
  const base = createBaseApi(client, config);
  const encode = config.encode ?? encodeOutgoing;
  const decode = config.decode ?? decodeDefault;
  const openSocket =
    config.createSocket ??
    ((url: string) => new WebSocket(url, config.protocols));
  const connectTimeoutMs = config.connectTimeoutMs ?? 10_000;
  const idleTimeoutMs = config.timeoutMs ?? 30_000;
  const maxAttempts = config.reconnect?.attempts ?? 5;
  const baseDelayMs = config.reconnect?.baseDelayMs ?? 500;
  const maxDelayMs = config.reconnect?.maxDelayMs ?? 8_000;

  const pending = new Map<string, Pending>();
  let socket: WebSocket | null = null;
  let socketUrl: string | null = null;
  let connecting: Promise<void> | null = null;
  let connectingUrl: string | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let attemptsLeft = maxAttempts;
  let lastChatId: ChatId = "";
  let counter = 0;

  const nextRequestId = (): string => {
    const uuid = globalThis.crypto?.randomUUID?.();
    return uuid ?? `req-${++counter}`;
  };

  const send = (payload: Record<string, unknown>): void => {
    if (!socket || socket.readyState !== OPEN) return;
    try {
      socket.send(JSON.stringify(payload));
    } catch {
      // a broken socket settles through its close handler
    }
  };

  const disarm = (entry: Pending): void => {
    if (entry.timer !== null) clearTimeout(entry.timer);
    entry.timer = null;
  };

  const arm = (entry: Pending): void => {
    disarm(entry);
    entry.timer = setTimeout(() => {
      settleError(entry, new Error("Stream idle for too long"));
    }, idleTimeoutMs);
  };

  const settleDone = (entry: Pending, reply: AssistantReply): void => {
    if (!pending.delete(entry.requestId)) return;
    disarm(entry);
    entry.handlers.onDone(reply);
    entry.resolve();
  };

  const settleError = (entry: Pending, error: Error): void => {
    if (!pending.delete(entry.requestId)) return;
    disarm(entry);
    entry.handlers.onError(error);
    entry.resolve();
  };

  // Route by request id, then chat id; never guess between two chats.
  const entryFor = (payload: unknown): Pending | undefined => {
    if (isRecord(payload)) {
      if (typeof payload.request_id === "string")
        return pending.get(payload.request_id);
      const chatId = payload.chats_id ?? payload.chat_id;
      if (chatId !== undefined) {
        const wanted = String(chatId);
        for (const entry of pending.values())
          if (entry.chatId === wanted) return entry;
        return undefined;
      }
    }
    if (pending.size !== 1) return undefined;
    return pending.values().next().value;
  };

  const onMessage = (data: unknown): void => {
    let payload: unknown;
    try {
      payload = JSON.parse(typeof data === "string" ? data : String(data));
    } catch {
      return;
    }

    const entry = entryFor(payload);
    if (!entry) return;
    arm(entry);

    let event: WsEvent;
    try {
      event = decode(payload);
    } catch {
      return;
    }

    switch (event.type) {
      case "delta":
        entry.text += event.text;
        entry.handlers.onChunk(event.text);
        break;
      case "media":
        entry.media = event.media;
        break;
      case "done":
        settleDone(entry, {
          ...event.reply,
          chatId: event.reply.chatId || entry.chatId,
          text: entry.text || event.reply.text,
          media: mediaOf(event.reply) ?? entry.media,
        });
        break;
      case "error":
        settleError(entry, new Error(event.message));
        break;
    }
  };

  const armReconnect = (): void => {
    if (reconnectTimer || attemptsLeft <= 0) return;
    const attempt = maxAttempts - attemptsLeft;
    attemptsLeft -= 1;
    const delay = Math.min(baseDelayMs * 2 ** attempt, maxDelayMs);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect(lastChatId).catch(() => armReconnect());
    }, delay);
  };

  // Fail everything in flight, then reconnect with backoff.
  const lost = (): void => {
    const entries = [...pending.values()];
    pending.clear();
    socket = null;
    socketUrl = null;
    connecting = null;
    connectingUrl = null;
    for (const entry of entries) {
      disarm(entry);
      entry.handlers.onError(new Error("connection closed"));
      entry.resolve();
    }
    armReconnect();
  };

  const connect = (chatId: ChatId): Promise<void> => {
    const url =
      typeof config.url === "function" ? config.url(chatId) : config.url;
    if (socket && socket.readyState === OPEN) {
      if (socketUrl !== null && socketUrl !== url)
        return Promise.reject(new Error(ONE_SOCKET));
      return Promise.resolve();
    }
    if (connecting) {
      if (connectingUrl !== null && connectingUrl !== url)
        return Promise.reject(new Error(ONE_SOCKET));
      return connecting;
    }
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    lastChatId = chatId;

    const ws = openSocket(url);
    socket = ws;
    socketUrl = url;

    const promise = new Promise<void>((resolve, reject) => {
      let opened = false;
      let finished = false;

      const finish = (error?: Error): void => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        connecting = null;
        connectingUrl = null;
        if (error) {
          if (socket === ws) {
            socket = null;
            socketUrl = null;
          }
          reject(error);
        } else {
          resolve();
        }
      };

      const timer = setTimeout(() => {
        ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
        try {
          ws.close();
        } catch {
          // already closed
        }
        if (socket === ws) {
          socket = null;
          socketUrl = null;
        }
        finish(new Error("connect timeout"));
      }, connectTimeoutMs);

      ws.onopen = () => {
        opened = true;
        attemptsLeft = maxAttempts;
        finish();
      };
      ws.onmessage = (event) => onMessage(event.data);
      ws.onerror = () => {
        if (socket !== ws) return;
        if (opened) lost();
        else finish(new Error("connection closed"));
      };
      ws.onclose = () => {
        if (socket !== ws) return;
        if (opened) lost();
        finish(new Error("connection closed"));
      };
    });

    connecting = promise;
    connectingUrl = url;
    return promise;
  };

  const startStream = (
    outgoing: Outgoing,
    handlers: StreamHandlers
  ): Promise<void> => {
    const { chatId } = outgoing;
    const requestId = nextRequestId();

    return new Promise<void>((resolve) => {
      const entry: Pending = {
        requestId,
        chatId,
        handlers,
        text: "",
        timer: null,
        resolve,
      };
      pending.set(requestId, entry);

      const sendRequest = (): void => {
        if (!pending.has(requestId)) return;
        if (!socket || socket.readyState !== OPEN) {
          settleError(entry, new Error("connection closed"));
          return;
        }
        const encoded = encode(outgoing);
        const body = isRecord(encoded) ? encoded : { content: outgoing.text };
        const metaKeys = Object.keys(outgoing.meta);
        try {
          socket.send(
            JSON.stringify({
              ...body,
              request_id: requestId,
              chats_id: chatId,
              ...(metaKeys.length > 0 ? { meta: outgoing.meta } : {}),
            })
          );
          arm(entry);
        } catch (error) {
          settleError(entry, toError(error));
        }
      };

      try {
        connect(chatId).then(sendRequest, (error: unknown) =>
          settleError(entry, toError(error))
        );
      } catch (error) {
        settleError(entry, toError(error));
      }
    });
  };

  const abortRequests = (match: (entry: Pending) => boolean): void => {
    for (const entry of [...pending.values()]) {
      if (!match(entry)) continue;
      pending.delete(entry.requestId);
      disarm(entry);
      send({
        type: "abort",
        chats_id: entry.chatId,
        request_id: entry.requestId,
      });
      entry.resolve();
    }
  };

  const dispose = (): void => {
    if (reconnectTimer) clearTimeout(reconnectTimer);
    reconnectTimer = null;
    abortRequests(() => true);
    const current = socket;
    socket = null;
    socketUrl = null;
    connecting = null;
    connectingUrl = null;
    try {
      current?.close();
    } catch {
      // already closed
    }
  };

  return {
    ...base,
    startStream,
    abort: (chatId) => abortRequests((entry) => entry.chatId === chatId),
    abortAll: () => abortRequests(() => true),
    dispose,
  };
};

export const createWebSocketApi = createWebSocketTransport;
