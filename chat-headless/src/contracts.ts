import * as v from "valibot";
import type {
  A2uiBlock,
  Attachment,
  Chat,
  FaqItem,
  Image,
  Link,
  Media,
  Message,
  Rating,
} from "./types";

export class ChatContractError extends Error {
  constructor(what: string, details: string) {
    super(`Invalid ${what} payload: ${details}`);
    this.name = "ChatContractError";
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const parse = <S extends v.GenericSchema>(
  schema: S,
  input: unknown,
  what: string
): v.InferOutput<S> => {
  const result = v.safeParse(schema, input);
  if (!result.success)
    throw new ChatContractError(what, v.summarize(result.issues));
  return result.output;
};

// Browsers strip control chars before parsing a scheme, so normalize first.
const SAFE_PROTOCOLS = new Set(["http:", "https:", "mailto:", "tel:", "blob:"]);

// eslint-disable-next-line no-control-regex -- control characters are the point
const CONTROL = /[\u0000-\u001f\u007f]/g;

export const isSafeUrl = (value: string): boolean => {
  const normalized = value.replace(CONTROL, "").trim();
  if (normalized.length === 0) return false;
  try {
    return SAFE_PROTOCOLS.has(
      new URL(normalized, "https://chat.invalid/").protocol
    );
  } catch {
    return false;
  }
};

const SafeUrl = v.pipe(v.string(), v.check(isSafeUrl, "Unsafe URL"));

const LinkSchema = v.object({
  url: SafeUrl,
  title: v.string(),
  link_type: v.picklist(["external", "internal", "download", "video"]),
});

const ImageSchema = v.object({
  url: SafeUrl,
  alt_text: v.optional(v.nullable(v.string())),
});

const MediaSchema = v.object({
  images: v.optional(v.array(ImageSchema)),
  links: v.optional(v.array(LinkSchema)),
  files: v.optional(v.array(LinkSchema)),
});

const ChatSchema = v.object({
  chats_id: v.union([v.string(), v.number()]),
  contexts_id: v.optional(v.nullable(v.union([v.string(), v.number()]))),
  is_closed: v.optional(v.nullable(v.boolean())),
  title: v.optional(v.nullable(v.string())),
  created_at: v.optional(v.nullable(v.string())),
});

const AttachmentSchema = v.object({
  id: v.optional(v.nullable(v.union([v.string(), v.number()]))),
  file_id: v.optional(v.nullable(v.union([v.string(), v.number()]))),
  file: v.optional(v.nullable(v.union([v.string(), v.number()]))),
  name: v.optional(v.nullable(v.string())),
  file_name: v.optional(v.nullable(v.string())),
  filename: v.optional(v.nullable(v.string())),
  size: v.optional(v.nullable(v.union([v.number(), v.string()]))),
  content_length: v.optional(v.nullable(v.union([v.number(), v.string()]))),
  type: v.optional(v.nullable(v.string())),
  mime_type: v.optional(v.nullable(v.string())),
  url: v.optional(v.nullable(v.string())),
  link: v.optional(v.nullable(v.string())),
});

const MessageSchema = v.object({
  messages_id: v.union([v.string(), v.number()]),
  chats_id: v.optional(v.nullable(v.union([v.string(), v.number()]))),
  role: v.picklist(["user", "assistant"]),
  content: v.nullable(v.string()),
  created_at: v.optional(v.nullable(v.string())),
  rating: v.optional(v.nullable(v.number())),
  client_id: v.optional(v.nullable(v.union([v.string(), v.number()]))),
  a2ui: v.optional(v.unknown()),
  images: v.optional(v.unknown()),
  links: v.optional(v.unknown()),
  attachments: v.optional(v.nullable(v.array(AttachmentSchema))),
  files: v.optional(v.nullable(v.array(AttachmentSchema))),
});

interface RawQuestion {
  qa_pairs_id: number;
  question: string;
  answer: string;
  images?: { url: string; alt_text?: string | null }[] | null;
  links?: { url: string; title: string; link_type: string }[] | null;
}

const QuestionSchema: v.GenericSchema<unknown, RawQuestion> = v.object({
  qa_pairs_id: v.number(),
  question: v.string(),
  answer: v.string(),
  images: v.optional(v.nullable(v.array(ImageSchema))),
  links: v.optional(v.nullable(v.array(LinkSchema))),
});

const toLink = (raw: {
  url: string;
  title: string;
  link_type: string;
}): Link => ({
  url: raw.url,
  title: raw.title,
  kind: raw.link_type as Link["kind"],
});

const toImage = (raw: { url: string; alt_text?: string | null }): Image => ({
  url: raw.url,
  alt: raw.alt_text ?? "",
});

type RawAttachment = v.InferOutput<typeof AttachmentSchema>;

const normalizeAttachment = (raw: RawAttachment): Attachment | null => {
  const id = raw.id ?? raw.file_id ?? raw.file;
  if (id === undefined || id === null) return null;
  const name = raw.name ?? raw.file_name ?? raw.filename;
  const size = raw.size ?? raw.content_length ?? 0;
  const type = raw.type ?? raw.mime_type ?? "application/octet-stream";
  const url = raw.url ?? raw.link;
  return {
    id: String(id),
    name: typeof name === "string" ? name : String(id),
    size: typeof size === "number" ? size : Number(size) || 0,
    type: typeof type === "string" ? type : "application/octet-stream",
    ...(typeof url === "string" && isSafeUrl(url) ? { url } : {}),
  };
};

const toAttachments = (raw: RawAttachment[] | null | undefined): Attachment[] =>
  (raw ?? []).flatMap((item) => {
    const attachment = normalizeAttachment(item);
    return attachment ? [attachment] : [];
  });

const parseItems = <S extends v.GenericSchema>(
  value: unknown,
  schema: S
): v.InferOutput<S>[] => {
  if (!Array.isArray(value)) return [];
  const output: v.InferOutput<S>[] = [];
  for (const item of value) {
    const result = v.safeParse(schema, item);
    if (result.success) output.push(result.output);
  }
  return output;
};

export const toMedia = (
  raw: { images?: unknown; links?: unknown; files?: unknown } | null | undefined
): Media => {
  const input = isRecord(raw) ? raw : {};
  const links = [
    ...parseItems(input.links, LinkSchema),
    ...parseItems(input.files, LinkSchema),
  ].map(toLink);
  return {
    images: parseItems(input.images, ImageSchema).map(toImage),
    files: links.filter((link) => link.kind === "download"),
    links: links.filter((link) => link.kind !== "download"),
  };
};

const toRating = (raw: number | null | undefined): Rating | null =>
  raw === 1 || raw === -1 ? raw : null;

const toId = (raw: string | number): string => String(raw);

const toDate = (raw: string | null | undefined): string =>
  raw ?? new Date().toISOString();

const parseList = <S extends v.GenericSchema>(
  schema: S,
  input: unknown,
  what: string
): v.InferOutput<S>[] => {
  const items = parse(v.array(v.unknown()), input, what);
  const output: v.InferOutput<S>[] = [];
  for (const item of items) {
    const result = v.safeParse(schema, item);
    if (result.success) output.push(result.output);
  }
  // Zero valid items out of a non-empty list is schema drift, not empty data.
  if (items.length > 0 && output.length === 0)
    throw new ChatContractError(what, "no valid items");
  return output;
};

const toChat = (raw: v.InferOutput<typeof ChatSchema>): Chat => ({
  id: toId(raw.chats_id),
  contextId: raw.contexts_id == null ? "default" : String(raw.contexts_id),
  closed: raw.is_closed ?? false,
  title: raw.title ?? undefined,
  createdAt: raw.created_at ?? undefined,
});

export const parseChats = (payload: unknown): Chat[] =>
  parseList(ChatSchema, payload, "chats").map(toChat);

export const parseChat = (payload: unknown): Chat =>
  toChat(parse(ChatSchema, payload, "chat"));

const A2uiBlockSchema = v.object({
  type: v.string(),
  props: v.optional(v.record(v.string(), v.unknown()), {}),
});

export const toA2ui = (raw: unknown): A2uiBlock[] =>
  parseItems(raw, A2uiBlockSchema);

const toMessage = (raw: v.InferOutput<typeof MessageSchema>): Message => {
  const attachments = toAttachments(raw.attachments ?? raw.files);
  const a2ui = toA2ui(raw.a2ui);
  return {
    id: toId(raw.messages_id),
    chatId: raw.chats_id == null ? "" : String(raw.chats_id),
    role: raw.role,
    text: raw.content ?? "",
    createdAt: toDate(raw.created_at),
    rating: toRating(raw.rating),
    media: toMedia({ images: raw.images, links: raw.links }),
    ...(raw.client_id == null ? {} : { clientId: String(raw.client_id) }),
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(a2ui.length > 0 ? { a2ui } : {}),
  };
};

export const parseMessages = (payload: unknown): Message[] =>
  parseList(MessageSchema, payload, "messages").map(toMessage);

export const parseFaqReply = (
  payload: unknown
): { text: string; media: Media; id?: string; createdAt?: string } => {
  const wrapped =
    isRecord(payload) &&
    ("assistant_message" in payload || "assistant_media" in payload);

  if (wrapped) {
    const parsed = parse(
      v.object({
        assistant_message: v.optional(v.nullable(MessageSchema)),
        assistant_media: v.optional(v.nullable(MediaSchema)),
      }),
      payload,
      "faq answer"
    );
    const message = parsed.assistant_message;
    return {
      text: message?.content ?? "",
      media: parsed.assistant_media
        ? toMedia(parsed.assistant_media)
        : toMedia({ images: message?.images, links: message?.links }),
      id: message ? toId(message.messages_id) : undefined,
      createdAt: message ? toDate(message.created_at) : undefined,
    };
  }

  const message = parse(MessageSchema, payload, "faq answer");
  return {
    text: message.content ?? "",
    media: toMedia({ images: message.images, links: message.links }),
    id: toId(message.messages_id),
    createdAt: toDate(message.created_at),
  };
};

export const parseAttachment = (payload: unknown): Attachment => {
  const raw = parse(
    AttachmentSchema,
    isRecord(payload) ? payload : {},
    "attachment"
  );
  const attachment = normalizeAttachment(raw);
  if (!attachment) throw new ChatContractError("attachment", "missing id");
  return attachment;
};

export const parseFaqTree = (payload: unknown): FaqItem[] => {
  const items: FaqItem[] = [];
  const walk = (input: unknown): void => {
    if (!Array.isArray(input)) return;
    for (const entry of input) {
      if (!isRecord(entry)) continue;
      const questions = Array.isArray(entry.questions) ? entry.questions : [];
      for (const raw of questions) {
        const question = v.safeParse(QuestionSchema, raw);
        if (!question.success) continue;
        items.push({
          id: question.output.qa_pairs_id,
          question: question.output.question,
          answer: question.output.answer,
          media: toMedia({
            images: question.output.images,
            links: question.output.links,
          }),
        });
      }
      walk(entry.children);
    }
  };
  walk(parse(v.array(v.unknown()), payload, "faq tree"));
  return items;
};

export { parse as parseContract };
