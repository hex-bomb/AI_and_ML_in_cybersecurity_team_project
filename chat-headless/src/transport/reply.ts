import {
  ChatContractError,
  parseMessages,
  toA2ui,
  toMedia,
} from "../contracts";
import type { A2uiBlock, AssistantReply, ChatId, Media } from "../types";
import { NO_MEDIA } from "../types";

// One decoder for every transport, so their replies cannot disagree.

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const countMedia = (media?: Media | null): number =>
  media ? media.images.length + media.files.length + media.links.length : 0;

export interface ReplyFallback {
  text?: string;
  media?: Media;
  a2ui?: A2uiBlock[];
}

export const parseReply = (
  payload: unknown,
  chatId: ChatId,
  fallback: ReplyFallback = {}
): AssistantReply => {
  if (!isRecord(payload))
    throw new ChatContractError("reply", "expected an object");

  const rawMessage = payload.assistant_message;
  const message =
    rawMessage === undefined || rawMessage === null
      ? undefined
      : parseMessages([rawMessage])[0];

  const wrapped =
    message !== undefined ||
    payload.assistant_media != null ||
    typeof payload.text === "string" ||
    payload.a2ui !== undefined ||
    payload.components !== undefined;

  if (!wrapped) {
    const bare = parseMessages([payload])[0];
    if (!bare) throw new ChatContractError("reply", "unrecognized shape");
    return {
      chatId,
      text: fallback.text || bare.text,
      media: bare.media,
      a2ui: bare.a2ui,
      id: bare.id,
      createdAt: bare.createdAt,
      rating: bare.rating,
    };
  }

  const media =
    payload.assistant_media != null
      ? toMedia(payload.assistant_media)
      : // `assistant_message` always carries a Media object, empty when it has
      countMedia(message?.media) > 0
      ? message?.media
      : fallback.media;
  const a2ui = toA2ui(payload.a2ui ?? payload.components);

  return {
    chatId,
    text:
      fallback.text ||
      message?.text ||
      (typeof payload.text === "string" ? payload.text : ""),
    media: media ?? fallback.media ?? NO_MEDIA,
    ...(a2ui.length > 0
      ? { a2ui }
      : message?.a2ui
      ? { a2ui: message.a2ui }
      : fallback.a2ui
      ? { a2ui: fallback.a2ui }
      : {}),
    ...(message?.id !== undefined ? { id: message.id } : {}),
    ...(message?.createdAt !== undefined
      ? { createdAt: message.createdAt }
      : {}),
    ...(message?.rating !== undefined ? { rating: message.rating } : {}),
  };
};
