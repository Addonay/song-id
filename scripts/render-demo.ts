// Renders docs/demo.gif: an animation of one real recognition, drawn from
// the engine's actual output (spectrogram, peaks, hashes, matched pairs and
// offset votes) on a noisy excerpt of an indexed track.
//
//   node scripts/render-demo.ts --track 12 --start 9 --snr 5

import { readFile, mkdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import { parseArgs } from "node:util";
import { SongId, isConfident } from "../web/src/core/songid.ts";
import { decodeAudio } from "./lib/audio.ts";
import { audioPath } from "./lib/fma.ts";
import { degrade } from "./lib/noise.ts";

const { values: args } = parseArgs({
  options: {
    fma: { type: "string", default: "data/fma" },
    track: { type: "string", default: "0" },
    start: { type: "string", default: "8" },
    seconds: { type: "string", default: "8" },
    snr: { type: "string", default: "5" },
    out: { type: "string", default: "docs/demo.gif" },
  },
});

const s = await SongId.load(await readFile("web/public/songid.wasm"));
s.loadIndex(new Uint8Array(await readFile("web/public/data/index.sgid")));
const tracks = JSON.parse(await readFile("web/public/data/tracks.json", "utf8"));
const info = tracks[Number(args.track)];
const sr = s.sampleRate;
const full = await decodeAudio(audioPath(args.fma!, info.id), sr);
const start = Math.floor(Number(args.start) * sr) + 211; // not frame-aligned on purpose
const clip = full.slice(start, start + Math.floor(Number(args.seconds) * sr));
const x = degrade(clip, "pink", Number(args.snr), 42, sr);
s.fingerprint(x, 4);
const r = s.match()!;
if (!isConfident(r) || r.track !== Number(args.track)) throw new Error(`demo clip not recognised: ${JSON.stringify(r)}`);
const spec = s.spectrogram();
const peaks = s.peaks();
const hashes = s.hashes();
const matched = s.matchedHashes();
const best = s.trackOffsets(r.track);
const second = r.secondTrack >= 0 ? s.trackOffsets(r.secondTrack) : new Int32Array();

// ---- tiny rasteriser ------------------------------------------------------
const W = 960, H = 540, FPS = 15;
const img = new Uint8Array(W * H * 3);
type RGB = [number, number, number];
const BG: RGB = [7, 7, 13], PANEL: RGB = [16, 16, 26], ACCENT: RGB = [94, 234, 212], GREY: RGB = [150, 150, 175];
function px(x: number, y: number, c: RGB, a = 1) {
  x |= 0; y |= 0;
  if (x < 0 || y < 0 || x >= W || y >= H) return;
  const i = 3 * (y * W + x);
  img[i] = img[i] * (1 - a) + c[0] * a;
  img[i + 1] = img[i + 1] * (1 - a) + c[1] * a;
  img[i + 2] = img[i + 2] * (1 - a) + c[2] * a;
}
function rect(x0: number, y0: number, w: number, h: number, c: RGB, a = 1) {
  for (let y = Math.max(0, y0 | 0); y < Math.min(H, (y0 + h) | 0); y++) for (let x = Math.max(0, x0 | 0); x < Math.min(W, (x0 + w) | 0); x++) px(x, y, c, a);
}
function disc(cx: number, cy: number, r: number, c: RGB, a = 1) {
  for (let y = Math.floor(cy - r - 1); y <= cy + r + 1; y++)
    for (let x = Math.floor(cx - r - 1); x <= cx + r + 1; x++) {
      const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
      if (d <= r + 0.5) px(x, y, c, a * Math.min(1, r + 0.5 - d));
    }
}
function line(x0: number, y0: number, x1: number, y1: number, c: RGB, a = 1) {
  const n = Math.ceil(Math.hypot(x1 - x0, y1 - y0) * 2);
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    disc(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t, 0.7, c, a * 0.6);
  }
}
const STOPS: RGB[] = [[8, 8, 20], [40, 16, 72], [102, 24, 110], [170, 50, 100], [232, 105, 70], [252, 200, 110], [252, 253, 191]];
function cmap(v: number): RGB {
  const x = Math.max(0, Math.min(1, v)) * (STOPS.length - 1);
  const k = Math.min(STOPS.length - 2, Math.floor(x));
  const f = x - k;
  return [0, 1, 2].map((c) => STOPS[k][c] + (STOPS[k + 1][c] - STOPS[k][c]) * f) as RGB;
}

// Layout.
const SX = 40, SY = 92, SW = 880, SH = 270, MAXBIN = 465;
const HX = 500, HY = 396, HW = 420, HH = 118;
const fx = (t: number) => SX + ((t + 0.5) / spec.frames) * SW;
const fy = (f: number) => SY + SH - ((f + 0.5) / MAXBIN) * SH;
let dbMax = -Infinity;
for (const v of spec.data) dbMax = Math.max(dbMax, v);

function drawFrame(reveal: number, pairAlpha: number, matchAlpha: number, histGrow: number) {
  for (let i = 0; i < W * H; i++) { img[3 * i] = BG[0]; img[3 * i + 1] = BG[1]; img[3 * i + 2] = BG[2]; }
  rect(SX - 10, SY - 10, SW + 20, SH + 20, PANEL);
  rect(HX - 10, HY - 10, HW + 20, HH + 20, PANEL);
  const shown = Math.floor(reveal * spec.frames);
  for (let yy = 0; yy < SH; yy++) {
    const f = Math.floor(((SH - 1 - yy) / SH) * MAXBIN);
    for (let xx = 0; xx < SW; xx++) {
      const t = Math.floor((xx / SW) * spec.frames);
      if (t >= shown) break;
      const v = spec.data[t * spec.bins + f];
      px(SX + xx, SY + yy, cmap((v - (dbMax - 65)) / 65), 0.85);
    }
  }
  if (pairAlpha > 0) {
    for (let i = 0; i < hashes.primary; i++) {
      const a = peaks[hashes.data[4 * i + 2]], b = peaks[hashes.data[4 * i + 3]];
      line(fx(a.t), fy(a.f), fx(b.t), fy(b.f), GREY, 0.25 * pairAlpha);
    }
  }
  const hit = new Set<number>();
  if (matchAlpha > 0) {
    for (const qi of matched) {
      if (qi >= hashes.primary) continue;
      const ai = hashes.data[4 * qi + 2], bi = hashes.data[4 * qi + 3];
      hit.add(ai).add(bi);
      const a = peaks[ai], b = peaks[bi];
      line(fx(a.t), fy(a.f), fx(b.t), fy(b.f), ACCENT, matchAlpha);
    }
  }
  peaks.forEach((p, i) => {
    if (p.t >= shown || p.f >= MAXBIN) return;
    const on = hit.has(i) && matchAlpha > 0;
    disc(fx(p.t), fy(p.f), on ? 2.8 : 1.8, on ? ACCENT : [255, 255, 255], on ? 1 : 0.8);
  });
  if (histGrow > 0) {
    const all = [...best, ...second];
    const lo = Math.min(...all) - 2, hi = Math.max(...all) + 2;
    const n = hi - lo + 1;
    const cb = new Uint32Array(n), cs = new Uint32Array(n);
    for (const v of best) cb[v - lo]++;
    for (const v of second) cs[v - lo]++;
    const max = Math.max(...cb, ...cs, 1);
    const bw = HW / n;
    for (let i = 0; i < n; i++) {
      if (cs[i]) { const h = (cs[i] / max) * HH * histGrow; rect(HX + i * bw, HY + HH - h, Math.max(1, bw), h, GREY, 0.7); }
      if (cb[i]) { const h = (cb[i] / max) * HH * histGrow; rect(HX + i * bw, HY + HH - h, Math.max(1, bw), h, ACCENT); }
    }
  }
}

// ---- timeline -------------------------------------------------------------
const phases = { listen: 4, pairs: 1.2, match: 1.5, hold: 3.5 };
const total = phases.listen + phases.pairs + phases.match + phases.hold;
const nFrames = Math.round(total * FPS);
await mkdir("docs", { recursive: true });

const font = "/usr/share/fonts/opentype/inter/Inter-Regular.otf";
const bold = "/usr/share/fonts/opentype/inter/Inter-SemiBold.otf";
const esc = (t: string) => t.replace(/\\/g, "\\\\").replace(/'/g, "\u2019").replace(/:/g, "\\:").replace(/%/g, "\\%").replace(/,/g, "\\,");
const T1 = phases.listen, T2 = T1 + phases.pairs, T3 = T2 + phases.match;
const secs = (x.length / sr).toFixed(0);
const text = [
  { t: "song-id", x: 40, y: 26, size: 28, f: bold, c: "white" },
  { t: `${secs} s excerpt with pink noise at ${args.snr} dB SNR, frames deliberately misaligned`, x: 175, y: 36, size: 15, f: font, c: "0x9a9ab0" },
  { t: "Listening: spectrogram and constellation peaks", x: 40, y: 400, size: 17, f: font, c: "white", from: 0, to: T1 },
  { t: `Pairing peaks into ${hashes.count} hashes (4 sub-hop passes)`, x: 40, y: 400, size: 17, f: font, c: "white", from: T1, to: T2 },
  { t: "Looking up hashes and voting on time offsets", x: 40, y: 400, size: 17, f: font, c: "white", from: T2, to: T3 },
  { t: info.title.slice(0, 34), x: 40, y: 396, size: 26, f: bold, c: "0x5eead4", from: T3, to: total + 1 },
  { t: info.artist.slice(0, 40), x: 40, y: 432, size: 18, f: font, c: "white", from: T3, to: total + 1 },
  { t: `${r.score} hashes agree at one offset, runner-up ${r.secondScore}`, x: 40, y: 466, size: 15, f: font, c: "0x9a9ab0", from: T3, to: total + 1 },
  { t: `${info.licence} via the Free Music Archive`, x: 40, y: 490, size: 13, f: font, c: "0x9a9ab0", from: T3, to: total + 1 },
  { t: "offset votes: match (teal) vs runner-up (grey)", x: 500, y: 520, size: 12, f: font, c: "0x9a9ab0", from: T2, to: total + 1 },
];
const draw = text
  .map((d) => {
    const en = d.from !== undefined ? `:enable='between(t\\,${d.from}\\,${d.to})'` : "";
    return `drawtext=fontfile=${d.f}:text='${esc(d.t)}':x=${d.x}:y=${d.y}:fontsize=${d.size}:fontcolor=${d.c}${en}`;
  })
  .join(",");
const ff = spawn("ffmpeg", [
  "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", `${W}x${H}`, "-r", String(FPS), "-i", "-",
  "-filter_complex", `${draw},split[a][b];[a]palettegen=max_colors=128:stats_mode=full[p];[b][p]paletteuse=dither=sierra2_4a`,
  "-loop", "0", args.out!,
], { stdio: ["pipe", "inherit", "inherit"] });
const ease = (v: number) => (v <= 0 ? 0 : v >= 1 ? 1 : v * v * (3 - 2 * v));
for (let i = 0; i < nFrames; i++) {
  const t = i / FPS;
  drawFrame(ease(t / T1), ease((t - T1) / phases.pairs) * (t < T2 + 0.6 ? 1 : 0.4), ease((t - T2) / 0.6), ease((t - T2) / phases.match));
  if (!ff.stdin.write(img)) await new Promise((res) => ff.stdin.once("drain", res));
}
ff.stdin.end();
await new Promise((res, rej) => ff.on("close", (c) => (c === 0 ? res(null) : rej(new Error(`ffmpeg ${c}`)))));
console.log(`wrote ${args.out}: ${info.title} by ${info.artist}, score ${r.score} vs ${r.secondScore}`);
