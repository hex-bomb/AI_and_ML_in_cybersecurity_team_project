import { allSettled, fork } from "effector";
import { describe, expect, it } from "vitest";
import { createChatCore } from "../src/factories/core";
import { findFaqQuestion, suggestFaq, withFaq } from "../src/factories/faq";
import { withRating } from "../src/factories/rating";
import { withStreaming } from "../src/factories/streaming";
import { NO_MEDIA } from "../src/types";
import type {
  ChatBotApi,
  FaqApi,
  FaqItem,
  Message,
  RatingApi,
} from "../src/types";
import { chat, createFakeApi, flushScheduled, tick } from "./fake-api";

const describeError = (error: unknown): string =>
  error instanceof Error ? error.message : "Request failed";

const item = (id: number, question: string): FaqItem => ({
  id,
  question,
  answer: "answer",
  media: NO_MEDIA,
});

interface SetupOptions {
  faq?: FaqItem[];
  api?: Partial<ChatBotApi>;
}

const setup = (options: SetupOptions = {}) => {
  const fake = createFakeApi({
    chats: [chat("a")],
    faq: options.faq ?? [item(7, "Как войти в систему?")],
  });
  const scheduled: (() => void)[] = [];
  const api: ChatBotApi =
    options.api === undefined ? fake.api : { ...fake.api, ...options.api };
  // Composed directly (not via `src/index`) so this test does not depend on the
  // recommended stack staying unchanged.
  const bot = withStreaming(
    withRating(
      withFaq(createChatCore({ api, describeError }), {
        api: api as FaqApi,
        describeError,
      }),
      { api: api as RatingApi, describeError }
    ),
    { api, schedule: (run) => scheduled.push(run), describeError }
  );
  const scope = fork({
    values: [
      [bot.$chats, [chat("a")]],
      [bot.$currentChatId, "a"],
    ],
  });
  return { ...fake, api, bot, scope, scheduled };
};

const seededAssistant = (): Message => ({
  id: "m1",
  chatId: "a",
  role: "assistant" as const,
  text: "hi",
  createdAt: "2024-01-01T00:00:00.000Z",
  rating: null,
  media: NO_MEDIA,
});

const faqTreeCalls = (calls: string[]): number =>
  calls.filter((call) => call.startsWith("faqTree")).length;

describe("faq layer", () => {
  it("refuses to be applied after streaming", () => {
    const fake = createFakeApi();
    const streamed = withStreaming(createChatCore({ api: fake.api }), {
      api: fake.api,
    });
    expect(() => withFaq(streamed, { api: fake.api as FaqApi })).toThrow(
      /before the sender/
    );
  });

  it("loads the tree on session open and answers an exact question without streaming", async () => {
    const { bot, scope, answered, streams } = setup();

    await allSettled(bot.sessionOpened, { scope });
    expect(scope.getState(bot.$faqItems)).toHaveLength(1);

    await allSettled(bot.messageSubmitted, {
      scope,
      params: { text: "как войти в систему" },
    });

    expect(answered).toEqual([{ chatId: "a", faqId: 7 }]);
    expect(streams).toHaveLength(0);
    expect(scope.getState(bot.$messages).at(-1)).toMatchObject({
      role: "assistant",
      text: "faq answer",
    });
    expect(scope.getState(bot.$isBusy)).toBe(false);
  });

  it("delivers a media-only FAQ answer as an assistant message", async () => {
    const media = {
      images: [{ url: "https://example.test/answer.png", alt: "answer" }],
      files: [],
      links: [],
    };
    const { bot, scope, streams } = setup({
      api: {
        answerFaq: async (chatId) => ({ chatId, text: "", media }),
      },
    });
    await allSettled(bot.sessionOpened, { scope });

    await allSettled(bot.messageSubmitted, {
      scope,
      params: { text: "как войти в систему" },
    });

    const last = scope.getState(bot.$messages).at(-1);
    expect(last).toMatchObject({ role: "assistant", text: "" });
    expect(last?.media.images).toEqual(media.images);
    expect(streams).toHaveLength(0);
  });

  it("reloads the tree on faqRefreshRequested", async () => {
    const { bot, scope, calls } = setup();
    await allSettled(bot.sessionOpened, { scope });
    expect(faqTreeCalls(calls)).toBe(1);

    await allSettled(bot.faqRefreshRequested, { scope });

    expect(faqTreeCalls(calls)).toBe(2);
  });

  it("reloads the tree after the session closes", async () => {
    const { bot, scope, calls } = setup();
    await allSettled(bot.sessionOpened, { scope });
    expect(faqTreeCalls(calls)).toBe(1);

    await allSettled(bot.sessionClosed, { scope });
    await allSettled(bot.sessionOpened, { scope });

    expect(faqTreeCalls(calls)).toBe(2);
  });

  it("clears suggestions on context change", async () => {
    const { bot, scope } = setup();
    await allSettled(bot.sessionOpened, { scope });
    await allSettled(bot.suggestionQueryChanged, {
      scope,
      params: "войти в",
    });
    expect(
      scope.getState(bot.$suggestions).map((suggestion) => suggestion.id)
    ).toEqual([7]);

    await allSettled(bot.contextChanged, { scope, params: "other" });

    expect(scope.getState(bot.$suggestions)).toEqual([]);
  });

  it("passes an unknown question to the streaming layer", async () => {
    const { bot, scope, answered, streams } = setup();
    await allSettled(bot.sessionOpened, { scope });

    const submission = allSettled(bot.messageSubmitted, {
      scope,
      params: { text: "совсем другой вопрос" },
    });
    await tick();

    expect(answered).toEqual([]);
    expect(streams).toHaveLength(1);
    streams[0]?.settle();
    await submission;
  });

  it("reports a failed shortcut through the core error store", async () => {
    const fake = setup();
    fake.failures.answer = new Error("faq down");
    await allSettled(fake.bot.sessionOpened, { scope: fake.scope });

    await allSettled(fake.bot.messageSubmitted, {
      scope: fake.scope,
      params: { text: "как войти в систему" },
    });

    expect(fake.scope.getState(fake.bot.$error)?.message).toBe("faq down");
    expect(fake.scope.getState(fake.bot.$messages)[0]).toMatchObject({
      role: "user",
      status: "error",
    });
  });

  it("suggests locally from the loaded tree", async () => {
    const { bot, scope } = setup();
    await allSettled(bot.sessionOpened, { scope });
    await allSettled(bot.suggestionQueryChanged, { scope, params: "войти в" });

    expect(
      scope.getState(bot.$suggestions).map((suggestion) => suggestion.id)
    ).toEqual([7]);
  });
});

describe("faq matching", () => {
  it("normalizes case, ё and punctuation for the exact match", () => {
    expect(
      findFaqQuestion([item(1, "Где найти ёлку?")], "где найти елку")
    ).toMatchObject({ id: 1 });
    expect(
      findFaqQuestion([item(1, "Где найти ёлку?")], "куда идти")
    ).toBeNull();
  });

  it("ranks suggestions by score, then by match count and length", () => {
    const items = [
      item(1, "Вход в систему"),
      item(2, "Вход в систему через портал"),
      item(3, "Выход"),
    ];
    expect(
      suggestFaq("войти в систему", items).map((entry) => entry.id)
    ).toEqual([1, 2]);
    expect(suggestFaq("", items)).toEqual([]);
  });
});

describe("rating layer", () => {
  const setupRating = () => {
    const fake = createFakeApi({ chats: [chat("a")] });
    const bot = withRating(createChatCore({ api: fake.api, describeError }), {
      api: fake.api as RatingApi,
      describeError,
    });
    const scope = fork({
      values: [
        [bot.$messagesByChat, { a: [seededAssistant()] }],
        [bot.$currentChatId, "a"],
      ],
    });
    return { ...fake, bot, scope };
  };

  it("applies the rating optimistically and keeps it on success", async () => {
    const { bot, scope } = setupRating();
    await allSettled(bot.rateRequested, {
      scope,
      params: { chatId: "a", messageId: "m1", rating: 1 },
    });
    expect(scope.getState(bot.$messages)[0]?.rating).toBe(1);
  });

  it("reverts the rating when the request fails", async () => {
    const { bot, scope, failures } = setupRating();
    failures.rate = new Error("nope");
    await allSettled(bot.rateRequested, {
      scope,
      params: { chatId: "a", messageId: "m1", rating: 1 },
    });
    expect(scope.getState(bot.$messages)[0]?.rating).toBeNull();
    expect(scope.getState(bot.$error)?.message).toBe("nope");
  });

  it("keeps the last intent when an older rate request fails", async () => {
    const fake = createFakeApi({ chats: [chat("a")] });
    const pending: {
      resolve: () => void;
      reject: (error: Error) => void;
    }[] = [];
    const api: ChatBotApi = {
      ...fake.api,
      rate: () =>
        new Promise<void>((resolve, reject) => {
          pending.push({ resolve, reject });
        }),
    };
    const bot = withRating(createChatCore({ api, describeError }), {
      api: api as RatingApi,
      describeError,
    });
    const scope = fork({
      values: [
        [bot.$messagesByChat, { a: [seededAssistant()] }],
        [bot.$currentChatId, "a"],
      ],
    });

    void allSettled(bot.rateRequested, {
      scope,
      params: { chatId: "a", messageId: "m1", rating: 1 },
    });
    await tick();
    void allSettled(bot.rateRequested, {
      scope,
      params: { chatId: "a", messageId: "m1", rating: -1 },
    });
    await tick();

    expect(pending).toHaveLength(2);
    expect(scope.getState(bot.$messages)[0]?.rating).toBe(-1);

    // The first (now stale) request fails — it must not clobber the newer -1.
    pending[0]?.reject(new Error("first failed"));
    await tick();
    expect(scope.getState(bot.$messages)[0]?.rating).not.toBe(1);
    expect(scope.getState(bot.$messages)[0]?.rating).toBe(-1);

    pending[1]?.resolve();
    await tick();
    expect(scope.getState(bot.$messages)[0]?.rating).toBe(-1);
  });

  it("rolls back the latest failed rating to the last confirmed value", async () => {
    const fake = createFakeApi({ chats: [chat("a")] });
    const pending: {
      resolve: () => void;
      reject: (error: Error) => void;
    }[] = [];
    const api: ChatBotApi = {
      ...fake.api,
      rate: () =>
        new Promise<void>((resolve, reject) => {
          pending.push({ resolve, reject });
        }),
    };
    const bot = withRating(createChatCore({ api, describeError }), {
      api: api as RatingApi,
      describeError,
    });
    const scope = fork({
      values: [
        [bot.$messagesByChat, { a: [seededAssistant()] }],
        [bot.$currentChatId, "a"],
      ],
    });

    void allSettled(bot.rateRequested, {
      scope,
      params: { chatId: "a", messageId: "m1", rating: 1 },
    });
    await tick();
    void allSettled(bot.rateRequested, {
      scope,
      params: { chatId: "a", messageId: "m1", rating: -1 },
    });
    await tick();

    expect(pending).toHaveLength(2);
    expect(scope.getState(bot.$messages)[0]?.rating).toBe(-1);

    // The latest request fails: the message goes back to the server value
    // (null), not to the first click's optimistic 1.
    pending[1]?.reject(new Error("latest failed"));
    await tick();
    expect(scope.getState(bot.$messages)[0]?.rating).toBeNull();

    pending[0]?.reject(new Error("stale"));
    await tick();
    expect(scope.getState(bot.$messages)[0]?.rating).toBeNull();
  });

  it("still rates after an earlier failure (no stale rollback)", async () => {
    const { bot, scope, failures } = setupRating();
    failures.rate = new Error("nope");
    await allSettled(bot.rateRequested, {
      scope,
      params: { chatId: "a", messageId: "m1", rating: 1 },
    });
    expect(scope.getState(bot.$messages)[0]?.rating).toBeNull();

    failures.rate = null;
    await allSettled(bot.rateRequested, {
      scope,
      params: { chatId: "a", messageId: "m1", rating: 1 },
    });
    expect(scope.getState(bot.$messages)[0]?.rating).toBe(1);
  });
});

describe("frame scheduling", () => {
  it("does not flush without a scheduled frame", async () => {
    const { bot, scope, streams, scheduled } = setup();
    const submission = allSettled(bot.messageSubmitted, {
      scope,
      params: { text: "hi" },
    });
    await tick();
    expect(streams[0]?.outgoing.chatId).toBe("a");
    streams[0]?.handlers.onChunk("x");
    expect(scope.getState(bot.$streamText)).toEqual({ a: "" });
    flushScheduled(scheduled);
    expect(scope.getState(bot.$streamText)).toEqual({ a: "x" });
    streams[0]?.settle();
    await submission;
  });
});
