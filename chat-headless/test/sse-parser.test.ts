import { describe, expect, it } from "vitest";
import { createSseParser } from "../src/transport/sse-parser";

describe("sse parser", () => {
  it("handles LF and CRLF, multi-line data and comments", () => {
    const events: { event: string; data: string }[] = [];
    const parser = createSseParser((event) => events.push(event));

    parser.push('event: delta\ndata: {"text":"a"}\n\n');
    parser.push(": keep-alive\r\n\r\n");
    parser.push('event: delta\r\ndata: {"text":"b"}\r\n\r\n');

    expect(events).toEqual([
      { event: "delta", data: '{"text":"a"}' },
      { event: "delta", data: '{"text":"b"}' },
    ]);
  });

  it("joins multi-line data and flushes the last event without a trailing blank line", () => {
    const events: { event: string; data: string }[] = [];
    const parser = createSseParser((event) => events.push(event));

    parser.push("event: done\ndata: first\ndata: second");
    parser.end();

    expect(events).toEqual([{ event: "done", data: "first\nsecond" }]);
  });

  it("survives a frame split across chunks", () => {
    const events: { event: string; data: string }[] = [];
    const parser = createSseParser((event) => events.push(event));

    parser.push("event: del");
    parser.push('ta\ndata: {"te');
    parser.push('xt":"x"}\n');
    parser.push("\n");

    expect(events).toEqual([{ event: "delta", data: '{"text":"x"}' }]);
  });

  it("ignores a blank dispatch without data", () => {
    const events: { event: string; data: string }[] = [];
    const parser = createSseParser((event) => events.push(event));

    parser.push("event: delta\n\n");
    parser.end();

    expect(events).toEqual([]);
  });
});
