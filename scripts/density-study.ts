// How hash density trades index size against accuracy.
//
//   node scripts/density-study.ts --tracks 1000 --queries 200
//
// Builds a separate index for each (peaks per window, fan-out) setting on
// the first --tracks tracks of the main index, and queries the same noisy
// excerpts against each. Negatives come from the held-out tracks, which are
// free of duplicates of indexed tracks. Run after build-fma-index.ts.
// Writes study/density.json.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { parseArgs } from "node:util";
import { SongId } from "../web/src/core/songid.ts";
import { mulberry32 } from "../web/src/core/synth.ts";
import { mapLimit } from "./lib/audio.ts";
import { loadPcm } from "./lib/pcm.ts";
import { degrade } from "./lib/noise.ts";
import { eligibleTracks } from "./lib/fma.ts";

const { values: args } = parseArgs({
  options: {
    fma: { type: "string", default: "data/fma" },
    tracks: { type: "string", default: "1000" },
    queries: { type: "string", default: "200" },
    negatives: { type: "string", default: "200" },
  },
});

const SETTINGS = [
  { maxInWindow: 8, fanout: 3 },
  { maxInWindow: 10, fanout: 4 },
  { maxInWindow: 12, fanout: 4 },
  { maxInWindow: 14, fanout: 5 },
  { maxInWindow: 18, fanout: 6 },
];

const wasm = await readFile(new URL("../web/public/songid.wasm", import.meta.url));
const indexedTracks = JSON.parse(await readFile("web/public/data/tracks.json", "utf8")) as { id: number; artist: string }[];
const indexed = indexedTracks.map((t) => t.id);
const artistOf = new Map((await eligibleTracks(args.fma!)).eligible.map((t) => [t.id, t.artist.toLowerCase().trim()]));
const holdout = JSON.parse(await readFile("data/holdout.json", "utf8")) as number[];
const nT = Math.min(Number(args.tracks), indexed.length);
const nQ = Number(args.queries);
const nN = Math.min(Number(args.negatives), holdout.length);
const sr = 11025;
const ids = [...indexed.slice(0, nT), ...holdout.slice(0, nN)];
const pcm = await mapLimit(ids, 4, (id) => loadPcm(args.fma!, id, sr).catch(() => new Float32Array()));
const rand = mulberry32(5);
type Q = { truth: number; x: Float32Array; cond: string };
const queries: Q[] = [];
for (let q = 0; q < nQ; q++) {
  const k = Math.floor(rand() * nT);
  const src = pcm[k];
  if (src.length < 6 * sr) continue;
  const start = Math.floor(rand() * (src.length - 5 * sr));
  const clip = src.slice(start, start + 5 * sr);
  for (const [cond, snr] of [["pink 0 dB", 0], ["pink -5 dB", -5], ["phone 5 dB", 5]] as const) {
    queries.push({ truth: k, cond, x: degrade(clip, cond.startsWith("phone") ? "phone" : "pink", snr, (rand() * 1e9) | 0, sr) });
  }
}
const negs: { x: Float32Array; artist: string }[] = [];
for (let i = nT; i < nT + nN; i++) {
  const src = pcm[i];
  if (src.length < 6 * sr) continue;
  const start = Math.floor(rand() * (src.length - 5 * sr));
  negs.push({ x: src.slice(start, start + 5 * sr), artist: artistOf.get(ids[i]) ?? "" });
}

const rows = [];
for (const setting of SETTINGS) {
  const s = await SongId.load(wasm);
  s.setFingerprintParams(setting);
  s.builderReset();
  let hashes = 0;
  let seconds = 0;
  for (let k = 0; k < nT; k++) {
    if (pcm[k].length === 0) continue;
    s.fingerprint(pcm[k], 1);
    hashes += s.builderAdd(k);
    seconds += pcm[k].length / sr;
  }
  const bytes = s.builderFinish();
  // Pick the score threshold from negatives: one above the best score any
  // held-out excerpt reaches while also leading its runner-up 2 to 1.
  // Hits on a track by the same artist are skipped: they are mostly other
  // versions (remix, edit, instrumental) of the same recording.
  let negMax = 0;
  for (const { x, artist } of negs) {
    s.fingerprint(x, 4);
    const r = s.match()!;
    if (r.track >= 0 && r.track < nT && indexedTracks[r.track].artist.toLowerCase().trim() === artist) continue;
    if (r.score >= 2 * Math.max(1, r.secondScore)) negMax = Math.max(negMax, r.score);
  }
  const minScore = Math.max(negMax + 1, 6);
  const byCond: Record<string, { top1: number; accepted: number; n: number }> = {};
  let ms = 0;
  for (const q of queries) {
    const t0 = performance.now();
    s.fingerprint(q.x, 4);
    const r = s.match()!;
    ms += performance.now() - t0;
    const c = (byCond[q.cond] ??= { top1: 0, accepted: 0, n: 0 });
    c.n++;
    if (r.track === q.truth) {
      c.top1++;
      if (r.score >= minScore && r.score >= 2 * Math.max(1, r.secondScore)) c.accepted++;
    }
  }
  const row = {
    ...setting,
    hashesPerSecond: +(hashes / seconds).toFixed(1),
    bytesPerTrack: Math.round(bytes.byteLength / nT),
    projectedMBFor4000: +((bytes.byteLength / nT) * 4000 / 1e6).toFixed(1),
    minScore,
    msPerQuery: +(ms / queries.length).toFixed(1),
    results: Object.fromEntries(Object.entries(byCond).map(([k, v]) => [k, { top1: +(v.top1 / v.n).toFixed(3), accepted: +(v.accepted / v.n).toFixed(3) }])),
  };
  console.log(JSON.stringify(row));
  rows.push(row);
}
await mkdir("study", { recursive: true });
await writeFile("study/density.json", JSON.stringify({ tracks: nT, queries: nQ, negatives: negs.length, rows }, null, 2) + "\n");
