const INPUT_TARGET_SAMPLE_RATE = 16_000;
const OUTPUT_SAMPLE_RATE = 24_000;
const WORKLET_CHUNK_SAMPLES = 1024; // ~64ms at 16 kHz

const WORKLET_SOURCE = `
class PcmCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0]?.[0];
    if (channel && channel.length > 0) {
      this.port.postMessage(channel.slice(0));
    }
    return true;
  }
}
registerProcessor("helloovo-pcm-capture", PcmCaptureProcessor);
`;

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

function base64ToInt16(base64: string): Int16Array {
  const binary = atob(base64);
  const len = binary.length - (binary.length % 2);
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new Int16Array(bytes.buffer);
}

function float32ToPcm16Base64(samples: Float32Array): string {
  const buffer = new ArrayBuffer(samples.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(i * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  }
  return bytesToBase64(new Uint8Array(buffer));
}

export function createSilentPcm16Base64(sampleCount = 1600): string {
  return bytesToBase64(new Uint8Array(sampleCount * 2));
}

function downsampleLinear(
  input: Float32Array,
  fromRate: number,
  toRate: number,
): Float32Array {
  if (fromRate === toRate || input.length === 0) {
    return input;
  }
  const ratio = fromRate / toRate;
  const outLength = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLength);
  for (let i = 0; i < outLength; i++) {
    const pos = i * ratio;
    const index = Math.floor(pos);
    const frac = pos - index;
    const a = input[index] ?? 0;
    const b = input[Math.min(index + 1, input.length - 1)] ?? a;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

export class PcmMicRecorder {
  private stream: MediaStream | null = null;
  private context: AudioContext | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private scriptNode: ScriptProcessorNode | null = null;
  private sinkGain: GainNode | null = null;
  private workletUrl: string | null = null;
  private pending = new Float32Array(0);
  private muted = false;
  private stopped = false;

  constructor(private readonly onChunk: (base64Pcm16: string) => void) {}

  async start(): Promise<void> {
    if (this.context) return;
    this.stopped = false;

    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    if (this.stopped) {
      stream.getTracks().forEach((track) => track.stop());
      return;
    }

    this.stream = stream;
    this.applyMutedToTracks();

    const AudioCtx =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const context = new AudioCtx({ sampleRate: INPUT_TARGET_SAMPLE_RATE });
    this.context = context;
    if (context.state === "suspended") {
      await context.resume().catch(() => {});
    }

    const source = context.createMediaStreamSource(stream);
    const sinkGain = context.createGain();
    sinkGain.gain.value = 0;
    this.sourceNode = source;
    this.sinkGain = sinkGain;

    if (typeof context.audioWorklet !== "undefined") {
      try {
        const blob = new Blob([WORKLET_SOURCE], { type: "application/javascript" });
        const url = URL.createObjectURL(blob);
        this.workletUrl = url;
        await context.audioWorklet.addModule(url);
        if (this.stopped) {
          this.stop();
          return;
        }
        const node = new AudioWorkletNode(context, "helloovo-pcm-capture");
        node.port.onmessage = (event: MessageEvent<Float32Array>) => {
          this.handleInput(event.data, context.sampleRate);
        };
        this.workletNode = node;
        source.connect(node);
        node.connect(sinkGain);
        sinkGain.connect(context.destination);
        return;
      } catch {
        if (this.workletUrl) {
          URL.revokeObjectURL(this.workletUrl);
          this.workletUrl = null;
        }
      }
    }

    const processor = context.createScriptProcessor(2048, 1, 1);
    processor.onaudioprocess = (event: AudioProcessingEvent) => {
      const channel = event.inputBuffer.getChannelData(0);
      this.handleInput(new Float32Array(channel), context.sampleRate);
    };
    this.scriptNode = processor;
    source.connect(processor);
    processor.connect(sinkGain);
    sinkGain.connect(context.destination);
  }

  private handleInput(samples: Float32Array, sampleRate: number): void {
    if (this.stopped || this.muted || samples.length === 0) {
      return;
    }
    const resampled = downsampleLinear(samples, sampleRate, INPUT_TARGET_SAMPLE_RATE);
    const combined = new Float32Array(this.pending.length + resampled.length);
    combined.set(this.pending, 0);
    combined.set(resampled, this.pending.length);

    let offset = 0;
    while (offset + WORKLET_CHUNK_SAMPLES <= combined.length) {
      const chunk = combined.subarray(offset, offset + WORKLET_CHUNK_SAMPLES);
      this.onChunk(float32ToPcm16Base64(chunk));
      offset += WORKLET_CHUNK_SAMPLES;
    }
    this.pending = combined.slice(offset);
  }

  private applyMutedToTracks(): void {
    if (!this.stream) return;
    for (const track of this.stream.getAudioTracks()) {
      track.enabled = !this.muted;
    }
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) {
      this.pending = new Float32Array(0);
    }
    this.applyMutedToTracks();
  }

  stop(): void {
    this.stopped = true;
    this.pending = new Float32Array(0);

    if (this.workletNode) {
      this.workletNode.port.onmessage = null;
      this.workletNode.disconnect();
      this.workletNode = null;
    }
    if (this.scriptNode) {
      this.scriptNode.onaudioprocess = null;
      this.scriptNode.disconnect();
      this.scriptNode = null;
    }
    if (this.sourceNode) {
      this.sourceNode.disconnect();
      this.sourceNode = null;
    }
    if (this.sinkGain) {
      this.sinkGain.disconnect();
      this.sinkGain = null;
    }
    if (this.workletUrl) {
      URL.revokeObjectURL(this.workletUrl);
      this.workletUrl = null;
    }
    if (this.stream) {
      this.stream.getTracks().forEach((track) => track.stop());
      this.stream = null;
    }
    if (this.context) {
      void this.context.close().catch(() => {});
      this.context = null;
    }
  }
}

export class PcmPlayer {
  private context: AudioContext | null = null;
  private sources = new Set<AudioBufferSourceNode>();
  private nextStartTime = 0;

  private ensureContext(): AudioContext {
    if (!this.context) {
      const AudioCtx =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      this.context = new AudioCtx({ sampleRate: OUTPUT_SAMPLE_RATE });
    }
    if (this.context.state === "suspended") {
      void this.context.resume().catch(() => {});
    }
    return this.context;
  }

  enqueue(base64Pcm16: string): void {
    if (!base64Pcm16) return;
    const pcm = base64ToInt16(base64Pcm16);
    if (pcm.length === 0) return;

    const context = this.ensureContext();
    const audioBuffer = context.createBuffer(1, pcm.length, OUTPUT_SAMPLE_RATE);
    const channelData = audioBuffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) {
      channelData[i] = (pcm[i] ?? 0) / 0x8000;
    }

    const source = context.createBufferSource();
    source.buffer = audioBuffer;
    source.connect(context.destination);

    const startAt = Math.max(context.currentTime + 0.01, this.nextStartTime);
    this.nextStartTime = startAt + audioBuffer.duration;
    this.sources.add(source);
    source.onended = () => {
      this.sources.delete(source);
      if (this.sources.size === 0) {
        this.nextStartTime = 0;
      }
    };
    source.start(startAt);
  }

  clear(): void {
    for (const source of this.sources) {
      source.onended = null;
      try {
        source.stop();
      } catch {
        // Ignore already-stopped nodes.
      }
      source.disconnect();
    }
    this.sources.clear();
    this.nextStartTime = 0;
  }

  close(): void {
    this.clear();
    if (this.context) {
      void this.context.close().catch(() => {});
      this.context = null;
    }
  }
}
