export interface SseEvent {
  event: string;
  data: string;
}

export interface SseParser {
  push(chunk: string): void;
  end(): void;
}

export const createSseParser = (
  onEvent: (event: SseEvent) => void
): SseParser => {
  let buffer = "";
  let name = "";
  let data: string[] = [];

  const dispatch = (): void => {
    if (data.length > 0)
      onEvent({ event: name || "message", data: data.join("\n") });
    name = "";
    data = [];
  };

  const line = (raw: string): void => {
    if (raw === "") {
      dispatch();
      return;
    }
    if (raw.startsWith(":")) return;

    const colon = raw.indexOf(":");
    const field = colon === -1 ? raw : raw.slice(0, colon);
    let value = colon === -1 ? "" : raw.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);

    if (field === "event") name = value;
    else if (field === "data") data.push(value);
  };

  return {
    push(chunk) {
      buffer += chunk;
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        let raw = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (raw.endsWith("\r")) raw = raw.slice(0, -1);
        line(raw);
        newline = buffer.indexOf("\n");
      }
    },
    end() {
      if (buffer.length > 0) {
        line(buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer);
        buffer = "";
      }
      dispatch();
    },
  };
};
