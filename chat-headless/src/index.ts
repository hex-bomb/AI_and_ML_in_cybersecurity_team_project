import { createChatCore } from "./factories/core";
import type { ChatCoreConfig, ChatCoreModel } from "./factories/core";
import { withFaq } from "./factories/faq";
import type { FaqLayer } from "./factories/faq";
import { withRating } from "./factories/rating";
import type { RatingLayer } from "./factories/rating";
import { withStreaming } from "./factories/streaming";
import type { StreamingLayer } from "./factories/streaming";
import { withAttachments } from "./factories/attachments";
import type {
  AttachmentConfig,
  AttachmentLayer,
} from "./factories/attachments";
import { withVoiceInput } from "./factories/voice";
import type { VoiceConfig, VoiceLayer } from "./factories/voice";
import type { ChatBotApi, ChatMeta, FaqApi, RatingApi } from "./types";

export { createChatCore } from "./factories/core";
export type {
  ChatCoreConfig,
  ChatCoreModel,
  ListChatsParams,
  HistoryParams,
  CreateChatParams,
  CloseChatParams,
} from "./factories/core";
export { withFaq, suggestFaq, findFaqQuestion } from "./factories/faq";
export type { FaqConfig, FaqLayer } from "./factories/faq";
export { withRating } from "./factories/rating";
export type { RatingConfig, RatingLayer } from "./factories/rating";
export { withStreaming } from "./factories/streaming";
export type { StreamConfig, StreamingLayer } from "./factories/streaming";
export { withAttachments } from "./factories/attachments";
export type {
  AttachmentConfig,
  AttachmentDraft,
  AttachmentLayer,
} from "./factories/attachments";
export { withVoiceInput } from "./factories/voice";
export type { VoiceConfig, VoiceLayer, VoiceStatus } from "./factories/voice";

export { createHttpTransport, createHttpApi } from "./transport/http";
export { encodeMetaHeaders, encodeOutgoing, HttpError } from "./transport/http";
export { parseReply } from "./transport/reply";
export type { ReplyFallback } from "./transport/reply";
export type {
  HttpClient,
  HttpConfig,
  HttpErrorKind,
  HttpRequest,
  TransportConfig,
  TransportPaths,
} from "./transport/http";
export { createSseTransport, createSseApi } from "./transport/sse";
export type { SseConfig } from "./transport/sse";
export {
  createWebSocketTransport,
  createWebSocketApi,
} from "./transport/websocket";
export type { WebSocketConfig, WsEvent } from "./transport/websocket";
export { createSseParser } from "./transport/sse-parser";
export type { SseEvent, SseParser } from "./transport/sse-parser";

export { createPcmRecorder, downsample } from "./voice/recorder";
export type { PcmRecorder, RecorderOptions } from "./voice/recorder";
export { createTranscriber } from "./voice/transcriber";
export type {
  Transcriber,
  TranscriberConfig,
  TranscriberEvents,
} from "./voice/transcriber";

export { ChatContractError } from "./contracts";
export { failureKind, isAbort } from "./util";
export * from "./types";

export interface ChatBotOptions<M extends ChatMeta = ChatMeta> {
  contextId?: string;
  meta?: M;
  titleFromText?: (text: string) => string;
  describeError?: (error: unknown) => string;
  maxSuggestions?: number;
  schedule?: (run: () => void) => void;
  now?: () => string;
  nextId?: () => string;
  attachments?: Omit<AttachmentConfig, "api" | "describeError">;
  voice?: Omit<VoiceConfig, "describeError">;
  layers?: { faq?: boolean; rating?: boolean };
}

export type ChatBot<M extends ChatMeta = ChatMeta> = ChatCoreModel<M> &
  StreamingLayer &
  Partial<FaqLayer & RatingLayer & AttachmentLayer & VoiceLayer>;

// Recommended stack; compose the factories yourself to drop a layer.
export const createChatBot = <M extends ChatMeta = ChatMeta>(
  api: ChatBotApi,
  options: ChatBotOptions<M> = {}
): ChatBot<M> => {
  const core = createChatCore<M>({
    api,
    contextId: options.contextId,
    meta: options.meta,
    titleFromText: options.titleFromText,
    now: options.now,
    nextId: options.nextId,
    describeError: options.describeError,
  } satisfies ChatCoreConfig<M>);

  // One cast keeps the meta generic through the optional layers.
  let bot = core as unknown as ChatBot<M>;

  const faqApi: FaqApi | null =
    api.getFaqTree && api.answerFaq
      ? { getFaqTree: api.getFaqTree, answerFaq: api.answerFaq }
      : null;
  if (faqApi && options.layers?.faq !== false) {
    bot = withFaq(bot, {
      api: faqApi,
      maxSuggestions: options.maxSuggestions,
      describeError: options.describeError,
    });
  }

  const ratingApi: RatingApi | null =
    api.rate && api.unrate ? { rate: api.rate, unrate: api.unrate } : null;
  if (ratingApi && options.layers?.rating !== false) {
    bot = withRating(bot, {
      api: ratingApi,
      describeError: options.describeError,
    });
  }

  bot = withStreaming(bot, {
    api,
    schedule: options.schedule,
    now: options.now,
    describeError: options.describeError,
  });

  if (api.upload) {
    const { upload } = api;
    bot = withAttachments(bot, {
      ...options.attachments,
      api: { upload },
      describeError: options.describeError,
    });
  }
  if (options.voice) {
    bot = withVoiceInput(bot, {
      ...options.voice,
      describeError: options.describeError,
    });
  }
  return bot;
};
