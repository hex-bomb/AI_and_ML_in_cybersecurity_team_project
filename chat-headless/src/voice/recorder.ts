export interface PcmRecorder {
  start(): Promise<void>;
  stop(): void;
  cancel(): void;
}

export interface RecorderOptions {
  sampleRate?: number;
  onFrame(frame: Float32Array): void;
  onLevel?(level: number): void;
  onError(error: Error): void;
}

const DEFAULT_SAMPLE_RATE = 16000;
const WORKLET_PROCESSOR = "pcm-capture";

export const downsample = (
  input: Float32Array,
  from: number,
  to: number
): Float32Array => {
  if (from <= 0 || to <= 0 || to >= from) return input.slice();
  const ratio = from / to;
  const length = Math.floor(input.length / ratio);
  const output = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const start = Math.floor(i * ratio);
    const end = Math.min(input.length, Math.floor((i + 1) * ratio));
    let sum = 0;
    for (let j = start; j < end; j += 1) sum += input[j] ?? 0;
    output[i] = end > start ? sum / (end - start) : input[start] ?? 0;
  }
  return output;
};

const rms = (samples: Float32Array): number => {
  let sum = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const value = samples[i] ?? 0;
    sum += value * value;
  }
  return samples.length > 0 ? Math.sqrt(sum / samples.length) : 0;
};

// Inline worklet so the module needs no extra asset.
const WORKLET_SOURCE = `
class PcmCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(2048);
    this.filled = 0;
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return true;
    for (let i = 0; i < channel.length; i += 1) {
      this.buffer[this.filled] = channel[i];
      this.filled += 1;
      if (this.filled === this.buffer.length) {
        this.port.postMessage(this.buffer.slice(0));
        this.filled = 0;
      }
    }
    return true;
  }
}
registerProcessor(${JSON.stringify(WORKLET_PROCESSOR)}, PcmCapture);
`;

export const createPcmRecorder = (options: RecorderOptions): PcmRecorder => {
  const targetRate = options.sampleRate ?? DEFAULT_SAMPLE_RATE;

  let stream: MediaStream | null = null;
  let context: AudioContext | null = null;
  let source: MediaStreamAudioSourceNode | null = null;
  let worklet: AudioWorkletNode | null = null;
  let processor: ScriptProcessorNode | null = null;
  let mute: GainNode | null = null;
  let moduleUrl: string | null = null;
  let active = false;

  const fail = (error: unknown): void => {
    options.onError(error instanceof Error ? error : new Error(String(error)));
  };

  const emit = (data: Float32Array, rate: number): void => {
    if (!active) return;
    try {
      const frame =
        rate === targetRate ? data : downsample(data, rate, targetRate);
      if (frame.length === 0) return;
      options.onLevel?.(rms(frame));
      options.onFrame(frame);
    } catch (error) {
      fail(error);
    }
  };

  const teardown = (): void => {
    active = false;
    if (worklet) {
      worklet.port.onmessage = null;
      try {
        worklet.disconnect();
      } catch {
        // already disconnected
      }
      worklet = null;
    }
    if (processor) {
      processor.onaudioprocess = null;
      try {
        processor.disconnect();
      } catch {
        // already disconnected
      }
      processor = null;
    }
    if (mute) {
      try {
        mute.disconnect();
      } catch {
        // already disconnected
      }
      mute = null;
    }
    if (source) {
      try {
        source.disconnect();
      } catch {
        // already disconnected
      }
      source = null;
    }
    if (stream) {
      for (const track of stream.getTracks()) track.stop();
      stream = null;
    }
    if (context) {
      const audio = context;
      context = null;
      void audio.close().catch(() => undefined);
    }
    if (moduleUrl) {
      URL.revokeObjectURL(moduleUrl);
      moduleUrl = null;
    }
  };

  const start = async (): Promise<void> => {
    if (active) return;
    try {
      if (
        typeof navigator === "undefined" ||
        !navigator.mediaDevices?.getUserMedia
      ) {
        throw new Error("Microphone capture is unavailable");
      }
      const media = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      stream = media;

      const Ctor =
        window.AudioContext ??
        (window as typeof window & { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;
      if (!Ctor) throw new Error("Web Audio is unavailable");
      const audio = new Ctor();
      context = audio;
      if (audio.state === "suspended") await audio.resume();

      source = audio.createMediaStreamSource(media);
      const rate = audio.sampleRate;

      if (typeof AudioWorkletNode !== "undefined" && audio.audioWorklet) {
        const blob = new Blob([WORKLET_SOURCE], {
          type: "application/javascript",
        });
        moduleUrl = URL.createObjectURL(blob);
        await audio.audioWorklet.addModule(moduleUrl);
        const node = new AudioWorkletNode(audio, WORKLET_PROCESSOR);
        worklet = node;
        node.port.onmessage = (event: MessageEvent) => {
          const data: unknown = event.data;
          if (data instanceof Float32Array) emit(data, rate);
        };
        source.connect(node);
        const gain = audio.createGain();
        gain.gain.value = 0;
        mute = gain;
        node.connect(gain);
        gain.connect(audio.destination);
      } else {
        const node = audio.createScriptProcessor(4096, 1, 1);
        processor = node;
        node.onaudioprocess = (event) => {
          emit(event.inputBuffer.getChannelData(0).slice(), rate);
        };
        source.connect(node);
        const gain = audio.createGain();
        gain.gain.value = 0;
        mute = gain;
        node.connect(gain);
        gain.connect(audio.destination);
      }

      active = true;
      options.onLevel?.(0);
    } catch (error) {
      fail(error);
      teardown();
    }
  };

  return {
    start,
    stop: () => teardown(),
    cancel: () => teardown(),
  };
};
