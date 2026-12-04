import { describe, expect, it } from "vitest";
import { createChatBot } from "../src/index";
import type { ChatBotApi } from "../src/types";
import { createFakeApi } from "./fake-api";

describe("createChatBot", () => {
  it("adds the attachment layer when the transport can upload", () => {
    const fake = createFakeApi();
    const bot = createChatBot(fake.api);

    expect(bot.$attachments).toBeDefined();
    expect(bot.$readyAttachments).toBeDefined();
    expect(bot.$voiceStatus).toBeUndefined();
  });

  it("skips the attachment layer when upload is missing", () => {
    const { upload: _upload, ...api } = createFakeApi().api;
    const bot = createChatBot(api as ChatBotApi);

    expect(bot.$attachments).toBeUndefined();
    expect(bot.$isStreaming).toBeDefined();
  });

  it("adds voice input only when requested, with Russian by default", () => {
    const fake = createFakeApi();
    const bot = createChatBot(fake.api, { voice: {} });

    expect(bot.$voiceStatus).toBeDefined();
    expect(bot.$voiceTranscript).toBeDefined();
  });

  it("keeps the recommended layers available together", () => {
    const fake = createFakeApi();
    const bot = createChatBot(fake.api, {
      voice: { language: "ru" },
      attachments: { maxFiles: 2 },
    });

    expect(bot.$faqItems).toBeDefined();
    expect(bot.$suggestions).toBeDefined();
    expect(bot.rateRequested).toBeDefined();
    expect(bot.$liveMessages).toBeDefined();
    expect(bot.$attachments).toBeDefined();
    expect(bot.$voicePartial).toBeDefined();
  });

  it("skips faq and rating when the transport cannot serve them", () => {
    const {
      getFaqTree: _getFaqTree,
      answerFaq: _answerFaq,
      rate: _rate,
      unrate: _unrate,
      ...api
    } = createFakeApi().api;
    const bot = createChatBot(api);

    expect(bot.$faqItems).toBeUndefined();
    expect(bot.rateRequested).toBeUndefined();
    expect(bot.$liveMessages).toBeDefined();
  });

  it("turns a layer off explicitly", () => {
    const bot = createChatBot(createFakeApi().api, {
      layers: { faq: false },
    });

    expect(bot.$faqItems).toBeUndefined();
    expect(bot.rateRequested).toBeDefined();
  });
});
