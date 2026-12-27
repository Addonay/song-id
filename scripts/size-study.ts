// Index size against accuracy, including asymmetric settings where the
// index keeps few, strong peaks and queries extract more of them.
//
//   node scripts/size-study.ts --tracks 1000 --queries 200 --negatives 300
//
// Writes study/size.json.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { parseArgs } from "node:util";
import { SongId } from "../src/lib/core/songid.ts";
import { mulberry32 } from "../src/lib/core/synth.ts";
import { mapLimit } from "./lib/audio.ts";
import { loadPcm } from "./lib/pcm.ts";
import { degrade } from "./lib/noise.ts";
import { eligibleTracks } from "./lib/fma.ts";
import { readTracks } from "./lib/index-files.ts";

const { values: args } = parseArgs({
  options: {
    fma: { type: "string", default: "data/fma" },
    tracks: { type: "string", default: "1000" },
    queries: { type: "string", default: "200" },
    negatives: { type: "string", default: "300" },
    only: { type: "string", default: "" },
  },
});

type P = { maxInWindow: number; fanout: number };
const SETTINGS: { name: string; index: P; query: P; fmin?: number }[] = [
  { name: "idx 6/2, q 14/8, from 150 Hz", index: { maxInWindow: 6, fanout: 2 }, query: { maxInWindow: 14, fanout: 8 }, fmin: 14 },
  { name: "idx 6/2, q 14/8, from 260 Hz", index: { maxInWindow: 6, fanout: 2 }, query: { maxInWindow: 14, fanout: 8 }, fmin: 24 },
  { name: "current 10/4", index: { maxInWindow: 10, fanout: 4 }, query: { maxInWindow: 10, fanout: 4 } },
  { name: "8/3", index: { maxInWindow: 8, fanout: 3 }, query: { maxInWindow: 8, fanout: 3 } },
  { name: "idx 8/3, q 14/8", index: { maxInWindow: 8, fanout: 3 }, query: { maxInWindow: 14, fanout: 8 } },
  { name: "idx 6/3, q 14/8", index: { maxInWindow: 6, fanout: 3 }, query: { maxInWindow: 14, fanout: 8 } },
  { name: "idx 6/2, q 14/8", index: { maxInWindow: 6, fanout: 2 }, query: { maxInWindow: 14, fanout: 8 } },
  { name: "idx 5/2, q 12/8", index: { maxInWindow: 5, fanout: 2 }, query: { maxInWindow: 12, fanout: 8 } },
  { name: "idx 4/2, q 12/8", index: { maxInWindow: 4, fanout: 2 }, query: { maxInWindow: 12, fanout: 8 } },
];

const wasm = await readFile(new URL("../static/songid.wasm", import.meta.url));
const indexedTracks = await readTracks();
const holdout = JSON.parse(await readFile("data/holdout.json", "utf8")) as number[];
const artistOf = new Map((await eligibleTracks(args.fma!)).eligible.map((t) => [t.id, t.artist.toLowerCase().trim()]));
const nT = Math.min(Number(args.tracks), indexedTracks.length);
const nN = Math.min(Number(args.negatives), holdout.length);
const sr = 11025;
const ids = [...indexedTracks.slice(0, nT).map((t) => t.id), ...holdout.slice(0, nN)];
const pcm = await mapLimit(ids, 4, (id) => loadPcm(args.fma!, id, sr).catch(() => new Float32Array()));
const rand = mulberry32(5);
const queries: { truth: number; x: Float32Array; cond: string }[] = [];
for (let q = 0; q < Number(args.queries); q++) {
  const k = Math.floor(rand() * nT);
  const src = pcm[k];
  if (src.length < 6 * sr) continue;
  const start = Math.floor(rand() * (src.length - 5 * sr));
  const clip = src.slice(start, start + 5 * sr);
  for (const [cond, snr] of [["clean", Infinity], ["pink 5 dB", 5], ["pink 0 dB", 0], ["pink -5 dB", -5], ["phone 5 dB", 5]] as const) {
    const x = cond === "clean" ? clip : degrade(clip, cond.startsWith("phone") ? "phone" : "pink", snr, (rand() * 1e9) | 0, sr);
    queries.push({ truth: k, cond, x });
  }
}
const negs: { x: Float32Array; artist: string }[] = [];
for (let i = nT; i < nT + nN; i++) {
  const src = pcm[i];
  if (src.length < 6 * sr) continue;
  for (const len of [5, 10]) {
    const start = Math.floor(rand() * (src.length - len * sr));
    negs.push({ x: src.slice(start, start + len * sr), artist: artistOf.get(ids[i]) ?? "" });
  }
}

const rows = [];
for (const setting of SETTINGS) {
  if (args.only && !setting.name.includes(args.only)) continue;
  const s = await SongId.load(wasm);
  s.setMinBin(setting.fmin ?? 4);
  s.setFingerprintParams(setting.index);
  s.builderReset();
  let hashes = 0, seconds = 0;
  for (let k = 0; k < nT; k++) {
    if (pcm[k].length === 0) continue;
    s.fingerprint(pcm[k], 1);
    hashes += s.builderAdd(k);
    seconds += pcm[k].length / sr;
  }
  const bytes = s.builderFinish();
  s.setFingerprintParams(setting.query);
  // Threshold: smallest score that, with a 2.5x lead, no unrelated negative reaches.
  let negMax = 0;
  for (const { x, artist } of negs) {
    s.fingerprint(x, 4);
    const r = s.match()!;
    if (r.track >= 0 && indexedTracks[r.track].artist.toLowerCase().trim() === artist) continue;
    if (r.score >= 2.5 * Math.max(1, r.secondScore)) negMax = Math.max(negMax, r.score);
  }
  const minScore = Math.max(negMax + 1, 6);
  const byCond: Record<string, { top1: number; acc: number; n: number }> = {};
  let ms = 0;
  for (const q of queries) {
    const t0 = performance.now();
    s.fingerprint(q.x, 4);
    const r = s.match()!;
    ms += performance.now() - t0;
    const c = (byCond[q.cond] ??= { top1: 0, acc: 0, n: 0 });
    c.n++;
    if (r.track === q.truth) {
      c.top1++;
      if (r.score >= minScore && r.score >= 2.5 * Math.max(1, r.secondScore)) c.acc++;
    }
  }
  const row = {
    name: setting.name,
    index: setting.index,
    query: setting.query,
    hashesPerSecond: +(hashes / seconds).toFixed(1),
    mbFor4000: +((bytes.byteLength / nT) * 4000 / 1e6).toFixed(2),
    gzipMbFor4000: +((gzipSync(bytes, { level: 9 }).byteLength / nT) * 4000 / 1e6).toFixed(2),
    minScore,
    msPerQuery: +(ms / queries.length).toFixed(1),
    accepted: Object.fromEntries(Object.entries(byCond).map(([k, v]) => [k, +(v.acc / v.n).toFixed(3)])),
    top1: Object.fromEntries(Object.entries(byCond).map(([k, v]) => [k, +(v.top1 / v.n).toFixed(3)])),
  };
  console.log(JSON.stringify(row));
  rows.push(row);
}
await mkdir("study", { recursive: true });
await writeFile(args.only ? `study/size-${args.only.replace(/\W+/g, "-")}.json` : "study/size.json", JSON.stringify({ tracks: nT, queries: Number(args.queries), negatives: negs.length, rows }, null, 2) + "\n");
