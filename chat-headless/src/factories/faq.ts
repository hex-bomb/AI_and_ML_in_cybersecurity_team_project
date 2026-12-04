import {
  combine,
  createEffect,
  createEvent,
  createStore,
  sample,
} from "effector";
import type { Effect, EventCallable, Store } from "effector";
import type {
  AssistantReply,
  ChatId,
  ChatMeta,
  FaqApi,
  FaqItem,
  Outgoing,
  ReplyFailure,
} from "../types";
import {
  assertTailOpen,
  failureKind,
  hasReplyContent,
  isAbort,
  sealTail,
  without,
} from "../util";
import type { ChatCoreModel } from "./core";

export interface FaqConfig {
  api: FaqApi;
  maxSuggestions?: number;
  describeError?: (error: unknown) => string;
}

export interface FaqLayer {
  $faqItems: Store<FaqItem[]>;
  $faqLoading: Store<Record<string, boolean>>;
  $faqError: Store<string | null>;
  $suggestions: Store<FaqItem[]>;
  suggestionQueryChanged: EventCallable<string>;
  faqRefreshRequested: EventCallable<void>;
  answerFaqFx: Effect<
    {
      chatId: ChatId;
      faqId: number;
      text: string;
      token: number;
      meta: ChatMeta;
    },
    AssistantReply,
    Error
  >;
  loadFaqTreeFx: Effect<
    { contextId: string; revision: number; token: number; meta: ChatMeta },
    FaqItem[],
    Error
  >;
}

const STOP_WORDS = new Set([
  "без",
  "был",
  "была",
  "были",
  "быть",
  "вам",
  "вас",
  "все",
  "где",
  "для",
  "его",
  "если",
  "ест",
  "еще",
  "же",
  "или",
  "как",
  "когда",
  "кто",
  "ли",
  "мне",
  "мой",
  "мои",
  "моя",
  "можно",
  "на",
  "над",
  "не",
  "него",
  "нее",
  "нет",
  "ни",
  "но",
  "нужно",
  "о",
  "об",
  "от",
  "по",
  "при",
  "с",
  "со",
  "так",
  "там",
  "то",
  "уже",
  "чем",
  "что",
  "чтобы",
  "это",
  "этот",
  "я",
]);

const MIN_TOKEN_LENGTH = 3;
const MIN_STEM_LENGTH = 4;

const normalize = (value: string): string =>
  value
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

const tokenize = (value: string): string[] => {
  const tokens = new Set<string>();
  for (const token of normalize(value).split(" ")) {
    if (token.length >= MIN_TOKEN_LENGTH && !STOP_WORDS.has(token))
      tokens.add(token);
  }
  return [...tokens];
};

const stem = (token: string): string =>
  token.slice(0, Math.max(MIN_STEM_LENGTH, Math.ceil(token.length * 0.7)));

const matchStrength = (token: string, question: string): number => {
  if (question.includes(token)) return 2;
  const base = stem(token);
  return base.length >= MIN_STEM_LENGTH && question.includes(base) ? 1 : 0;
};

export const findFaqQuestion = (
  items: FaqItem[],
  text: string
): FaqItem | null => {
  const needle = normalize(text);
  return items.find((item) => normalize(item.question) === needle) ?? null;
};

// Local fuzzy match: no request per keystroke.
export const suggestFaq = (
  query: string,
  items: FaqItem[],
  limit = 3
): FaqItem[] => {
  const tokens = tokenize(query);
  if (tokens.length === 0 || limit <= 0) return [];

  const scored: { item: FaqItem; matched: number; score: number }[] = [];
  for (const item of items) {
    const question = normalize(item.question);
    let matched = 0;
    let score = 0;
    for (const token of tokens) {
      const strength = matchStrength(token, question);
      if (strength > 0) {
        matched += 1;
        score += strength;
      }
    }
    if (matched > 0) scored.push({ item, matched, score });
  }

  return scored
    .sort(
      (a, b) =>
        b.score - a.score ||
        b.matched - a.matched ||
        a.item.question.length - b.item.question.length ||
        a.item.id - b.item.id
    )
    .slice(0, limit)
    .map(({ item }) => item);
};

// FAQ takes over the tail: an exact question skips the LLM.
export const withFaq = <T extends ChatCoreModel<any>>(
  model: T,
  config: FaqConfig
): T & FaqLayer => {
  // A second sender on this tail would answer the same message twice.
  assertTailOpen(model);
  sealTail(model);

  const maxSuggestions = config.maxSuggestions ?? 3;
  const describeError =
    config.describeError ??
    ((error: unknown) =>
      error instanceof Error ? error.message : "Request failed");

  let controller = new AbortController();
  const signal = (): AbortSignal => controller.signal;
  const abortFx = createEffect(() => {
    const error = new Error("aborted");
    error.name = "AbortError";
    controller.abort(error);
    controller = new AbortController();
  });
  sample({
    clock: [model.sessionClosed, model.contextChanged],
    target: abortFx,
  });

  const $faqByContext = createStore<Record<string, FaqItem[]>>({});
  const $faqLoading = createStore<Record<string, boolean>>({});
  const $faqRevision = createStore<Record<string, number>>({});
  const $faqError = createStore<string | null>(null);
  const $suggestionQuery = createStore("");

  const faqLoadRequested = createEvent<string>();
  const faqLoadStarted = createEvent<{
    contextId: string;
    revision: number;
  }>();
  const faqLoadSettled = createEvent<{
    contextId: string;
    revision: number;
  }>();
  const faqLoaded = createEvent<{ contextId: string; items: FaqItem[] }>();
  const faqCacheInvalidated = createEvent<string>();
  const faqRefreshRequested = createEvent<void>();
  const suggestionQueryChanged = createEvent<string>();
  const answerFaqRequested = createEvent<{
    chatId: ChatId;
    faqId: number;
    text: string;
    token: number;
    meta: ChatMeta;
  }>();
  const faqAccepted = createEvent<Outgoing>();
  const faqAnswered = createEvent<AssistantReply>();
  const faqMatchResolved = createEvent<{
    outgoing: Outgoing;
    item: FaqItem | null;
  }>();

  const loadFaqTreeFx = createEffect(
    ({
      contextId,
      meta,
    }: {
      contextId: string;
      revision: number;
      token: number;
      meta: ChatMeta;
    }) => config.api.getFaqTree(contextId, { signal: signal(), meta })
  );
  const answerFaqFx = createEffect(
    ({
      chatId,
      faqId,
      meta,
    }: {
      chatId: ChatId;
      faqId: number;
      text: string;
      token: number;
      meta: ChatMeta;
    }) => config.api.answerFaq(chatId, faqId, { signal: signal(), meta })
  );

  sample({
    clock: faqLoadRequested,
    source: $faqRevision,
    fn: (revisions, contextId) => ({
      contextId,
      revision: (revisions[contextId] ?? 0) + 1,
    }),
    target: faqLoadStarted,
  });
  $faqRevision.on(faqLoadStarted, (revisions, { contextId, revision }) => ({
    ...revisions,
    [contextId]: revision,
  }));
  $faqLoading.on(faqLoadStarted, (loading, { contextId }) => ({
    ...loading,
    [contextId]: true,
  }));
  sample({
    clock: faqLoadStarted,
    source: { token: model.$session, meta: model.$meta },
    fn: ({ token, meta }, params) => ({ ...params, token, meta }),
    target: loadFaqTreeFx,
  });

  $faqByContext.on(faqCacheInvalidated, without);
  $faqByContext.on(faqLoaded, (cache, { contextId, items }) => ({
    ...cache,
    [contextId]: items,
  }));
  // Permissions can change between sessions.
  $faqByContext.reset(model.sessionClosed);

  const isLatest = (
    revisions: Record<string, number>,
    params: { contextId: string; revision: number }
  ): boolean => revisions[params.contextId] === params.revision;

  sample({
    clock: loadFaqTreeFx.done,
    source: { revisions: $faqRevision, token: model.$session },
    filter: ({ revisions, token }, { params }) =>
      isLatest(revisions, params) && token === params.token,
    fn: (_, { params, result }) => ({
      contextId: params.contextId,
      items: result,
    }),
    target: faqLoaded,
  });
  sample({
    clock: [loadFaqTreeFx.done, loadFaqTreeFx.fail],
    source: $faqRevision,
    filter: (revisions, { params }) => isLatest(revisions, params),
    fn: (_, { params }) => params,
    target: faqLoadSettled,
  });
  $faqLoading.on(faqLoadSettled, (loading, { contextId }) =>
    without(loading, contextId)
  );

  sample({
    clock: loadFaqTreeFx.fail,
    source: { revisions: $faqRevision, token: model.$session },
    filter: ({ revisions, token }, { params, error }) =>
      isLatest(revisions, params) && token === params.token && !isAbort(error),
    fn: (_, { error }) => ({
      chatId: null,
      kind: failureKind(error),
      message: describeError(error),
    }),
    target: model.errorReported,
  });
  sample({
    clock: loadFaqTreeFx.fail,
    source: { revisions: $faqRevision, token: model.$session },
    filter: ({ revisions, token }, { params, error }) =>
      isLatest(revisions, params) && token === params.token && !isAbort(error),
    fn: (_, { error }) => describeError(error),
    target: $faqError,
  });

  $faqError.reset(faqLoadStarted, model.sessionClosed, model.contextChanged);
  $suggestionQuery
    .on(suggestionQueryChanged, (_, query) => query)
    .reset(model.sessionClosed, model.contextChanged);

  sample({
    clock: model.sessionOpened,
    source: {
      contextId: model.$contextId,
      cache: $faqByContext,
      loading: $faqLoading,
    },
    filter: ({ contextId, cache, loading }) =>
      !cache[contextId] && !loading[contextId],
    fn: ({ contextId }) => contextId,
    target: faqLoadRequested,
  });
  sample({
    clock: model.contextChanged,
    source: { cache: $faqByContext, loading: $faqLoading },
    filter: ({ cache, loading }, contextId) =>
      !cache[contextId] && !loading[contextId],
    fn: (_, contextId) => contextId,
    target: faqLoadRequested,
  });

  sample({
    clock: faqRefreshRequested,
    source: model.$contextId,
    fn: (contextId) => contextId,
    target: [faqCacheInvalidated, faqLoadRequested],
  });

  const $faqItems = combine(
    $faqByContext,
    model.$contextId,
    (cache, contextId) => cache[contextId] ?? []
  );
  const $suggestions = combine($suggestionQuery, $faqItems, (query, items) =>
    suggestFaq(query, items, maxSuggestions)
  );

  // One lookup per send; both branches share the result.
  sample({
    clock: model.sendStage,
    source: $faqItems,
    fn: (items, outgoing) => ({
      outgoing,
      item:
        outgoing.attachments && outgoing.attachments.length > 0
          ? null
          : findFaqQuestion(items, outgoing.text),
    }),
    target: faqMatchResolved,
  });
  sample({
    clock: faqMatchResolved,
    source: { token: model.$session, meta: model.$meta },
    filter: (_, { item }) => item !== null,
    fn: ({ token, meta }, { outgoing, item }) => ({
      chatId: outgoing.chatId,
      faqId: (item as FaqItem).id,
      text: outgoing.text,
      token,
      meta: { ...meta, ...outgoing.meta },
    }),
    target: answerFaqRequested,
  });
  sample({
    clock: faqMatchResolved,
    filter: ({ item }) => item === null,
    fn: ({ outgoing }) => outgoing,
    target: faqAccepted,
  });

  sample({ clock: answerFaqRequested, target: answerFaqFx });

  sample({
    clock: answerFaqFx.done,
    source: model.$session,
    filter: (token, { params }) => token === params.token,
    fn: (_, { result }) => result,
    target: faqAnswered,
  });
  sample({
    clock: faqAnswered,
    filter: hasReplyContent,
    target: model.assistantReplied,
  });
  sample({
    clock: faqAnswered,
    filter: (reply) => !hasReplyContent(reply),
    fn: (reply) => ({ chatId: reply.chatId }),
    target: model.replyCancelled,
  });
  sample({
    clock: answerFaqFx.fail,
    source: model.$session,
    filter: (token, { params, error }) =>
      token === params.token && !isAbort(error),
    fn: (_, { params, error }): ReplyFailure => ({
      chatId: params.chatId,
      text: params.text,
      reason: describeError(error),
      kind: failureKind(error),
    }),
    target: model.replyFailed,
  });
  sample({
    clock: answerFaqFx.fail,
    source: model.$session,
    filter: (token, { params, error }) =>
      token !== params.token || isAbort(error),
    fn: (_, { params }) => ({ chatId: params.chatId }),
    target: model.replyCancelled,
  });

  return {
    ...model,
    sendStage: faqAccepted,
    $faqItems,
    $faqLoading,
    $faqError,
    $suggestions,
    suggestionQueryChanged,
    faqRefreshRequested,
    answerFaqFx,
    loadFaqTreeFx,
  };
};
