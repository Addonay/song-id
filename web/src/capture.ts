// Microphone capture through an AudioWorklet, kept as a rolling buffer.

// Batches the 128-sample render quanta into ~2048-sample messages.
const workletSource = `
class Tap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buf = new Float32Array(2048);
    this.n = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (ch) {
      for (let i = 0; i < ch.length; i++) {
        this.buf[this.n++] = ch[i];
        if (this.n === this.buf.length) {
          this.port.postMessage(this.buf.slice(0));
          this.n = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor("songid-tap", Tap);
`;

export class MicCapture {
  readonly sampleRate: number;
  private chunks: Float32Array[] = [];
  private length = 0;
  private readonly maxSamples: number;
  private readonly ctx: AudioContext;
  private readonly stream: MediaStream;
  private readonly node: AudioWorkletNode;
  private constructor(ctx: AudioContext, stream: MediaStream, node: AudioWorkletNode, maxSeconds: number) {
    this.ctx = ctx;
    this.stream = stream;
    this.node = node;
    this.sampleRate = ctx.sampleRate;
    this.maxSamples = Math.floor(maxSeconds * ctx.sampleRate);
    node.port.onmessage = (e: MessageEvent<Float32Array>) => this.push(e.data);
  }

  static async start(maxSeconds = 15, stream?: MediaStream): Promise<MicCapture> {
    const media =
      stream ??
      (await navigator.mediaDevices.getUserMedia({
        // Voice processing smears music; turn it all off.
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 1 },
      }));
    const ctx = new AudioContext();
    const url = URL.createObjectURL(new Blob([workletSource], { type: "application/javascript" }));
    try {
      await ctx.audioWorklet.addModule(url);
    } finally {
      URL.revokeObjectURL(url);
    }
    const src = ctx.createMediaStreamSource(media);
    const node = new AudioWorkletNode(ctx, "songid-tap", { numberOfInputs: 1, numberOfOutputs: 1 });
    // Route through a muted gain to the destination so every browser keeps
    // pulling audio through the worklet, without playing the mic back.
    const mute = ctx.createGain();
    mute.gain.value = 0;
    src.connect(node).connect(mute).connect(ctx.destination);
    if (ctx.state === "suspended") await ctx.resume();
    return new MicCapture(ctx, media, node, maxSeconds);
  }

  private push(chunk: Float32Array) {
    this.chunks.push(chunk);
    this.length += chunk.length;
    while (this.length - this.chunks[0].length >= this.maxSamples) {
      this.length -= this.chunks.shift()!.length;
    }
  }

  get seconds(): number {
    return this.length / this.sampleRate;
  }

  /** The most recent audio, at the context's sample rate. */
  snapshot(): Float32Array {
    const out = new Float32Array(this.length);
    let o = 0;
    for (const c of this.chunks) {
      out.set(c, o);
      o += c.length;
    }
    return out;
  }

  /** Root-mean-square level of the latest ~100 ms, for the level meter. */
  level(): number {
    let sum = 0;
    let n = 0;
    for (let i = this.chunks.length - 1; i >= 0 && n < this.sampleRate / 10; i--) {
      for (const v of this.chunks[i]) sum += v * v;
      n += this.chunks[i].length;
    }
    return n ? Math.sqrt(sum / n) : 0;
  }

  async stop(): Promise<void> {
    this.node.port.onmessage = null;
    this.node.disconnect();
    this.stream.getTracks().forEach((t) => t.stop());
    await this.ctx.close();
  }
}
