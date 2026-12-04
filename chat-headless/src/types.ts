export type ChatId = string;

export type MessageRole = "user" | "assistant";

export type Rating = 1 | -1;

export interface Link {
  url: string;
  title: string;
  kind: "external" | "internal" | "download" | "video";
}

export interface Image {
  url: string;
  alt: string;
}

export interface Media {
  images: Image[];
  files: Link[];
  links: Link[];
}

export interface A2uiBlock {
  type: string;
  // Untrusted: a renderer must sanitize every value it reads.
  props: Record<string, unknown>;
}

export const NO_MEDIA: Media = Object.freeze({
  images: Object.freeze([]) as unknown as Image[],
  files: Object.freeze([]) as unknown as Link[],
  links: Object.freeze([]) as unknown as Link[],
});

export interface Attachment {
  id: string;
  name: string;
  size: number;
  type: string;
  url?: string;
}

export interface Message {
  id: string;
  chatId: ChatId;
  role: MessageRole;
  text: string;
  createdAt: string;
  // sending: awaiting a reply. error: delivery failed.
  status?: "sending" | "error" | "streaming";
  rating?: Rating | null;
  media: Media;
  attachments?: Attachment[];
  // Matches a server copy with the optimistic message it replaces.
  clientId?: string;
  a2ui?: A2uiBlock[];
}

export interface Chat {
  id: ChatId;
  contextId: string;
  closed: boolean;
  title?: string;
  createdAt?: string;
}

export interface FaqItem {
  id: number;
  question: string;
  answer: string;
  media: Media;
}

export type ChatMeta = Record<
  string,
  string | number | boolean | null | undefined
>;

export interface RequestOptions {
  signal?: AbortSignal;
  meta?: ChatMeta;
}

export interface Outgoing<M extends ChatMeta = ChatMeta> {
  chatId: ChatId;
  text: string;
  attachments?: Attachment[];
  clientId: string;
  meta: M;
}

export interface AssistantReply {
  chatId: ChatId;
  text: string;
  media?: Media;
  id?: string;
  createdAt?: string;
  rating?: Rating | null;
  a2ui?: A2uiBlock[];
}

export type FailureKind =
  | "abort"
  | "network"
  | "contract"
  | "domain"
  | "unknown";

export interface ChatFailure {
  chatId: ChatId | null;
  kind: FailureKind;
  message: string;
}

export interface ReplyFailure {
  chatId: ChatId;
  text: string;
  reason: string;
  kind?: FailureKind;
  attachments?: Attachment[];
}

export interface ChatApi {
  listChats(
    input: { contextId: string },
    options?: RequestOptions
  ): Promise<Chat[]>;
  getMessages(chatId: ChatId, options?: RequestOptions): Promise<Message[]>;
  createChat(
    input: { contextId: string },
    options?: RequestOptions
  ): Promise<Chat>;
  closeChat(chatId: ChatId, options?: RequestOptions): Promise<void>;
}

export interface StreamHandlers {
  onChunk(text: string): void;
  onDone(reply: AssistantReply): void;
  onError(error: Error): void;
}

export interface StreamingApi {
  startStream(outgoing: Outgoing, handlers: StreamHandlers): Promise<void>;
  abort(chatId: ChatId): void;
  abortAll(): void;
  dispose?(): void;
}

export interface FaqApi {
  getFaqTree(contextId: string, options?: RequestOptions): Promise<FaqItem[]>;
  answerFaq(
    chatId: ChatId,
    faqId: number,
    options?: RequestOptions
  ): Promise<AssistantReply>;
}

export interface RatingApi {
  rate(
    chatId: ChatId,
    messageId: string,
    rating: Rating,
    options?: RequestOptions
  ): Promise<void>;
  unrate(
    chatId: ChatId,
    messageId: string,
    options?: RequestOptions
  ): Promise<void>;
}

export interface AttachmentApi {
  upload(
    file: File,
    options?: RequestOptions & { chatId?: ChatId }
  ): Promise<Attachment>;
}

export type ChatBotApi = ChatApi &
  StreamingApi &
  Partial<FaqApi & RatingApi & AttachmentApi>;
