import { describe, expect, it } from "vitest";
import {
  ChatContractError,
  isSafeUrl,
  parseAttachment,
  parseChat,
  parseChats,
  parseFaqReply,
  parseFaqTree,
  parseMessages,
} from "../src/contracts";

describe("lenient list parsing", () => {
  it("keeps valid messages and skips ones with a bad role or missing content", () => {
    const messages = parseMessages([
      { messages_id: 1, role: "user", content: "hi" },
      { messages_id: 2, role: "system", content: "nope" },
      { messages_id: 3, role: "assistant" },
      { messages_id: 4, role: "assistant", content: "ok" },
    ]);

    expect(messages.map((message) => message.id)).toEqual(["1", "4"]);
  });

  it("keeps a message when one media item is malformed", () => {
    const message = parseMessages([
      {
        messages_id: 1,
        role: "assistant",
        content: "",
        images: [{ url: "img.png", alt_text: "pic" }, { alt_text: "no url" }],
        links: [
          { url: "https://x", title: "ext", link_type: "external" },
          { url: "bad", title: "bad", link_type: "weird" },
          { url: "https://d", title: "doc", link_type: "download" },
        ],
      },
    ])[0]!;

    expect(message.media.images).toEqual([{ url: "img.png", alt: "pic" }]);
    expect(message.media.links).toEqual([
      { url: "https://x", title: "ext", kind: "external" },
    ]);
    expect(message.media.files).toEqual([
      { url: "https://d", title: "doc", kind: "download" },
    ]);
  });

  it("preserves the chat title and skips chats without an id", () => {
    const chats = parseChats([
      { chats_id: 7, title: "Support" },
      { contexts_id: 2 },
    ]);

    expect(chats).toHaveLength(1);
    expect(chats[0]!.id).toBe("7");
    expect(chats[0]!.title).toBe("Support");
  });

  it("throws when the list has items but none are valid", () => {
    expect(() => parseMessages([{ id: 1 }, { id: 2 }])).toThrow(
      /no valid items/
    );
  });
});

describe("message attachments", () => {
  it("maps attachments and accepts backend aliases", () => {
    const message = parseMessages([
      {
        messages_id: "m1",
        role: "user",
        content: "",
        attachments: [
          {
            file_id: "f1",
            file_name: "a.pdf",
            mime_type: "application/pdf",
            content_length: 12,
            link: "https://files/a.pdf",
          },
        ],
      },
    ])[0]!;

    expect(message.attachments).toEqual([
      {
        id: "f1",
        name: "a.pdf",
        size: 12,
        type: "application/pdf",
        url: "https://files/a.pdf",
      },
    ]);
  });

  it("accepts `files` as an alias for attachments", () => {
    const message = parseMessages([
      {
        messages_id: 2,
        role: "user",
        content: "",
        files: [{ id: "f2", name: "b.txt", size: 3, type: "text/plain" }],
      },
    ])[0]!;

    expect(message.attachments?.[0]?.id).toBe("f2");
  });
});

describe("media aliases", () => {
  it("treats media `files` as an alias for links", () => {
    const reply = parseFaqReply({
      assistant_media: {
        files: [
          { url: "https://doc", title: "doc", link_type: "download" },
          { url: "https://page", title: "page", link_type: "external" },
        ],
      },
    });

    expect(reply.media.files).toEqual([
      { url: "https://doc", title: "doc", kind: "download" },
    ]);
    expect(reply.media.links).toEqual([
      { url: "https://page", title: "page", kind: "external" },
    ]);
  });

  it("keeps media from a bare FAQ message", () => {
    const reply = parseFaqReply({
      messages_id: 5,
      role: "assistant",
      content: "",
      images: [{ url: "https://img", alt_text: "pic" }],
      links: [{ url: "https://page", title: "page", link_type: "external" }],
    });

    expect(reply.text).toBe("");
    expect(reply.media.images).toEqual([{ url: "https://img", alt: "pic" }]);
    expect(reply.media.links).toEqual([
      { url: "https://page", title: "page", kind: "external" },
    ]);
  });
});

describe("FAQ tree", () => {
  it("skips a bad question and still walks valid children", () => {
    const items = parseFaqTree([
      {
        topics_tree_id: 1,
        title: "root",
        questions: [
          { qa_pairs_id: 1, question: "a", answer: "A" },
          { qa_pairs_id: 2, question: "bad" },
        ],
        children: [
          {
            topics_tree_id: 2,
            title: "child",
            questions: [{ qa_pairs_id: 3, question: "b", answer: "B" }],
          },
        ],
      },
      { title: "no id" },
      {
        // invalid topic (no title) but its children are still walked
        topics_tree_id: 9,
        children: [
          {
            topics_tree_id: 4,
            title: "grandchild",
            questions: [{ qa_pairs_id: 4, question: "c", answer: "C" }],
          },
        ],
      },
    ]);

    expect(items.map((item) => item.id)).toEqual([1, 3, 4]);
  });
});

describe("strict single-object parsers", () => {
  it("parseChat throws ChatContractError on an invalid payload", () => {
    expect(() => parseChat({})).toThrow(ChatContractError);
  });

  it("parseFaqReply throws ChatContractError on an invalid payload", () => {
    expect(() =>
      parseFaqReply({ messages_id: 1, role: "system", content: "" })
    ).toThrow(ChatContractError);
  });
});

describe("parseAttachment", () => {
  it("accepts the tolerant backend aliases", () => {
    expect(
      parseAttachment({
        file_id: 5,
        file_name: "x.txt",
        mime_type: "text/plain",
        content_length: "42",
        link: "https://files/x.txt",
      })
    ).toEqual({
      id: "5",
      name: "x.txt",
      size: 42,
      type: "text/plain",
      url: "https://files/x.txt",
    });
  });

  it("throws ChatContractError when the id is missing", () => {
    expect(() => parseAttachment({})).toThrow(ChatContractError);
  });
});

describe("isSafeUrl", () => {
  it("blocks script-bearing schemes even with control characters", () => {
    // Browsers strip tab/newline/leading C0 before parsing the scheme, so a
    // literal `java\tscript:` executes as `javascript:`.
    expect(isSafeUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeUrl("java\tscript:alert(1)")).toBe(false);
    expect(isSafeUrl("java\nscript:alert(1)")).toBe(false);
    expect(isSafeUrl("\u0001javascript:alert(1)")).toBe(false);
    expect(isSafeUrl("da\tta:text/html,x")).toBe(false);
    expect(isSafeUrl("vbscript:msgbox(1)")).toBe(false);
  });

  it("keeps http, https, mailto and relative urls", () => {
    expect(isSafeUrl("https://example.com/a.png")).toBe(true);
    expect(isSafeUrl("http://example.com/a.png")).toBe(true);
    expect(isSafeUrl("/files/a.pdf")).toBe(true);
    expect(isSafeUrl("mailto:hi@example.com")).toBe(true);
    expect(isSafeUrl("   ")).toBe(false);
  });
});
