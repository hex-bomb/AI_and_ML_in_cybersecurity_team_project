import type {
  AssistantReply,
  ChatFailure,
  ChatId,
  FailureKind,
  Media,
  Message,
} from "./types";

export const without = <T>(
  record: Record<string, T>,
  key: string
): Record<string, T> => {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
};

export const trimText = (text: string): string => text.trim();

const countMedia = (media?: Media | null): number =>
  media ? media.images.length + media.files.length + media.links.length : 0;

export const hasReplyContent = (reply: AssistantReply): boolean =>
  reply.text.trim().length > 0 ||
  countMedia(reply.media) > 0 ||
  (reply.a2ui?.length ?? 0) > 0;

// A timeout is a broken link the user can retry; an abort is a cancellation.
export const failureKind = (error: unknown): FailureKind => {
  const name = (error as { name?: unknown } | null | undefined)?.name;
  const kind = (error as { kind?: unknown } | null | undefined)?.kind;
  const status = (error as { status?: unknown } | null | undefined)?.status;
  if (name === "AbortError" || kind === "abort") return "abort";
  if (name === "TimeoutError" || kind === "timeout") return "network";
  if (name === "ChatContractError" || kind === "parse") return "contract";
  if (name === "HttpError" || kind === "http") {
    return typeof status === "number" &&
      status >= 400 &&
      status < 500 &&
      status !== 429
      ? "domain"
      : "network";
  }
  if (kind === "network") return "network";
  return "unknown";
};

export const isAbort = (error: unknown): boolean =>
  failureKind(error) === "abort";

export const toFailure = (
  error: unknown,
  chatId: ChatId | null,
  describe: (error: unknown) => string
): ChatFailure => ({
  chatId,
  kind: failureKind(error),
  message: describe(error),
});

// Keyed by the event: a layer spread returns a new object, not a new tail.
const sealed = new WeakSet<object>();

export interface TailModel {
  sendStage: object;
}

export const assertTailOpen = (model: TailModel): void => {
  if (sealed.has(model.sendStage))
    throw new Error(
      "sendStage is already owned by a later layer; apply this factory before the sender"
    );
};

export const sealTail = (model: TailModel): void => {
  sealed.add(model.sendStage);
};

export const mergeHistory = (
  current: Message[],
  incoming: Message[],
  changed: boolean
): Message[] => {
  const pending = changed
    ? current
    : current.filter((message) => message.status !== undefined);
  if (pending.length === 0) return incoming;
  const ids = new Set(incoming.map((message) => message.id));
  const clientIds = new Set(
    incoming.flatMap((message) =>
      message.clientId === undefined ? [] : [message.clientId]
    )
  );
  const missing = pending.filter(
    (message) =>
      !ids.has(message.id) &&
      !(message.clientId !== undefined && clientIds.has(message.clientId))
  );
  return missing.length === 0 ? incoming : [...incoming, ...missing];
};
