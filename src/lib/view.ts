// Canvas drawing: spectrogram with the constellation and matched pairs,
// and the offset histogram that makes a match visible.

import type { Peak, Spectrogram } from "./core/songid.ts";

const STOPS: [number, number, number][] = [
  [8, 8, 20],
  [40, 16, 72],
  [102, 24, 110],
  [170, 50, 100],
  [232, 105, 70],
  [252, 200, 110],
  [252, 253, 191],
];

const LUT = (() => {
  const lut = new Uint8ClampedArray(256 * 3);
  for (let i = 0; i < 256; i++) {
    const x = (i / 255) * (STOPS.length - 1);
    const k = Math.min(STOPS.length - 2, Math.floor(x));
    const f = x - k;
    for (let c = 0; c < 3; c++) lut[3 * i + c] = STOPS[k][c] + (STOPS[k + 1][c] - STOPS[k][c]) * f;
  }
  return lut;
})();

export const ACCENT = "#3352ff";

function fit(canvas: HTMLCanvasElement): { w: number; h: number; ctx: CanvasRenderingContext2D; dpr: number } {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.max(1, Math.round(canvas.clientWidth * dpr));
  const h = Math.max(1, Math.round(canvas.clientHeight * dpr));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  return { w, h, ctx: canvas.getContext("2d")!, dpr };
}

export interface SpectrogramOverlay {
  peaks: Peak[];
  /** Four u32 per hash: key, t, anchor index, target index. */
  hashes?: Uint32Array;
  primary?: number;
  matched?: Uint32Array;
  /** Highest bin to show. */
  maxBin: number;
  /** Fixed number of frames to lay out across the width (for live view). */
  windowFrames?: number;
}

const offscreen = typeof document !== "undefined" ? document.createElement("canvas") : null;

export function drawSpectrogram(canvas: HTMLCanvasElement, spec: Spectrogram, o: SpectrogramOverlay): void {
  const { w, h, ctx, dpr } = fit(canvas);
  ctx.fillStyle = "#08080f";
  ctx.fillRect(0, 0, w, h);
  if (spec.frames === 0 || !offscreen) return;

  const bins = Math.min(o.maxBin, spec.bins);
  offscreen.width = spec.frames;
  offscreen.height = bins;
  const octx = offscreen.getContext("2d")!;
  const img = octx.createImageData(spec.frames, bins);
  let max = -Infinity;
  for (let i = 0; i < spec.frames * spec.bins; i++) if (spec.data[i] > max) max = spec.data[i];
  const lo = max - 65;
  for (let t = 0; t < spec.frames; t++) {
    for (let f = 0; f < bins; f++) {
      const v = spec.data[t * spec.bins + f];
      const k = Math.max(0, Math.min(255, Math.round(((v - lo) / 65) * 255)));
      const p = 4 * ((bins - 1 - f) * spec.frames + t);
      img.data[p] = LUT[3 * k];
      img.data[p + 1] = LUT[3 * k + 1];
      img.data[p + 2] = LUT[3 * k + 2];
      img.data[p + 3] = 255;
    }
  }
  octx.putImageData(img, 0, 0);

  const frames = Math.max(o.windowFrames ?? spec.frames, spec.frames);
  const drawW = (spec.frames / frames) * w;
  ctx.imageSmoothingEnabled = true;
  ctx.globalAlpha = 0.8;
  ctx.drawImage(offscreen, 0, 0, spec.frames, bins, 0, 0, drawW, h);
  ctx.globalAlpha = 1;

  const x = (t: number) => ((t + 0.5) / frames) * w;
  const y = (f: number) => h - ((f + 0.5) / bins) * h;

  // Matched anchor-target pairs.
  const matchedPeaks = new Set<number>();
  if (o.hashes && o.matched && o.matched.length) {
    ctx.strokeStyle = "#8fa2ff";
    ctx.lineWidth = 1.25 * dpr;
    ctx.globalAlpha = 0.85;
    ctx.beginPath();
    for (const qi of o.matched) {
      if (qi >= (o.primary ?? 0)) continue;
      const a = o.hashes[4 * qi + 2];
      const b = o.hashes[4 * qi + 3];
      const pa = o.peaks[a];
      const pb = o.peaks[b];
      if (!pa || !pb) continue;
      ctx.moveTo(x(pa.t), y(pa.f));
      ctx.lineTo(x(pb.t), y(pb.f));
      matchedPeaks.add(a).add(b);
    }
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  // Constellation.
  const r = 1.7 * dpr;
  for (let i = 0; i < o.peaks.length; i++) {
    const p = o.peaks[i];
    if (p.f >= bins) continue;
    const hit = matchedPeaks.has(i);
    ctx.fillStyle = hit ? "#a9b8ff" : "rgba(255,255,255,0.7)";
    ctx.beginPath();
    ctx.arc(x(p.t), y(p.f), hit ? r * 1.6 : r, 0, Math.PI * 2);
    ctx.fill();
  }
}

export function drawHistogram(
  canvas: HTMLCanvasElement,
  best: Int32Array,
  second: Int32Array | null,
  frameSeconds: number,
): void {
  const { w, h, ctx, dpr } = fit(canvas);
  ctx.clearRect(0, 0, w, h);
  if (best.length === 0) return;
  let lo = Infinity;
  let hi = -Infinity;
  for (const arr of [best, second ?? new Int32Array()]) {
    for (const v of arr) {
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
  }
  lo -= 2;
  hi += 2;
  const n = hi - lo + 1;
  const count = (arr: Int32Array) => {
    const c = new Uint32Array(n);
    for (const v of arr) c[v - lo]++;
    return c;
  };
  const cb = count(best);
  const cs = second ? count(second) : null;
  let max = 1;
  for (const v of cb) max = Math.max(max, v);
  if (cs) for (const v of cs) max = Math.max(max, v);

  const padL = 34 * dpr;
  const padB = 22 * dpr;
  const pw = w - padL - 8 * dpr;
  const ph = h - padB - 8 * dpr;
  const bw = Math.max(1, pw / n);
  const bar = (c: Uint32Array, color: string) => {
    ctx.fillStyle = color;
    for (let i = 0; i < n; i++) {
      if (!c[i]) continue;
      const bh = (c[i] / max) * ph;
      ctx.fillRect(padL + i * bw, 8 * dpr + ph - bh, Math.max(1, bw - 0.5), bh);
    }
  };
  if (cs) bar(cs, "rgba(140,150,180,0.55)");
  bar(cb, ACCENT);

  ctx.fillStyle = "#646a7e";
  ctx.font = `${11 * dpr}px ui-sans-serif, system-ui, sans-serif`;
  ctx.textAlign = "right";
  ctx.fillText(String(max), padL - 6 * dpr, 16 * dpr);
  ctx.fillText("0", padL - 6 * dpr, 8 * dpr + ph);
  ctx.textAlign = "left";
  ctx.fillText(`${(lo * frameSeconds).toFixed(0)} s`, padL, h - 6 * dpr);
  ctx.textAlign = "right";
  ctx.fillText(`${(hi * frameSeconds).toFixed(0)} s`, w - 8 * dpr, h - 6 * dpr);
  ctx.textAlign = "center";
  ctx.fillText("offset of the clip within the track", padL + pw / 2, h - 6 * dpr);
}
