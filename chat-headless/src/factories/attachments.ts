import { createEffect, createEvent, createStore, sample } from "effector";
import type { EventCallable, Store } from "effector";
import type { Attachment, AttachmentApi, ChatId, ChatMeta } from "../types";
import type { ChatCoreModel } from "./core";

export interface AttachmentDraft extends Attachment {
  status: "uploading" | "ready" | "error";
  error?: string;
  file?: File;
}

export interface AttachmentConfig {
  api: AttachmentApi;
  maxFiles?: number;
  maxBytes?: number;
  accept?: string[];
  describeError?: (error: unknown) => string;
}

export interface AttachmentLayer {
  $attachments: Store<AttachmentDraft[]>;
  $readyAttachments: Store<Attachment[]>;
  $isUploading: Store<boolean>;
  $attachmentError: Store<string | null>;
  attachmentAdded: EventCallable<File[]>;
  attachmentRemoved: EventCallable<string>;
  attachmentsCleared: EventCallable<void>;
  uploadRetried: EventCallable<string>;
}

interface AcceptedFiles {
  drafts: AttachmentDraft[];
  error: string | null;
  chatId: ChatId | null;
  meta: ChatMeta;
}

interface UploadResult {
  draftId: string;
  attachment?: Attachment;
  error?: string;
}

interface SubmitPayload {
  text: string;
  attachments?: Attachment[];
  meta?: ChatMeta;
}

// Caller-supplied attachments win; no duplicate ids.
const mergeAttachments = (
  passed: Attachment[] | undefined,
  ready: Attachment[]
): Attachment[] => {
  if (!passed || passed.length === 0) return ready;
  const seen = new Set(passed.map((attachment) => attachment.id));
  return [...passed, ...ready.filter((attachment) => !seen.has(attachment.id))];
};

const toAttachment = ({
  id,
  name,
  size,
  type,
  url,
}: AttachmentDraft): Attachment => ({
  id,
  name,
  size,
  type,
  ...(url !== undefined ? { url } : {}),
});

// Drafts belong to the chat they were added in; a switch aborts uploads.
export const withAttachments = <T extends ChatCoreModel<any>>(
  model: T,
  config: AttachmentConfig
): T & AttachmentLayer => {
  const maxFiles = config.maxFiles ?? 5;
  const maxBytes = config.maxBytes ?? 25 * 1024 * 1024;
  const accept = config.accept;
  const describeError =
    config.describeError ??
    ((error: unknown) =>
      error instanceof Error ? error.message : "Upload failed");

  let counter = 0;
  const nextDraftId = (): string => {
    const randomUUID = globalThis.crypto?.randomUUID;
    return typeof randomUUID === "function"
      ? randomUUID.call(globalThis.crypto)
      : `attachment-${++counter}`;
  };

  const $attachments = createStore<AttachmentDraft[]>([]);
  const $attachmentError = createStore<string | null>(null);
  // A submit during an upload is queued, not dropped.
  const $queuedText = createStore<SubmitPayload | null>(null);
  const uploadControllers = new Map<string, AbortController>();

  const attachmentAdded = createEvent<File[]>();
  const attachmentRemoved = createEvent<string>();
  const attachmentsCleared = createEvent<void>();
  const uploadRetried = createEvent<string>();
  const submit = createEvent<{
    text: string;
    attachments?: Attachment[];
    meta?: ChatMeta;
  }>();
  const filesAccepted = createEvent<AcceptedFiles>();
  const flushQueued = createEvent<void>();

  const uploadFilesFx = createEffect(
    async ({ drafts, chatId, meta }: AcceptedFiles): Promise<UploadResult[]> =>
      Promise.all(
        drafts.map(async (draft) => {
          if (!draft.file) return { draftId: draft.id, error: "Missing file" };
          const controller = new AbortController();
          uploadControllers.set(draft.id, controller);
          try {
            const attachment = await config.api.upload(draft.file, {
              ...(chatId ? { chatId } : {}),
              signal: controller.signal,
              meta,
            });
            return { draftId: draft.id, attachment };
          } catch (error) {
            if (controller.signal.aborted) return { draftId: draft.id };
            return { draftId: draft.id, error: describeError(error) };
          } finally {
            uploadControllers.delete(draft.id);
          }
        })
      )
  );

  const abortUploadsFx = createEffect(() => {
    for (const controller of uploadControllers.values()) controller.abort();
    uploadControllers.clear();
  });
  sample({
    clock: [
      model.sessionClosed,
      model.contextChanged,
      model.chatSelected,
      attachmentsCleared,
    ],
    fn: () => undefined,
    target: abortUploadsFx,
  });

  const validate = (
    files: File[],
    existingCount: number
  ): { drafts: AttachmentDraft[]; error: string | null } => {
    const drafts: AttachmentDraft[] = [];
    let error: string | null = null;
    let total = existingCount;

    for (const file of files) {
      if (total >= maxFiles) {
        error = "Too many attachments";
        continue;
      }
      if (file.size > maxBytes) {
        error = "File is too large";
        continue;
      }
      if (
        accept &&
        accept.length > 0 &&
        !accept.some((prefix) => file.type.startsWith(prefix))
      ) {
        error = "File type is not allowed";
        continue;
      }
      total += 1;
      drafts.push({
        id: nextDraftId(),
        name: file.name,
        size: file.size,
        type: file.type,
        status: "uploading",
        file,
      });
    }

    return { drafts, error };
  };

  sample({
    clock: attachmentAdded,
    source: {
      drafts: $attachments,
      chatId: model.$currentChatId,
      meta: model.$meta,
    },
    fn: ({ drafts, chatId, meta }, files): AcceptedFiles => ({
      ...validate(files, drafts.length),
      chatId,
      meta,
    }),
    target: filesAccepted,
  });

  $attachments.on(filesAccepted, (drafts, { drafts: accepted }) => [
    ...drafts,
    ...accepted,
  ]);
  $attachmentError.on(filesAccepted, (_, { error }) => error);

  sample({
    clock: filesAccepted,
    filter: ({ drafts }) => drafts.length > 0,
    target: uploadFilesFx,
  });

  $attachments
    .on(uploadFilesFx.doneData, (drafts, results) =>
      drafts.map((draft) => {
        const result = results.find((item) => item.draftId === draft.id);
        if (!result) return draft;
        return result.attachment
          ? {
              ...draft,
              ...result.attachment,
              status: "ready" as const,
              error: undefined,
              file: undefined,
            }
          : {
              ...draft,
              status: "error" as const,
              error: result.error ?? "Upload failed",
            };
      })
    )
    .on(attachmentRemoved, (drafts, id) =>
      drafts.filter((draft) => draft.id !== id)
    )
    .on(model.sendStage, (drafts) =>
      drafts.filter((draft) => draft.status === "error")
    )
    .reset(
      attachmentsCleared,
      model.sessionClosed,
      model.contextChanged,
      model.chatSelected
    );

  $attachmentError
    .on(
      uploadFilesFx.doneData,
      (_, results) => results.find((result) => result.error)?.error ?? null
    )
    .reset(
      attachmentsCleared,
      model.sessionClosed,
      model.contextChanged,
      model.chatSelected
    );

  sample({
    clock: uploadRetried,
    source: {
      drafts: $attachments,
      chatId: model.$currentChatId,
      meta: model.$meta,
    },
    filter: ({ drafts }, id) =>
      drafts.some((draft) => draft.id === id && draft.file),
    fn: ({ drafts, chatId, meta }, id): AcceptedFiles => ({
      drafts: drafts.filter((draft) => draft.id === id),
      error: null,
      chatId,
      meta,
    }),
    target: uploadFilesFx,
  });
  $attachments.on(uploadRetried, (drafts, id) =>
    drafts.map((draft) =>
      draft.id === id && draft.file
        ? { ...draft, status: "uploading", error: undefined }
        : draft
    )
  );

  const submitPayload = (
    text: string,
    meta: ChatMeta | undefined,
    passed: Attachment[] | undefined,
    ready: Attachment[]
  ): SubmitPayload => {
    const attachments = mergeAttachments(passed, ready);
    return {
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(meta ? { meta } : {}),
    };
  };

  sample({
    clock: submit,
    source: $attachments,
    filter: (drafts) => drafts.some((draft) => draft.status === "uploading"),
    fn: (_, { text, meta, attachments }): SubmitPayload => ({
      text,
      ...(attachments && attachments.length > 0 ? { attachments } : {}),
      ...(meta ? { meta } : {}),
    }),
    target: $queuedText,
  });
  sample({
    clock: submit,
    source: $attachments,
    filter: (drafts) => !drafts.some((draft) => draft.status === "uploading"),
    fn: (drafts, { text, meta, attachments }) =>
      submitPayload(
        text,
        meta,
        attachments,
        drafts.filter((draft) => draft.status === "ready").map(toAttachment)
      ),
    target: model.messageSubmitted,
  });

  // Drain the queue once the last upload settles.
  sample({
    clock: uploadFilesFx.done,
    source: { drafts: $attachments, queued: $queuedText },
    filter: ({ drafts, queued }) =>
      queued !== null &&
      drafts.every((draft) => draft.status !== "uploading") &&
      (drafts.some((draft) => draft.status === "ready") ||
        queued.text.trim().length > 0),
    fn: () => undefined,
    target: flushQueued,
  });
  sample({
    clock: flushQueued,
    source: { queued: $queuedText, drafts: $attachments },
    filter: ({ queued }) => queued !== null,
    fn: ({ queued, drafts }) =>
      submitPayload(
        queued?.text ?? "",
        queued?.meta,
        queued?.attachments,
        drafts.filter((draft) => draft.status === "ready").map(toAttachment)
      ),
    target: model.messageSubmitted,
  });
  $queuedText.reset(
    attachmentsCleared,
    model.sessionClosed,
    model.contextChanged,
    model.chatSelected,
    model.messageSubmitted
  );

  const $readyAttachments = $attachments.map((drafts) =>
    drafts.filter((draft) => draft.status === "ready").map(toAttachment)
  );
  const $isUploading = $attachments.map((drafts) =>
    drafts.some((draft) => draft.status === "uploading")
  );

  return {
    ...model,
    $attachments,
    $readyAttachments,
    $isUploading,
    $attachmentError,
    attachmentAdded,
    attachmentRemoved,
    attachmentsCleared,
    uploadRetried,
    messageSubmitted: submit,
  };
};
