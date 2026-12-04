import { createEffect, createEvent, createStore, sample } from "effector";
import type { Effect, EventCallable } from "effector";
import type { ChatId, ChatMeta, Rating, RatingApi } from "../types";
import { failureKind, isAbort, without } from "../util";
import type { ChatCoreModel } from "./core";

export interface RatingConfig {
  api: RatingApi;
  describeError?: (error: unknown) => string;
}

export interface RatingLayer {
  rateRequested: EventCallable<{
    chatId: ChatId;
    messageId: string;
    rating: Rating;
  }>;
  unrateRequested: EventCallable<{ chatId: ChatId; messageId: string }>;
  rateFx: Effect<
    {
      chatId: ChatId;
      messageId: string;
      rating: Rating;
      nonce: number;
      token: number;
      meta: ChatMeta;
    },
    void,
    Error
  >;
  unrateFx: Effect<
    {
      chatId: ChatId;
      messageId: string;
      nonce: number;
      token: number;
      meta: ChatMeta;
    },
    void,
    Error
  >;
}

interface RollbackEntry {
  rating: Rating | null;
  nonce: number;
}

interface RatingParams {
  chatId: ChatId;
  messageId: string;
  nonce: number;
  token: number;
  meta: ChatMeta;
}

// Optimistic rating: a stale response never overwrites a newer click.
export const withRating = <T extends ChatCoreModel<any>>(
  model: T,
  config: RatingConfig
): T & RatingLayer => {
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

  const rate = createEvent<{
    chatId: ChatId;
    messageId: string;
    rating: Rating;
  }>();
  const unrate = createEvent<{ chatId: ChatId; messageId: string }>();
  const rateAccepted = createEvent<{
    chatId: ChatId;
    messageId: string;
    rating: Rating;
    previous: Rating | null;
    nonce: number;
    token: number;
    meta: ChatMeta;
  }>();
  const unrateAccepted = createEvent<{
    chatId: ChatId;
    messageId: string;
    previous: Rating | null;
    nonce: number;
    token: number;
    meta: ChatMeta;
  }>();

  // Latest accepted nonce per message: only its owner may roll back.
  const $latestNonce = createStore<Record<string, number>>({});
  const $rollback = createStore<Record<string, RollbackEntry>>({});
  const $confirmed = createStore<Record<string, Rating | null>>({});
  const confirmedUpdated = createEvent<{
    messageId: string;
    rating: Rating | null;
  }>();

  const rateFx = createEffect(
    ({ chatId, messageId, rating, meta }: RatingParams & { rating: Rating }) =>
      config.api.rate(chatId, messageId, rating, {
        signal: signal(),
        meta,
      })
  );
  const unrateFx = createEffect(({ chatId, messageId, meta }: RatingParams) =>
    config.api.unrate(chatId, messageId, { signal: signal(), meta })
  );

  const previousOf = (
    messageId: string,
    messages: { id: string; rating?: Rating | null }[]
  ): Rating | null =>
    messages.find((message) => message.id === messageId)?.rating ?? null;

  sample({
    clock: rate,
    source: {
      messages: model.$messages,
      nonces: $latestNonce,
      token: model.$session,
      meta: model.$meta,
    },
    filter: ({ messages }, { messageId }) =>
      messages.some((message) => message.id === messageId),
    fn: ({ messages, nonces, token, meta }, request) => ({
      ...request,
      previous: previousOf(request.messageId, messages),
      nonce: (nonces[request.messageId] ?? 0) + 1,
      token,
      meta,
    }),
    target: rateAccepted,
  });
  sample({
    clock: unrate,
    source: {
      messages: model.$messages,
      nonces: $latestNonce,
      token: model.$session,
      meta: model.$meta,
    },
    filter: ({ messages }, { messageId }) =>
      messages.some((message) => message.id === messageId),
    fn: ({ messages, nonces, token, meta }, request) => ({
      ...request,
      previous: previousOf(request.messageId, messages),
      nonce: (nonces[request.messageId] ?? 0) + 1,
      token,
      meta,
    }),
    target: unrateAccepted,
  });

  const resetOnSession = [
    model.chatSelected,
    model.contextChanged,
    model.sessionClosed,
  ];

  $latestNonce
    .on(rateAccepted, (state, { messageId, nonce }) => ({
      ...state,
      [messageId]: nonce,
    }))
    .on(unrateAccepted, (state, { messageId, nonce }) => ({
      ...state,
      [messageId]: nonce,
    }))
    .reset(resetOnSession);

  $rollback
    .on(rateAccepted, (state, { messageId, previous, nonce }) => ({
      ...state,
      [messageId]: { rating: previous, nonce },
    }))
    .on(unrateAccepted, (state, { messageId, previous, nonce }) => ({
      ...state,
      [messageId]: { rating: previous, nonce },
    }))
    .reset(resetOnSession);

  // Capture the server value once, before the first optimistic write.
  $confirmed
    .on(rateAccepted, (state, { messageId, previous }) =>
      messageId in state ? state : { ...state, [messageId]: previous }
    )
    .on(unrateAccepted, (state, { messageId, previous }) =>
      messageId in state ? state : { ...state, [messageId]: previous }
    )
    .on(confirmedUpdated, (state, { messageId, rating }) => ({
      ...state,
      [messageId]: rating,
    }))
    .reset(resetOnSession);

  sample({
    clock: rateAccepted,
    fn: ({ messageId, rating }) => ({ messageId, patch: { rating } }),
    target: model.messagePatched,
  });
  sample({
    clock: rateAccepted,
    fn: ({ chatId, messageId, rating, nonce, token, meta }) => ({
      chatId,
      messageId,
      rating,
      nonce,
      token,
      meta,
    }),
    target: rateFx,
  });

  sample({
    clock: unrateAccepted,
    fn: ({ messageId }) => ({ messageId, patch: { rating: null } }),
    target: model.messagePatched,
  });
  sample({
    clock: unrateAccepted,
    fn: ({ chatId, messageId, nonce, token, meta }) => ({
      chatId,
      messageId,
      nonce,
      token,
      meta,
    }),
    target: unrateFx,
  });

  const ratingSettled = createEvent<{
    messageId: string;
    previous: Rating | null;
    failed: boolean;
    isLatest: boolean;
  }>();

  const settle = (
    rollback: Record<string, RollbackEntry>,
    latest: Record<string, number>,
    confirmed: Record<string, Rating | null>,
    params: { messageId: string; nonce: number },
    failed: boolean
  ) => ({
    messageId: params.messageId,
    previous:
      params.messageId in confirmed
        ? confirmed[params.messageId] ?? null
        : rollback[params.messageId]?.rating ?? null,
    failed,
    isLatest: latest[params.messageId] === params.nonce,
  });

  const settleSources = {
    rollback: $rollback,
    latest: $latestNonce,
    confirmed: $confirmed,
    session: model.$session,
  };
  const sameSession = (
    state: { session: number },
    { params }: { params: { token: number } }
  ): boolean => state.session === params.token;

  sample({
    clock: rateFx.done,
    source: settleSources,
    filter: sameSession,
    fn: ({ rollback, latest, confirmed }, { params }) =>
      settle(rollback, latest, confirmed, params, false),
    target: ratingSettled,
  });
  sample({
    clock: rateFx.fail,
    source: settleSources,
    filter: sameSession,
    fn: ({ rollback, latest, confirmed }, { params }) =>
      settle(rollback, latest, confirmed, params, true),
    target: ratingSettled,
  });
  sample({
    clock: unrateFx.done,
    source: settleSources,
    filter: sameSession,
    fn: ({ rollback, latest, confirmed }, { params }) =>
      settle(rollback, latest, confirmed, params, false),
    target: ratingSettled,
  });
  sample({
    clock: unrateFx.fail,
    source: settleSources,
    filter: sameSession,
    fn: ({ rollback, latest, confirmed }, { params }) =>
      settle(rollback, latest, confirmed, params, true),
    target: ratingSettled,
  });

  sample({
    clock: rateFx.done,
    source: { latest: $latestNonce, session: model.$session },
    filter: ({ latest, session }, { params }) =>
      session === params.token && latest[params.messageId] === params.nonce,
    fn: (_, { params }) => ({
      messageId: params.messageId,
      rating: params.rating,
    }),
    target: confirmedUpdated,
  });
  sample({
    clock: unrateFx.done,
    source: { latest: $latestNonce, session: model.$session },
    filter: ({ latest, session }, { params }) =>
      session === params.token && latest[params.messageId] === params.nonce,
    fn: (_, { params }) => ({ messageId: params.messageId, rating: null }),
    target: confirmedUpdated,
  });

  sample({
    clock: ratingSettled,
    filter: ({ failed, isLatest }) => failed && isLatest,
    fn: ({ messageId, previous }) => ({
      messageId,
      patch: { rating: previous },
    }),
    target: model.messagePatched,
  });

  $rollback.on(ratingSettled, (state, { messageId, isLatest }) =>
    isLatest ? without(state, messageId) : state
  );

  sample({
    clock: [rateFx.fail, unrateFx.fail],
    source: model.$session,
    filter: (token, { params, error }) =>
      token === params.token && !isAbort(error),
    fn: (_, { params, error }) => ({
      chatId: params.chatId,
      kind: failureKind(error),
      message: describeError(error),
    }),
    target: model.errorReported,
  });

  return {
    ...model,
    rateRequested: rate,
    unrateRequested: unrate,
    rateFx,
    unrateFx,
  };
};
