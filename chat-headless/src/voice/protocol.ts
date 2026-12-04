export interface VoiceInit {
  type: "init";
  model: string;
  language: string;
  task: "transcribe";
}

export interface VoiceAudio {
  type: "audio";
  id: number;
  audio: Float32Array;
}

export type VoiceRequest = VoiceInit | VoiceAudio;

export type VoiceResponse =
  | { type: "ready" }
  | { type: "progress"; status: string; progress?: number }
  | { type: "final"; id: number; text: string }
  | { type: "error"; id?: number; message: string };
