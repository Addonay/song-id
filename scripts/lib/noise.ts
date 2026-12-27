// Degradations for the study.
import { addNoise, pinkNoise, whiteNoise } from "../../src/lib/core/synth.ts";

export type Condition = "white" | "pink" | "phone";

/** Second-order band-pass (RBJ biquad) applied in place. */
function biquadBandpass(x: Float32Array, sampleRate: number, lowHz: number, highHz: number): Float32Array {
  const hp = biquad(x, sampleRate, lowHz, "highpass");
  return biquad(hp, sampleRate, highHz, "lowpass");
}

function biquad(x: Float32Array, sampleRate: number, f0: number, type: "lowpass" | "highpass"): Float32Array {
  const w0 = (2 * Math.PI * f0) / sampleRate;
  const q = Math.SQRT1_2;
  const alpha = Math.sin(w0) / (2 * q);
  const cos = Math.cos(w0);
  const b0 = type === "lowpass" ? (1 - cos) / 2 : (1 + cos) / 2;
  const b1 = type === "lowpass" ? 1 - cos : -(1 + cos);
  const b2 = b0;
  const a0 = 1 + alpha;
  const a1 = -2 * cos;
  const a2 = 1 - alpha;
  const y = new Float32Array(x.length);
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  for (let i = 0; i < x.length; i++) {
    const v = (b0 * x[i] + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2) / a0;
    x2 = x1;
    x1 = x[i];
    y2 = y1;
    y1 = v;
    y[i] = v;
  }
  return y;
}

/**
 * Degrades a clip. `snrDb` = Infinity means no added noise.
 * "phone" models a small speaker and phone mic: 250 Hz to 4 kHz band-pass,
 * soft clipping, then pink room noise.
 */
export function degrade(clip: Float32Array, cond: Condition, snrDb: number, seed: number, sampleRate: number): Float32Array {
  let x = clip;
  if (cond === "phone") {
    x = biquadBandpass(clip, sampleRate, 250, 4000);
    let peak = 0;
    for (const v of x) peak = Math.max(peak, Math.abs(v));
    const drive = peak > 0 ? 2 / peak : 1;
    x = x.map((v) => Math.tanh(v * drive) / Math.tanh(drive));
  }
  if (!Number.isFinite(snrDb)) return x;
  const noise = cond === "white" ? whiteNoise(x.length, seed) : pinkNoise(x.length, seed);
  return addNoise(x, noise, snrDb);
}
