import { describe, expect, it } from "vitest";
import { HttpError } from "../src/transport/http";
import type { Message } from "../src/types";
import { failureKind, mergeHistory } from "../src/util";

const message = (id: string, extra: Partial<Message> = {}): Message => ({
  id,
  chatId: "a",
  role: "user",
  text: "hi",
  createdAt: "2024-01-01T00:00:00.000Z",
  media: { images: [], files: [], links: [] },
  ...extra,
});

describe("failureKind", () => {
  it("tells a rejected request from a broken link", () => {
    expect(failureKind(new HttpError("no", { status: 401, kind: "http" }))).toBe(
      "domain",
    );
    expect(failureKind(new HttpError("no", { status: 404, kind: "http" }))).toBe(
      "domain",
    );
    expect(failureKind(new HttpError("d", { status: 503, kind: "http" }))).toBe(
      "network",
    );
    expect(failureKind(new HttpError("r", { status: 429, kind: "http" }))).toBe(
      "network",
    );
  });
});

describe("mergeHistory", () => {
  it("does not duplicate a server copy that kept the client id", () => {
    const local = message("client-1", {
      clientId: "client-1",
      status: "sending",
    });
    const server = message("42", { clientId: "client-1" });

    expect(mergeHistory([local], [server], true).map((item) => item.id)).toEqual([
      "42",
    ]);
  });

  it("keeps a message the server did not return at all", () => {
    const local = message("client-1", {
      clientId: "client-1",
      status: "sending",
    });

    expect(mergeHistory([local], [], true).map((item) => item.id)).toEqual([
      "client-1",
    ]);
  });
});
