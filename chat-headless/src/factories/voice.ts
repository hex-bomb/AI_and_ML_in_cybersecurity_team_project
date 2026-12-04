import {
  createEffect,
  createEvent,
  createStore,
  sample,
  scopeBind,
} from "effector";
import type { Effect, EventCallable, Store } from "effector";
import { createPcmRecorder } from "../voice/recorder";
import type { PcmRecorder, RecorderOptions } from "../voice/recorder";
import { createTranscriber } from "../voice/transcriber";
import type { Transcriber, TranscriberEvents } from "../voice/transcriber";
import type { ChatCoreModel } from "./core";

export type VoiceStatus =
  | "idle"
  | "starting"
  | "recording"
  | "transcribing"
  | "error";

export interface VoiceConfig {
  language?: string;
  model?: string;
  flushMs?: number;
  minSegmentMs?: number;
  maxDurationMs?: number;
  worker?: Worker;
  workerFactory?: () => Worker;
  workerUrl?: string;
  recorderFactory?: (options: RecorderOptions) => PcmRecorder;
  transcriberFactory?: (events: TranscriberEvents) => Transcriber;
  describeError?: (error: unknown) => string;
}

export interface VoiceLayer {
  $voiceStatus: Store<VoiceStatus>;
  $voicePartial: Store<string>;
  $voiceTranscript: Store<string>;
  $voiceError: Store<string | null>;
  $voiceLevel: Store<number>;
  /** True while the microphone is off but the final segment is still transcribing. */
  $voiceStopping: Store<boolean>;
  $voiceLoadProgress: Store<{ status: string; progress?: number } | null>;
  voiceStartRequested: EventCallable<void>;
  voiceStopRequested: EventCallable<void>;
  voiceCancelRequested: EventCallable<void>;
  voiceTranscriptCleared: EventCallable<void>;
  startVoiceFx: Effect<void, void, Error>;
  stopVoiceFx: Effect<void, string, Error>;
}

const FRAME_RATE = 16000;
const FLUSH_MS = 700;
const MIN_SEGMENT_MS = 300;
const MAX_DURATION_MS = 60_000;

const DEFAULT_MODEL = "onnx-community/whisper-small";
const DEFAULT_LANGUAGE = "ru";

const concatFrames = (frames: Float32Array[]): Float32Array => {
  const total = frames.reduce((sum, frame) => sum + frame.length, 0);
  const audio = new Float32Array(total);
  let offset = 0;
  for (const frame of frames) {
    audio.set(frame, offset);
    offset += frame.length;
  }
  return audio;
};

interface Session {
  recorder: PcmRecorder;
  transcriber: Transcriber;
  frames: Float32Array[];
  samples: number;
  segments: string[];
  chain: Promise<void>;
  inflight: number;
  flushTimer: ReturnType<typeof setTimeout> | null;
  maxTimer: ReturnType<typeof setTimeout> | null;
  stopped: boolean;
  cancelled: boolean;
  failed: boolean;
  emitTranscribing(): void;
  emitResumed(): void;
  emitSegment(text: string): void;
  emitFailed(message: string): void;
  stopBound(): void;
}

// Microphone to local Whisper; the worker outlives one recording.
export const withVoiceInput = <T extends ChatCoreModel<any>>(
  model: T,
  config: VoiceConfig = {}
): T & VoiceLayer => {
  const language = config.language ?? DEFAULT_LANGUAGE;
  const modelName = config.model ?? DEFAULT_MODEL;
  const flushMs = config.flushMs ?? FLUSH_MS;
  const minSegmentMs = config.minSegmentMs ?? MIN_SEGMENT_MS;
  const maxDurationMs = config.maxDurationMs ?? MAX_DURATION_MS;
  const describeError =
    config.describeError ??
    ((error: unknown) =>
      error instanceof Error ? error.message : "Voice input failed");

  const voiceStartRequested = createEvent();
  const voiceStopRequested = createEvent();
  const voiceCancelRequested = createEvent();
  const voiceTranscriptCleared = createEvent();

  const voiceStarted = createEvent();
  const voiceStopStarted = createEvent();
  const voiceStopped = createEvent();
  const voiceTranscribing = createEvent();
  const voiceResumed = createEvent();
  const voiceSegmentAdded = createEvent<string>();
  const voiceLevelReported = createEvent<number>();
  const voiceProgressReported = createEvent<{
    status: string;
    progress?: number;
  }>();
  const voiceFailed = createEvent<string>();

  let session: Session | null = null;
  // Reused across recordings: the model is expensive to load.
  let transcriber: Transcriber | null = null;

  const startRequested = voiceStartRequested.filter({
    fn: () => session === null,
  });
  const stopRequested = voiceStopRequested.filter({
    fn: () => session !== null,
  });

  const clearTimers = (current: Session): void => {
    if (current.flushTimer !== null) clearTimeout(current.flushTimer);
    if (current.maxTimer !== null) clearTimeout(current.maxTimer);
    current.flushTimer = null;
    current.maxTimer = null;
  };

  const abortSession = (): void => {
    const current = session;
    session = null;
    if (!current) return;
    current.cancelled = true;
    clearTimers(current);
    try {
      current.recorder.cancel();
    } catch {
      // nothing to release
    }
  };

  const disposeTranscriberFx = createEffect(() => {
    abortSession();
    const current = transcriber;
    transcriber = null;
    try {
      current?.dispose();
    } catch {
      // already disposed
    }
  });

  const flushSegment = (
    current: Session,
    force = false,
    quiet = false
  ): void => {
    if (current.cancelled || current.failed || current.samples === 0) return;
    if (!force && current.inflight >= 2) return;
    const durationMs = (current.samples / FRAME_RATE) * 1000;
    if (!force && durationMs < minSegmentMs) return;

    const audio = concatFrames(current.frames);
    current.frames = [];
    current.samples = 0;

    current.inflight += 1;
    if (!quiet) current.emitTranscribing();

    current.chain = current.chain
      .then(() => current.transcriber.transcribe(audio))
      .then(
        (text) => {
          const trimmed = text.trim();
          if (current.cancelled || current.failed || !trimmed) return;
          current.segments.push(trimmed);
          current.emitSegment(trimmed);
        },
        (error: unknown) => {
          current.emitFailed(describeError(error));
        }
      )
      .then(() => {
        current.inflight -= 1;
        if (
          current.inflight === 0 &&
          !current.stopped &&
          !current.cancelled &&
          !current.failed
        ) {
          current.emitResumed();
        }
      });
  };

  const startVoiceFx = createEffect(async () => {
    abortSession();

    const emitStarted = scopeBind(voiceStarted, { safe: true });
    const emitTranscribing = scopeBind(voiceTranscribing, { safe: true });
    const emitResumed = scopeBind(voiceResumed, { safe: true });
    const emitSegment = scopeBind(voiceSegmentAdded, { safe: true });
    const emitLevel = scopeBind(voiceLevelReported, { safe: true });
    const emitProgress = scopeBind(voiceProgressReported, { safe: true });
    const emitFailed = scopeBind(voiceFailed, { safe: true });
    const stopVoice = scopeBind(voiceStopRequested, { safe: true });

    let current: Session | null = null;

    const fail = (message: string): void => {
      if (current) current.failed = true;
      emitFailed(message);
    };

    const events: TranscriberEvents = {
      onProgress: (status, progress) => emitProgress({ status, progress }),
      onError: (message) => {
        const running = session;
        if (running) {
          running.failed = true;
          running.emitFailed(message);
        } else {
          emitFailed(message);
        }
      },
    };

    if (!transcriber) {
      transcriber = config.transcriberFactory
        ? config.transcriberFactory(events)
        : createTranscriber({
            model: modelName,
            language,
            task: "transcribe",
            worker: config.worker,
            workerFactory: config.workerFactory,
            workerUrl: config.workerUrl,
            events,
          });
      transcriber.init();
    }
    const sharedTranscriber = transcriber;

    const recorder = (config.recorderFactory ?? createPcmRecorder)({
      sampleRate: FRAME_RATE,
      onFrame: (frame) => {
        if (!current || current.cancelled || current.stopped) return;
        current.frames.push(frame);
        current.samples += frame.length;
      },
      onLevel: (level) => emitLevel(level),
      onError: (error) => fail(describeError(error)),
    });

    const created: Session = {
      recorder,
      transcriber: sharedTranscriber,
      frames: [],
      samples: 0,
      segments: [],
      chain: Promise.resolve(),
      inflight: 0,
      flushTimer: null,
      maxTimer: null,
      stopped: false,
      cancelled: false,
      failed: false,
      emitTranscribing,
      emitResumed,
      emitSegment,
      emitFailed: fail,
      stopBound: () => stopVoice(),
    };
    current = created;
    session = created;

    const scheduleFlush = (): void => {
      if (created.cancelled || created.stopped) return;
      created.flushTimer = setTimeout(() => {
        created.flushTimer = null;
        flushSegment(created);
        scheduleFlush();
      }, flushMs);
    };

    created.maxTimer = setTimeout(() => {
      if (!created.stopped && !created.cancelled) created.stopBound();
    }, maxDurationMs);

    try {
      await recorder.start();
    } catch (error) {
      if (!created.cancelled && !created.stopped) fail(describeError(error));
      return;
    }
    if (created.failed || created.cancelled || created.stopped) {
      created.recorder.cancel();
      return;
    }

    scheduleFlush();
    emitStarted();
  });

  const stopVoiceFx = createEffect(async (): Promise<string> => {
    const current = session;
    if (!current) return "";
    current.stopped = true;
    clearTimers(current);

    // The mic is off already: release the UI now, while the last segment is
    // transcribed. The transcript store is filled when the chain settles.
    voiceStopStarted();
    try {
      current.recorder.stop();
    } catch (error) {
      current.emitFailed(describeError(error));
    }
    flushSegment(current, true, true);
    await current.chain;

    const text = current.segments.join(" ").replace(/\s+/g, " ").trim();
    if (session === current) session = null;
    return text;
  });

  const cancelVoiceFx = createEffect(() => {
    abortSession();
  });

  const clearSegmentsFx = createEffect(() => {
    if (session) session.segments = [];
  });

  const $voiceStatus = createStore<VoiceStatus>("idle")
    .on(startRequested, () => "starting" as const)
    .on(voiceStarted, () => "recording" as const)
    .on(voiceTranscribing, () => "transcribing" as const)
    .on(voiceResumed, () => "recording" as const)
    .on(voiceStopStarted, () => "idle" as const)
    .on(voiceCancelRequested, () => "idle" as const)
    .on(voiceFailed, () => "error" as const)
    .reset([model.sessionClosed, model.contextChanged]);

  const $voiceStopping = createStore(false)
    .on(voiceStopStarted, () => true)
    .on([voiceStopped, voiceCancelRequested, voiceFailed], () => false)
    .reset([model.sessionClosed, model.contextChanged]);

  const $voicePartial = createStore("")
    .on(voiceSegmentAdded, (text, segment) =>
      text ? `${text} ${segment}` : segment
    )
    .on(startRequested, () => "")
    .on(voiceCancelRequested, () => "")
    .on(voiceTranscriptCleared, () => "")
    .on(voiceFailed, () => "")
    .reset([model.sessionClosed, model.contextChanged]);

  const $voiceTranscript = createStore("")
    .on(stopVoiceFx.doneData, (_, text) => text)
    .on(startRequested, () => "")
    .on(voiceCancelRequested, () => "")
    .on(voiceTranscriptCleared, () => "")
    .reset([model.sessionClosed, model.contextChanged]);

  const $voiceError = createStore<string | null>(null)
    .on(voiceFailed, (_, message) => message)
    .on(startRequested, () => null)
    .on(voiceCancelRequested, () => null)
    .reset([model.sessionClosed, model.contextChanged]);

  const $voiceLevel = createStore(0)
    .on(voiceLevelReported, (_, level) => level)
    .on(voiceCancelRequested, () => 0)
    .on(voiceFailed, () => 0)
    .reset([model.sessionClosed, model.contextChanged]);

  const $voiceLoadProgress = createStore<{
    status: string;
    progress?: number;
  } | null>(null)
    .on(voiceProgressReported, (_, progress) => progress)
    .on(voiceStarted, () => null)
    .on(voiceCancelRequested, () => null)
    .on(voiceFailed, () => null)
    .reset([model.sessionClosed, model.contextChanged]);

  sample({ clock: startRequested, target: startVoiceFx });
  // A failing factory must surface, not stay on "starting".
  sample({
    clock: startVoiceFx.fail,
    fn: ({ error }) => describeError(error),
    target: voiceFailed,
  });

  sample({ clock: stopRequested, target: stopVoiceFx });
  sample({ clock: stopVoiceFx.finally, target: voiceStopped });
  sample({ clock: voiceCancelRequested, target: cancelVoiceFx });

  sample({
    clock: stopVoiceFx.done,
    source: $voiceError,
    filter: (error) => error === null,
    fn: (): VoiceStatus => "idle",
    target: $voiceStatus,
  });

  sample({
    clock: voiceFailed,
    fn: (message) => message,
    target: model.errorReported,
  });
  sample({ clock: voiceFailed, target: cancelVoiceFx });

  sample({ clock: voiceTranscriptCleared, target: clearSegmentsFx });

  sample({ clock: model.contextChanged, target: cancelVoiceFx });

  sample({ clock: model.sessionClosed, target: disposeTranscriberFx });

  return {
    ...model,
    $voiceStatus,
    $voicePartial,
    $voiceTranscript,
    $voiceError,
    $voiceLevel,
    $voiceStopping,
    $voiceLoadProgress,
    voiceStartRequested,
    voiceStopRequested,
    voiceCancelRequested,
    voiceTranscriptCleared,
    startVoiceFx,
    stopVoiceFx,
  };
};
