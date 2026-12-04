import type { VoiceAudio, VoiceRequest, VoiceResponse } from "./protocol";

export interface TranscriberEvents {
  onReady?(): void;
  onProgress?(status: string, progress?: number): void;
  onError?(message: string): void;
}

export interface Transcriber {
  init(): void;
  transcribe(audio: Float32Array): Promise<string>;
  dispose(): void;
}

export interface TranscriberConfig {
  model?: string;
  language?: string;
  task?: "transcribe";
  worker?: Worker;
  workerFactory?: () => Worker;
  workerUrl?: string;
  events?: TranscriberEvents;
}

const DEFAULT_MODEL = "onnx-community/whisper-small";
const DEFAULT_LANGUAGE = "ru";

const createDefaultWorker = (url?: string): Worker => {
  if (typeof Worker === "undefined") {
    throw new Error("Web Workers are unavailable in this environment");
  }
  let target: URL | string | null = url ?? null;
  if (!target) {
    try {
      target = new URL("./voice-worker.js", import.meta.url);
    } catch {
      target = null;
    }
  }
  if (!target)
    throw new Error(
      "Voice worker URL is unavailable; pass workerUrl or workerFactory"
    );
  return new Worker(target, { type: "module" });
};

interface Pending {
  resolve(text: string): void;
  reject(error: Error): void;
}

export const createTranscriber = (config: TranscriberConfig): Transcriber => {
  const events = config.events ?? {};
  const model = config.model ?? DEFAULT_MODEL;
  const language = config.language ?? DEFAULT_LANGUAGE;
  const task = config.task ?? "transcribe";

  const worker =
    config.worker ??
    config.workerFactory?.() ??
    createDefaultWorker(config.workerUrl);

  let initialized = false;
  let ready = false;
  let disposed = false;
  let nextId = 1;

  const pending = new Map<number, Pending>();
  // Audio waits here until the model reports ready.
  const queued: VoiceAudio[] = [];

  const post = (message: VoiceRequest, transfer?: Transferable[]): void => {
    if (disposed) return;
    if (transfer) worker.postMessage(message, transfer);
    else worker.postMessage(message);
  };

  const sendAudio = (message: VoiceAudio): void => {
    post(message, [message.audio.buffer as ArrayBuffer]);
  };

  const flushQueue = (): void => {
    ready = true;
    let message = queued.shift();
    while (message) {
      sendAudio(message);
      message = queued.shift();
    }
  };

  const handle = (message: VoiceResponse): void => {
    switch (message.type) {
      case "ready":
        flushQueue();
        events.onReady?.();
        break;
      case "progress":
        events.onProgress?.(message.status, message.progress);
        break;
      case "final": {
        const entry = pending.get(message.id);
        if (entry) {
          pending.delete(message.id);
          entry.resolve(message.text);
        }
        break;
      }
      case "error": {
        if (typeof message.id === "number") {
          const entry = pending.get(message.id);
          if (entry) {
            pending.delete(message.id);
            entry.reject(new Error(message.message));
          }
          break;
        }
        initialized = false;
        ready = false;
        queued.length = 0;
        for (const entry of pending.values())
          entry.reject(new Error(message.message));
        pending.clear();
        events.onError?.(message.message);
        break;
      }
    }
  };

  worker.onmessage = (event: MessageEvent<VoiceResponse>) => handle(event.data);
  worker.onerror = (event) => {
    events.onError?.(event.message || "Voice worker failed");
  };

  const init = (): void => {
    if (initialized || disposed) return;
    initialized = true;
    post({ type: "init", model, language, task });
  };

  const transcribe = (audio: Float32Array): Promise<string> => {
    if (disposed) return Promise.reject(new Error("Transcriber disposed"));
    init();
    const id = nextId;
    nextId += 1;
    const copy = audio.slice();
    const message: VoiceAudio = { type: "audio", id, audio: copy };
    return new Promise<string>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      if (ready) sendAudio(message);
      else queued.push(message);
    });
  };

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    queued.length = 0;
    for (const entry of pending.values()) {
      entry.reject(new Error("Transcriber disposed"));
    }
    pending.clear();
    worker.onmessage = null;
    try {
      worker.terminate();
    } catch {
      // already terminated
    }
  };

  return { init, transcribe, dispose };
};
