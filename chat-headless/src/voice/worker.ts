import { env, pipeline } from "@huggingface/transformers";
import type { ProgressInfo } from "@huggingface/transformers";
import type { VoiceRequest, VoiceResponse } from "./protocol";

env.allowLocalModels = false;

const DEFAULT_MODEL = "onnx-community/whisper-small";
const DEFAULT_LANGUAGE = "ru";
const DEFAULT_TASK = "transcribe";

interface AsrOptions {
  language: string;
  task: "transcribe";
  chunk_length_s: number;
  stride_length_s: number;
}

type AsrPipeline = (
  audio: Float32Array,
  options: AsrOptions
) => Promise<{ text: string }>;

const scope = self as unknown as {
  postMessage(message: VoiceResponse, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<VoiceRequest>) => void) | null;
};

const post = (message: VoiceResponse): void => {
  scope.postMessage(message);
};

const describe = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

let modelName = DEFAULT_MODEL;
let language = DEFAULT_LANGUAGE;
let task: "transcribe" = DEFAULT_TASK;
let initialized = false;
let asrPromise: Promise<AsrPipeline> | null = null;

const onProgress = (info: ProgressInfo): void => {
  post({
    type: "progress",
    status: info.status,
    progress: "progress" in info ? info.progress : undefined,
  });
};

const load = (): Promise<AsrPipeline> => {
  if (!asrPromise) {
    asrPromise = pipeline("automatic-speech-recognition", modelName, {
      dtype: "q8",
      progress_callback: onProgress,
    }) as unknown as Promise<AsrPipeline>;
    asrPromise.catch(() => {
      asrPromise = null;
    });
  }
  return asrPromise;
};

let chain: Promise<void> = Promise.resolve();

const transcribe = (id: number, audio: Float32Array): void => {
  chain = chain.then(async () => {
    try {
      const asr = await load();
      const out = await asr(audio, {
        language,
        task,
        chunk_length_s: 30,
        stride_length_s: 5,
      });
      post({ type: "final", id, text: String(out?.text ?? "").trim() });
    } catch (error) {
      post({ type: "error", id, message: describe(error) });
    }
  });
};

const handle = (message: VoiceRequest): void => {
  try {
    // A failed model load must stay retryable.
    if (message.type === "init") {
      if (initialized) return;
      initialized = true;
      if (typeof message.model === "string" && message.model)
        modelName = message.model;
      if (typeof message.language === "string" && message.language)
        language = message.language;
      task = "transcribe";
      void load().then(
        () => post({ type: "ready" }),
        (error: unknown) => {
          initialized = false;
          post({ type: "error", message: describe(error) });
        }
      );
      return;
    }
    if (message.type === "audio") {
      if (
        typeof message.id !== "number" ||
        !(message.audio instanceof Float32Array)
      ) {
        post({
          type: "error",
          id: typeof message.id === "number" ? message.id : undefined,
          message: "Invalid audio payload",
        });
        return;
      }
      transcribe(message.id, message.audio);
      return;
    }
  } catch (error) {
    post({ type: "error", message: describe(error) });
  }
};

scope.onmessage = (event: MessageEvent<VoiceRequest>) => {
  const message: unknown = event.data;
  if (!message || typeof message !== "object" || !("type" in message)) {
    post({ type: "error", message: "Unrecognized worker message" });
    return;
  }
  handle(message as VoiceRequest);
};
