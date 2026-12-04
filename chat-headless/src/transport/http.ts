import {
  parseAttachment,
  parseChat,
  parseChats,
  parseFaqReply,
  parseFaqTree,
  parseMessages,
} from "../contracts";
import { parseReply as parseFinalReply } from "./reply";
import type {
  AssistantReply,
  AttachmentApi,
  ChatApi,
  ChatBotApi,
  ChatId,
  ChatMeta,
  FaqApi,
  Outgoing,
  RatingApi,
  StreamHandlers,
} from "../types";

export interface HttpConfig {
  baseUrl?: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
  headers?: () => Record<string, string> | Record<string, string>;
  encodeMeta?: (meta: ChatMeta) => Record<string, string>;
}

export type HttpErrorKind = "http" | "network" | "abort" | "parse";

interface HttpErrorInit {
  status: number;
  kind: HttpErrorKind;
  retryable?: boolean;
  body?: string;
}

export class HttpError extends Error {
  status: number;
  kind: HttpErrorKind;
  retryable: boolean;
  body?: string;

  constructor(message: string, init: HttpErrorInit) {
    super(message);
    this.name = init.kind === "abort" ? "AbortError" : "HttpError";
    this.status = init.status;
    this.kind = init.kind;
    this.retryable = init.retryable ?? false;
    this.body = init.body;
  }
}

export interface HttpRequest {
  method?: string;
  path: string;
  body?: unknown;
  signal?: AbortSignal;
  meta?: ChatMeta;
}

export interface HttpClient {
  url(path: string): string;
  request<T>(req: HttpRequest, parse: (body: unknown) => T): Promise<T>;
  requestVoid(req: HttpRequest): Promise<void>;
  stream(req: HttpRequest): Promise<Response>;
  fetch: typeof fetch;
  timeoutMs: number;
  headers: Record<string, string>;
}

export const fill = (path: string, vars: Record<string, string>): string =>
  path.replace(/\{(\w+)\}/g, (_, key: string) => {
    const value = vars[key];
    if (value === undefined) throw new Error(`Missing path variable: ${key}`);
    return encodeURIComponent(value);
  });

export const toError = (error: unknown): Error =>
  error instanceof Error ? error : new Error(String(error));

const resolveHeaders = (
  headers: HttpConfig["headers"]
): Record<string, string> =>
  typeof headers === "function" ? headers() : headers ?? {};

const headerName = (key: string): string =>
  key
    .replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)
    .replace(/[^a-z0-9-]/gi, "")
    .replace(/^-+/, "")
    .split("-")
    .filter(Boolean)
    .map((part) => part[0]?.toUpperCase() + part.slice(1))
    .join("-");

export const encodeMetaHeaders = (meta: ChatMeta): Record<string, string> => {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (value === undefined || value === null) continue;
    const name = headerName(key);
    if (name) headers[`X-Chat-${name}`] = String(value);
  }
  return headers;
};

const EMPTY = Symbol("empty-body");

const isForm = (body: unknown): body is FormData =>
  typeof FormData !== "undefined" && body instanceof FormData;

interface LinkedSignal {
  signal: AbortSignal;
  timedOut(): boolean;
  cleanup(): void;
}

// Caller signal plus timeout; whichever fires first.
const linkSignal = (
  caller: AbortSignal | undefined,
  timeoutMs: number
): LinkedSignal => {
  const timeout = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    timeout.abort(new DOMException("timeout", "TimeoutError"));
  }, timeoutMs);
  const timeoutSignal = timeout.signal;
  const cleanup = (): void => clearTimeout(timer);
  const isTimedOut = (): boolean => timedOut;

  if (!caller) return { signal: timeoutSignal, timedOut: isTimedOut, cleanup };

  const any = (
    AbortSignal as unknown as {
      any?: (signals: AbortSignal[]) => AbortSignal;
    }
  ).any;
  if (typeof any === "function")
    return {
      signal: any([caller, timeoutSignal]),
      timedOut: isTimedOut,
      cleanup,
    };

  const controller = new AbortController();
  const forward = (): void =>
    controller.abort(caller.aborted ? caller.reason : timeoutSignal.reason);
  if (caller.aborted || timeoutSignal.aborted) forward();
  else {
    caller.addEventListener("abort", forward, { once: true });
    timeoutSignal.addEventListener("abort", forward, { once: true });
  }
  return {
    signal: controller.signal,
    timedOut: isTimedOut,
    cleanup: () => {
      clearTimeout(timer);
      caller.removeEventListener("abort", forward);
      timeoutSignal.removeEventListener("abort", forward);
    },
  };
};

const buildInit = (
  req: HttpRequest,
  signal: AbortSignal | undefined,
  headers: Record<string, string>
): RequestInit => {
  const form = isForm(req.body);
  const body =
    req.body === undefined
      ? undefined
      : form
      ? req.body
      : JSON.stringify(req.body);
  return {
    method: req.method ?? "GET",
    headers,
    body: body as BodyInit | undefined,
    signal,
  };
};

const safeText = (response: Response): Promise<string> =>
  response.text().catch(() => "");

const httpFailure = (response: Response, body: string): HttpError => {
  const status = response.status;
  const snippet = body.slice(0, 200);
  return new HttpError(`HTTP ${status}${snippet ? `: ${snippet}` : ""}`, {
    status,
    kind: "http",
    retryable: status === 429 || status >= 500,
    body: snippet,
  });
};

const readJson = async (response: Response): Promise<unknown> => {
  const text = await safeText(response);
  if (response.status === 204 || response.status === 205 || !text.trim())
    return EMPTY;
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError("Invalid JSON in response", {
      status: response.status,
      kind: "parse",
      body: text.slice(0, 200),
    });
  }
};

const wrapFailure = (
  error: unknown,
  caller: AbortSignal | undefined,
  timedOut: boolean
): HttpError => {
  if (error instanceof HttpError) return error;
  if (caller?.aborted)
    return new HttpError("Request aborted", {
      status: 0,
      kind: "abort",
      retryable: false,
    });
  if (timedOut)
    return new HttpError("Request timed out", {
      status: 0,
      kind: "network",
      retryable: true,
    });
  return new HttpError(toError(error).message, {
    status: 0,
    kind: "network",
    retryable: true,
  });
};

export const createHttpClient = (config: HttpConfig = {}): HttpClient => {
  const baseUrl = config.baseUrl ?? "";
  const timeoutMs = config.timeoutMs ?? 30_000;
  const fetchImpl = config.fetch ?? globalThis.fetch;
  const extraHeaders = (): Record<string, string> =>
    resolveHeaders(config.headers);
  const encodeMeta = config.encodeMeta ?? encodeMetaHeaders;

  const requestHeaders = (req: HttpRequest): Record<string, string> => {
    const meta = encodeMeta(req.meta ?? {});
    const body = req.body;
    return {
      ...(body !== undefined && !isForm(body)
        ? { "Content-Type": "application/json" }
        : {}),
      ...meta,
      ...extraHeaders(),
    };
  };

  const url = (path: string): string => `${baseUrl}${path}`;

  const request = async <T>(
    req: HttpRequest,
    parse: (body: unknown) => T
  ): Promise<T> => {
    const linked = linkSignal(req.signal, timeoutMs);
    try {
      let response: Response;
      try {
        response = await fetchImpl(
          url(req.path),
          buildInit(req, linked.signal, requestHeaders(req))
        );
      } catch (error) {
        throw wrapFailure(error, req.signal, linked.timedOut());
      }
      if (!response.ok) throw httpFailure(response, await safeText(response));
      const payload = await readJson(response);
      if (payload === EMPTY)
        // An empty body on a read endpoint is an error, not empty data.
        throw new HttpError("Empty response body", {
          status: response.status,
          kind: "parse",
        });
      return parse(payload);
    } finally {
      linked.cleanup();
    }
  };

  const requestVoid = async (req: HttpRequest): Promise<void> => {
    const linked = linkSignal(req.signal, timeoutMs);
    try {
      let response: Response;
      try {
        response = await fetchImpl(
          url(req.path),
          buildInit(req, linked.signal, requestHeaders(req))
        );
      } catch (error) {
        throw wrapFailure(error, req.signal, linked.timedOut());
      }
      if (!response.ok) throw httpFailure(response, await safeText(response));
      await safeText(response);
    } finally {
      linked.cleanup();
    }
  };

  // No internal timeout: SSE keeps the socket open for minutes.
  const stream = async (req: HttpRequest): Promise<Response> => {
    let response: Response;
    try {
      response = await fetchImpl(
        url(req.path),
        buildInit(req, req.signal, requestHeaders(req))
      );
    } catch (error) {
      throw wrapFailure(error, req.signal, false);
    }
    if (!response.ok) throw httpFailure(response, await safeText(response));
    return response;
  };

  return {
    url,
    request,
    requestVoid,
    stream,
    fetch: fetchImpl,
    timeoutMs,
    get headers() {
      return extraHeaders();
    },
  };
};

export interface TransportPaths {
  listChats: string;
  chatMessages: string;
  createChat: string;
  closeChat: string;
  sendStream: string;
  faqTree: string;
  faqAnswer: string;
  rate: string;
  upload?: string;
}

export type SsePaths = TransportPaths;

export interface TransportConfig extends HttpConfig {
  paths: TransportPaths;
  actorId?: () => string | undefined;
  encodeMessage?: (outgoing: Outgoing) => unknown;
  parseReply?: (payload: unknown, chatId: ChatId) => AssistantReply;
}

export type BaseApi = ChatApi & FaqApi & RatingApi & Partial<AttachmentApi>;

export const encodeOutgoing = (outgoing: Outgoing): unknown => ({
  content: outgoing.text,
  attachments: outgoing.attachments?.map((attachment) => attachment.id),
  client_id: outgoing.clientId,
});

const transportHeaders =
  (config: TransportConfig): (() => Record<string, string>) =>
  () => {
    const base = resolveHeaders(config.headers);
    const actor = config.actorId?.();
    return actor ? { ...base, "X-Actor-ID": actor } : base;
  };

export const createTransportClient = (config: TransportConfig): HttpClient =>
  createHttpClient({ ...config, headers: transportHeaders(config) });

const encodeFaqAnswer = async (
  client: HttpClient,
  paths: TransportPaths,
  chatId: ChatId,
  faqId: number,
  options: { signal?: AbortSignal; meta?: ChatMeta } = {}
): Promise<AssistantReply> => {
  const reply = await client.request(
    {
      method: "POST",
      path: fill(paths.faqAnswer, {
        chats_id: chatId,
        qa_pairs_id: String(faqId),
      }),
      signal: options.signal,
      meta: options.meta,
    },
    parseFaqReply
  );
  return { chatId, ...reply };
};

export const createBaseApi = (
  client: HttpClient,
  config: TransportConfig
): BaseApi => {
  const { paths } = config;
  const uploadPath = paths.upload;

  return {
    listChats: ({ contextId }, options = {}) =>
      client.request(
        {
          method: "GET",
          path: fill(paths.listChats, { contexts_id: contextId }),
          signal: options.signal,
          meta: options.meta,
        },
        parseChats
      ),
    getMessages: (chatId, options = {}) =>
      client.request(
        {
          method: "GET",
          path: fill(paths.chatMessages, { chats_id: chatId }),
          signal: options.signal,
          meta: options.meta,
        },
        parseMessages
      ),
    createChat: ({ contextId }, options = {}) =>
      client.request(
        {
          method: "POST",
          path: paths.createChat,
          body: { contexts_id: contextId },
          signal: options.signal,
          meta: options.meta,
        },
        parseChat
      ),
    closeChat: (chatId, options = {}) =>
      client.requestVoid({
        method: "PATCH",
        path: fill(paths.closeChat, { chats_id: chatId }),
        body: { is_closed: true },
        signal: options.signal,
        meta: options.meta,
      }),
    getFaqTree: (contextId, options = {}) =>
      client.request(
        {
          method: "GET",
          path: fill(paths.faqTree, { contexts_id: contextId }),
          signal: options.signal,
          meta: options.meta,
        },
        parseFaqTree
      ),
    answerFaq: (chatId, faqId, options = {}) =>
      encodeFaqAnswer(client, paths, chatId, faqId, options),
    rate: (chatId, messageId, rating, options = {}) =>
      client.requestVoid({
        method: "PUT",
        path: fill(paths.rate, {
          chats_id: chatId,
          messages_id: messageId,
        }),
        body: { rating },
        signal: options.signal,
        meta: options.meta,
      }),
    unrate: (chatId, messageId, options = {}) =>
      client.requestVoid({
        method: "DELETE",
        path: fill(paths.rate, {
          chats_id: chatId,
          messages_id: messageId,
        }),
        signal: options.signal,
        meta: options.meta,
      }),
    ...(uploadPath
      ? {
          upload: (
            file: File,
            options: {
              chatId?: ChatId;
              signal?: AbortSignal;
              meta?: ChatMeta;
            } = {}
          ) => {
            const form = new FormData();
            form.append("file", file);
            if (options.chatId) form.append("chats_id", options.chatId);
            return client.request(
              {
                method: "POST",
                path: uploadPath,
                body: form,
                signal: options.signal,
                meta: options.meta,
              },
              parseAttachment
            );
          },
        }
      : {}),
  };
};

export const createHttpTransport = (config: TransportConfig): ChatBotApi => {
  const client = createTransportClient(config);
  const base = createBaseApi(client, config);
  const encode = config.encodeMessage ?? encodeOutgoing;
  const decodeReply = config.parseReply ?? parseFinalReply;
  const controllers = new Map<ChatId, AbortController>();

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
    let settled = false;

    try {
      const reply = await client.request(
        {
          method: "POST",
          path: fill(config.paths.sendStream, { chats_id: chatId }),
          body: encode(outgoing),
          signal: controller.signal,
          meta: outgoing.meta,
        },
        (payload) => decodeReply(payload, chatId)
      );
      if (controller.signal.aborted) return;
      settled = true;
      handlers.onDone(reply);
    } catch (error) {
      if (!settled && !controller.signal.aborted)
        handlers.onError(toError(error));
    } finally {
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

export const createHttpApi = createHttpTransport;
