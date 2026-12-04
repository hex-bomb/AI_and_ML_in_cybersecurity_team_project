import { allSettled, fork } from "effector";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createChatCore } from "../src/factories/core";
import { withVoiceInput } from "../src/factories/voice";
import type { VoiceConfig } from "../src/factories/voice";
import { downsample } from "../src/voice/recorder";
import type { PcmRecorder, RecorderOptions } from "../src/voice/recorder";
import { createTranscriber } from "../src/voice/transcriber";
import type { TranscriberEvents } from "../src/voice/transcriber";
import { createFakeApi } from "./fake-api";

/* --------------------------------------------------------------- helpers */

const FRAME_RATE = 16000;

const frame = (seconds: number, value = 0.1): Float32Array =>
  new Float32Array(Math.round(FRAME_RATE * seconds)).fill(value);

interface FakeWorker {
  worker: Worker;
  sent: { message: unknown; transfer?: Transferable[] }[];
  dispatch(data: unknown): void;
  terminated(): boolean;
}

const createFakeWorker = (): FakeWorker => {
  const sent: { message: unknown; transfer?: Transferable[] }[] = [];
  let receive: ((event: { data: unknown }) => void) | null = null;
  let terminated = false;

  const worker = {
    postMessage(message: unknown, transfer?: Transferable[]) {
      sent.push({ message, transfer });
    },
    terminate() {
      terminated = true;
    },
    set onmessage(value: ((event: { data: unknown }) => void) | null) {
      receive = value;
    },
    get onmessage() {
      return receive;
    },
  };

  return {
    worker: worker as unknown as Worker,
    sent,
    dispatch: (data) => receive?.({ data }),
    terminated: () => terminated,
  };
};

interface FakeRecorder extends PcmRecorder {
  started: boolean;
  stopped: number;
  cancelled: number;
  options: RecorderOptions;
  pushFrame(chunk: Float32Array): void;
  fail(error: Error): void;
}

const createFakeRecorder = (options: RecorderOptions): FakeRecorder => {
  const recorder: FakeRecorder = {
    started: false,
    stopped: 0,
    cancelled: 0,
    options,
    start: async () => {
      recorder.started = true;
    },
    stop: () => {
      recorder.stopped += 1;
    },
    cancel: () => {
      recorder.cancelled += 1;
    },
    pushFrame: (chunk) => options.onFrame(chunk),
    fail: (error) => options.onError(error),
  };
  return recorder;
};

interface FakeTranscriber {
  events: TranscriberEvents;
  results: string[];
  failure: Error | null;
  initCalls: number;
  disposed: boolean;
  init(): void;
  transcribe(audio: Float32Array): Promise<string>;
  dispose(): void;
}

const createFakeTranscriber = (events: TranscriberEvents): FakeTranscriber => {
  const transcriber: FakeTranscriber = {
    events,
    results: [],
    failure: null,
    initCalls: 0,
    disposed: false,
    init: () => {
      transcriber.initCalls += 1;
    },
    transcribe: () => {
      if (transcriber.failure) return Promise.reject(transcriber.failure);
      return Promise.resolve(transcriber.results.shift() ?? "");
    },
    dispose: () => {
      transcriber.disposed = true;
    },
  };
  return transcriber;
};

const setup = (config: Partial<VoiceConfig> = {}) => {
  const fake = createFakeApi();
  const core = createChatCore({ api: fake.api });
  let recorder: FakeRecorder | null = null;
  let transcriber: FakeTranscriber | null = null;

  const model = withVoiceInput(core, {
    flushMs: 100,
    minSegmentMs: 30,
    maxDurationMs: 10_000,
    recorderFactory: (options) => {
      recorder = createFakeRecorder(options);
      return recorder;
    },
    transcriberFactory: (events) => {
      transcriber = createFakeTranscriber(events);
      return transcriber;
    },
    ...config,
  });

  const scope = fork();

  return {
    model,
    scope,
    recorder: (): FakeRecorder => {
      if (!recorder) throw new Error("recorder was not created");
      return recorder;
    },
    transcriber: (): FakeTranscriber => {
      if (!transcriber) throw new Error("transcriber was not created");
      return transcriber;
    },
  };
};

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

/* ------------------------------------------------------------- downsample */

describe("downsample", () => {
  it("halves the length at 32 kHz and keeps a constant signal", () => {
    const input = new Float32Array(1000).fill(0.5);
    const output = downsample(input, 32_000, 16_000);
    expect(output).toHaveLength(500);
    expect(output.every((value) => value === 0.5)).toBe(true);
  });

  it("quarters the length at 64 kHz and keeps a constant signal", () => {
    const input = new Float32Array(1000).fill(-0.25);
    const output = downsample(input, 64_000, 16_000);
    expect(output).toHaveLength(250);
    expect(output.every((value) => value === -0.25)).toBe(true);
  });

  it("passes native 16 kHz audio through unchanged", () => {
    const input = frame(0.01);
    expect(downsample(input, 16_000, 16_000)).toHaveLength(input.length);
  });
});

/* ------------------------------------------------------------ transcriber */

describe("transcriber", () => {
  it("runs init once, then queues audio until ready and resolves on final", async () => {
    const fake = createFakeWorker();
    const progress: string[] = [];
    let ready = 0;

    const transcriber = createTranscriber({
      worker: fake.worker,
      model: "onnx-community/whisper-tiny",
      language: "ru",
      events: {
        onReady: () => {
          ready += 1;
        },
        onProgress: (status) => progress.push(status),
      },
    });

    const audio = new Float32Array([0.25, -0.25]);
    const result = transcriber.transcribe(audio);
    transcriber.init();

    expect(
      fake.sent.map((item) => (item.message as { type: string }).type)
    ).toEqual(["init"]);
    expect(fake.sent[0]?.message).toEqual({
      type: "init",
      model: "onnx-community/whisper-tiny",
      language: "ru",
      task: "transcribe",
    });

    fake.dispatch({ type: "progress", status: "download", progress: 40 });
    fake.dispatch({ type: "ready" });

    expect(ready).toBe(1);
    expect(progress).toEqual(["download"]);
    expect(fake.sent).toHaveLength(2);

    const audioMessage = fake.sent[1]?.message as {
      type: string;
      id: number;
      audio: Float32Array;
    };
    expect(audioMessage.type).toBe("audio");
    expect(audioMessage.audio).toEqual(audio);
    expect(fake.sent[1]?.transfer).toEqual([audioMessage.audio.buffer]);

    fake.dispatch({ type: "final", id: audioMessage.id, text: "привет" });
    await expect(result).resolves.toBe("привет");

    transcriber.dispose();
    expect(fake.terminated()).toBe(true);
  });

  it("rejects the pending promise when the worker reports an error", async () => {
    const fake = createFakeWorker();
    const transcriber = createTranscriber({ worker: fake.worker });
    const result = transcriber.transcribe(new Float32Array(4));
    fake.dispatch({ type: "ready" });

    const audioMessage = fake.sent[1]?.message as { id: number };
    fake.dispatch({ type: "error", id: audioMessage.id, message: "boom" });

    await expect(result).rejects.toThrow("boom");
  });

  it("settles queued audio and retries init after a worker-level failure", async () => {
    const fake = createFakeWorker();
    const errors: string[] = [];
    const transcriber = createTranscriber({
      worker: fake.worker,
      events: { onError: (message) => errors.push(message) },
    });
    transcriber.init();

    const first = transcriber.transcribe(new Float32Array(4));
    // No request id: the model download/init failed. Nothing can run until a
    // new init, so the promise must not hang forever.
    fake.dispatch({ type: "error", message: "download failed" });
    await expect(first).rejects.toThrow("download failed");
    expect(errors).toEqual(["download failed"]);

    // A later call re-sends init and the paused audio is sent on `ready`.
    const second = transcriber.transcribe(new Float32Array(4));
    expect(
      fake.sent.map((item) => (item.message as { type: string }).type)
    ).toEqual(["init", "init"]);
    fake.dispatch({ type: "ready" });
    const audio = fake.sent.at(-1)?.message as { id: number };
    fake.dispatch({ type: "final", id: audio.id, text: "готово" });

    await expect(second).resolves.toBe("готово");
  });

  it("rejects everything in flight on dispose", async () => {
    const fake = createFakeWorker();
    const transcriber = createTranscriber({ worker: fake.worker });
    const result = transcriber.transcribe(new Float32Array(4));
    transcriber.dispose();

    await expect(result).rejects.toThrow("disposed");
  });
});

/* ----------------------------------------------------------- voice layer */

describe("withVoiceInput", () => {
  it("starts recording, transcribes flushed segments and commits on stop", async () => {
    const { model, scope, recorder, transcriber } = setup();

    await allSettled(model.voiceStartRequested, { scope });

    expect(scope.getState(model.$voiceStatus)).toBe("recording");
    expect(recorder().started).toBe(true);
    expect(transcriber().initCalls).toBe(1);

    transcriber().results.push("привет");
    recorder().pushFrame(frame(1));
    recorder().options.onLevel?.(0.42);
    await vi.advanceTimersByTimeAsync(100);

    expect(scope.getState(model.$voicePartial)).toBe("привет");
    expect(scope.getState(model.$voiceLevel)).toBe(0.42);
    expect(scope.getState(model.$voiceStatus)).toBe("recording");

    transcriber().results.push("мир");
    recorder().pushFrame(frame(1));
    await allSettled(model.voiceStopRequested, { scope });

    expect(scope.getState(model.$voiceTranscript)).toBe("привет мир");
    expect(scope.getState(model.$voiceStatus)).toBe("idle");
    // The worker survives a normal stop: the next start reuses the model.
    expect(transcriber().disposed).toBe(false);
    expect(recorder().stopped).toBe(1);
  });

  it("reuses the transcriber across microphone sessions", async () => {
    const { model, scope, transcriber } = setup();

    await allSettled(model.voiceStartRequested, { scope });
    await allSettled(model.voiceStopRequested, { scope });
    await allSettled(model.voiceStartRequested, { scope });

    expect(transcriber().initCalls).toBe(1);
    expect(transcriber().disposed).toBe(false);
  });

  it("keeps short buffers until the segment is long enough", async () => {
    const { model, scope, recorder, transcriber } = setup();

    await allSettled(model.voiceStartRequested, { scope });
    transcriber().results.push("целый");
    recorder().pushFrame(frame(0.01));
    await vi.advanceTimersByTimeAsync(100);

    expect(scope.getState(model.$voicePartial)).toBe("");

    recorder().pushFrame(frame(0.02));
    await vi.advanceTimersByTimeAsync(100);

    expect(scope.getState(model.$voicePartial)).toBe("целый");
  });

  it("cancels recording without producing a transcript", async () => {
    const { model, scope, recorder, transcriber } = setup();

    await allSettled(model.voiceStartRequested, { scope });
    transcriber().results.push("не нужно");
    recorder().pushFrame(frame(1));
    await vi.advanceTimersByTimeAsync(100);
    expect(scope.getState(model.$voicePartial)).toBe("не нужно");

    await allSettled(model.voiceCancelRequested, { scope });

    expect(scope.getState(model.$voiceStatus)).toBe("idle");
    expect(scope.getState(model.$voicePartial)).toBe("");
    expect(scope.getState(model.$voiceTranscript)).toBe("");
    expect(recorder().cancelled).toBe(1);
    // Cancel stops the mic but keeps the loaded model for the next start.
    expect(transcriber().disposed).toBe(false);
  });

  it("reports errors through stores and the model", async () => {
    const { model, scope, transcriber } = setup();

    await allSettled(model.voiceStartRequested, { scope });
    transcriber().events.onError?.("микрофон недоступен");
    await vi.advanceTimersByTimeAsync(0);

    expect(scope.getState(model.$voiceStatus)).toBe("error");
    expect(scope.getState(model.$voiceError)).toBe("микрофон недоступен");
    expect(scope.getState(model.$error)?.message).toBe("микрофон недоступен");
  });

  it("surfaces a failing transcriber factory instead of staying in starting", async () => {
    const model = withVoiceInput(createChatCore({ api: createFakeApi().api }), {
      transcriberFactory: () => {
        throw new Error("no Web Worker here");
      },
    });
    const scope = fork();

    await allSettled(model.voiceStartRequested, { scope });
    await vi.advanceTimersByTimeAsync(0);

    expect(scope.getState(model.$voiceStatus)).toBe("error");
    expect(scope.getState(model.$voiceError)).toBe("no Web Worker here");
  });

  it("keeps the error state when a transcription fails during stop", async () => {
    const { model, scope, recorder, transcriber } = setup();

    await allSettled(model.voiceStartRequested, { scope });
    transcriber().failure = new Error("asr down");
    recorder().pushFrame(frame(1));

    await allSettled(model.voiceStopRequested, { scope });

    expect(scope.getState(model.$voiceStatus)).toBe("error");
    expect(scope.getState(model.$voiceError)).toBe("asr down");
  });

  it("auto-stops after maxDurationMs", async () => {
    const { model, scope, recorder, transcriber } = setup({
      flushMs: 1000,
      maxDurationMs: 250,
    });

    await allSettled(model.voiceStartRequested, { scope });
    transcriber().results.push("авто");
    recorder().pushFrame(frame(1));

    await vi.advanceTimersByTimeAsync(250);
    await vi.advanceTimersByTimeAsync(0);

    expect(scope.getState(model.$voiceTranscript)).toBe("авто");
    expect(scope.getState(model.$voiceStatus)).toBe("idle");
  });

  it("resets everything on sessionClosed", async () => {
    const { model, scope, recorder, transcriber } = setup();

    await allSettled(model.voiceStartRequested, { scope });
    transcriber().results.push("привет");
    recorder().pushFrame(frame(1));
    await vi.advanceTimersByTimeAsync(100);

    await allSettled(model.sessionClosed, { scope });

    expect(scope.getState(model.$voiceStatus)).toBe("idle");
    expect(scope.getState(model.$voicePartial)).toBe("");
    expect(scope.getState(model.$voiceTranscript)).toBe("");
    expect(scope.getState(model.$voiceError)).toBeNull();
    expect(recorder().cancelled).toBe(1);
    expect(transcriber().disposed).toBe(true);
  });

  it("releases the microphone when a start finishes after cancel", async () => {
    const fake = createFakeApi();
    let resolveStart: (() => void) | null = null;
    let cancelled = 0;
    const model = withVoiceInput(createChatCore({ api: fake.api }), {
      recorderFactory: () => ({
        start: () =>
          new Promise<void>((resolve) => {
            resolveStart = resolve;
          }),
        stop: () => {},
        cancel: () => {
          cancelled += 1;
        },
      }),
      transcriberFactory: () => createFakeTranscriber({}),
    });
    const scope = fork();

    void allSettled(model.voiceStartRequested, { scope });
    await vi.advanceTimersByTimeAsync(0);
    void allSettled(model.voiceCancelRequested, { scope });
    await vi.advanceTimersByTimeAsync(0);

    resolveStart!();
    await vi.advanceTimersByTimeAsync(0);

    // once when the cancel arrived, once when the graph finished opening
    expect(cancelled).toBe(2);
    expect(scope.getState(model.$voiceStatus)).toBe("idle");
  });
});
