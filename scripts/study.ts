// Accuracy-versus-noise study.
//
//   node scripts/study.ts --queries 300
//
// Positives: random excerpts of indexed tracks, degraded with white noise,
// pink noise, or a simulated phone speaker plus pink noise, across SNRs and
// query lengths. Negatives: excerpts of held-out tracks that are not in
// the index, used to pick the acceptance threshold and measure false
// positives. Writes study/results.json, study/*.svg and STUDY.md.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { parseArgs } from "node:util";
import { SongId, type MatchResult } from "../web/src/core/songid.ts";
import { mulberry32 } from "../web/src/core/synth.ts";
import { decodeAudio, mapLimit } from "./lib/audio.ts";
import { audioPath, eligibleTracks } from "./lib/fma.ts";
import { loadPcm } from "./lib/pcm.ts";
import { degrade, type Condition } from "./lib/noise.ts";
import { lineChart } from "./lib/svg.ts";

const { values: args } = parseArgs({
  options: {
    fma: { type: "string", default: "data/fma" },
    queries: { type: "string", default: "300" },
    negatives: { type: "string", default: "500" },
    seed: { type: "string", default: "7" },
  },
});

const wasm = await readFile(new URL("../web/public/songid.wasm", import.meta.url));
const s = await SongId.load(wasm);
const indexBytes = new Uint8Array(await readFile("web/public/data/index.sgid"));
s.loadIndex(indexBytes);
const tracks = JSON.parse(await readFile("web/public/data/tracks.json", "utf8")) as { id: number; artist: string; title: string }[];
const holdout = JSON.parse(await readFile("data/holdout.json", "utf8")) as number[];
const manifest = JSON.parse(await readFile("web/public/data/manifest.json", "utf8"));
const sr = s.sampleRate;
const rand = mulberry32(Number(args.seed));

const SNRS = [-15, -10, -5, 0, 5, 10, 15, 20, Infinity];
const LENGTHS = [3, 5, 10];
const CONDITIONS: Condition[] = ["white", "pink", "phone"];

interface Trial {
  cond: Condition | "clean";
  snr: number;
  len: number;
  shifts: number;
  truth: number; // track number, or -1 for negatives
  sameArtist?: boolean; // negatives: best match is by the query track's artist
  track: number;
  score: number;
  second: number;
  ms: number;
}

function query(x: Float32Array, shifts: number): { r: MatchResult; ms: number } {
  const t0 = performance.now();
  s.fingerprint(x, shifts);
  const r = s.match()!;
  return { r, ms: performance.now() - t0 };
}

function excerpt(pcm: Float32Array, len: number): Float32Array {
  const n = Math.floor(len * sr);
  const start = Math.floor(rand() * Math.max(1, pcm.length - n));
  return pcm.slice(start, start + n);
}

async function decodeMany(ids: number[]): Promise<(Float32Array | null)[]> {
  return mapLimit(ids, 4, (id) => loadPcm(args.fma!, id, sr).catch(() => decodeAudio(audioPath(args.fma!, id), sr).catch(() => null)));
}

// Artist names for held-out tracks: a "false positive" on another track by
// the same artist is usually a remix, edit or instrumental of the same
// recording, which FMA lists under a separate id.
const artistOf = new Map((await eligibleTracks(args.fma!)).eligible.map((t) => [t.id, t.artist.toLowerCase()]));
const norm = (a: string) => a.toLowerCase().trim();

const trials: Trial[] = [];

// ---- positives ----------------------------------------------------------
const nq = Math.min(Number(args.queries), tracks.length);
const picks: number[] = [];
const used = new Set<number>();
while (picks.length < nq) {
  const k = Math.floor(rand() * tracks.length);
  if (!used.has(k)) {
    used.add(k);
    picks.push(k);
  }
}
console.log(`positives: ${nq} indexed tracks`);
const t0 = performance.now();
for (let b = 0; b < picks.length; b += 16) {
  const batch = picks.slice(b, b + 16);
  const pcms = await decodeMany(batch.map((k) => tracks[k].id));
  batch.forEach((k, j) => {
    const pcm = pcms[j];
    if (!pcm) return;
    for (const len of LENGTHS) {
      const clip = excerpt(pcm, len);
      for (const cond of CONDITIONS) {
        for (const snr of SNRS) {
          if (!Number.isFinite(snr) && cond !== "phone") continue; // clean is shared
          const x = degrade(clip, cond, snr, (rand() * 1e9) | 0, sr);
          const { r, ms } = query(x, 4);
          trials.push({ cond, snr, len, shifts: 4, truth: k, track: r.track, score: r.score, second: r.secondScore, ms });
        }
      }
      const { r, ms } = query(clip, 4);
      trials.push({ cond: "clean", snr: Infinity, len, shifts: 4, truth: k, track: r.track, score: r.score, second: r.secondScore, ms });
      // Ablation: one pass versus four sub-hop passes.
      for (const snr of [Infinity, 5, 0]) {
        const x = Number.isFinite(snr) ? degrade(clip, "pink", snr, (rand() * 1e9) | 0, sr) : clip;
        const q1 = query(x, 1);
        trials.push({ cond: Number.isFinite(snr) ? "pink" : "clean", snr, len, shifts: 1, truth: k, track: q1.r.track, score: q1.r.score, second: q1.r.secondScore, ms: q1.ms });
      }
    }
  });
  process.stdout.write(`\r${Math.min(b + 16, picks.length)}/${picks.length} tracks, ${trials.length} queries, ${((performance.now() - t0) / 1000).toFixed(0)} s`);
}
process.stdout.write("\n");

// ---- negatives ----------------------------------------------------------
const negIds = holdout.slice(0, Number(args.negatives));
console.log(`negatives: ${negIds.length} held-out tracks`);
for (let b = 0; b < negIds.length; b += 16) {
  const ids = negIds.slice(b, b + 16);
  const pcms = await decodeMany(ids);
  for (const [j, pcm] of pcms.entries()) {
    if (!pcm) continue;
    const artist = artistOf.get(ids[j]) ?? "";
    for (const len of LENGTHS) {
      const clip = excerpt(pcm, len);
      for (const [cond, snr] of [["clean", Infinity], ["pink", 5], ["phone", 10]] as const) {
        const x = cond === "clean" ? clip : degrade(clip, cond, snr, (rand() * 1e9) | 0, sr);
        const { r, ms } = query(x, 4);
        const sameArtist = r.track >= 0 && artist !== "" && norm(tracks[r.track].artist) === artist;
        trials.push({ cond, snr, len, shifts: 4, truth: -1, sameArtist, track: r.track, score: r.score, second: r.secondScore, ms });
      }
    }
  }
  process.stdout.write(`\r${Math.min(b + 16, negIds.length)}/${negIds.length}`);
}
process.stdout.write("\n");

// ---- choose the acceptance rule -----------------------------------------
const allNegatives = trials.filter((t) => t.truth < 0);
// Threshold on unrelated audio; same-artist hits are reported separately.
const negatives = allNegatives.filter((t) => !t.sameArtist);
const sameArtistNeg = allNegatives.filter((t) => t.sameArtist);
const accepts = (t: Trial, minScore: number, minRatio: number) => t.score >= minScore && t.score >= minRatio * Math.max(1, t.second);
const candidates: { minScore: number; minRatio: number; fp: number; tp: number }[] = [];
const tuning = trials.filter((t) => t.truth >= 0 && t.shifts === 4 && t.len === 5 && t.cond === "pink" && t.snr === 0);
for (const minScore of [6, 8, 10, 12, 14, 16, 20]) {
  for (const minRatio of [1.5, 2, 2.5, 3, 4]) {
    const fp = negatives.filter((t) => accepts(t, minScore, minRatio)).length;
    const tp = tuning.filter((t) => accepts(t, minScore, minRatio) && t.track === t.truth).length;
    candidates.push({ minScore, minRatio, fp, tp });
  }
}
// Zero false positives on held-out audio, then the most true positives,
// then the stricter rule (larger safety margin) on ties.
const rule = candidates
  .filter((c) => c.fp === 0)
  .sort((a, b) => b.tp - a.tp || b.minScore - a.minScore || b.minRatio - a.minRatio)[0];
console.log("rule", rule);

const correct = (t: Trial) => t.track === t.truth && accepts(t, rule.minScore, rule.minRatio);
const rate = (xs: Trial[], f: (t: Trial) => boolean) => (xs.length ? xs.filter(f).length / xs.length : NaN);

// ---- tables and charts ----------------------------------------------------
const pos = trials.filter((t) => t.truth >= 0 && t.shifts === 4);
const accuracy: Record<string, Record<string, Record<string, number>>> = {};
for (const cond of CONDITIONS) {
  accuracy[cond] = {};
  for (const len of LENGTHS) {
    accuracy[cond][len] = {};
    for (const snr of SNRS) {
      const xs = Number.isFinite(snr)
        ? pos.filter((t) => t.cond === cond && t.len === len && t.snr === snr)
        : pos.filter((t) => (cond === "phone" ? t.cond === "phone" && !Number.isFinite(t.snr) : t.cond === "clean") && t.len === len);
      accuracy[cond][len][String(snr)] = rate(xs, correct);
    }
  }
}

const ablation: Record<string, Record<string, number>> = {};
for (const shifts of [1, 4]) {
  ablation[shifts] = {};
  for (const snr of [Infinity, 5, 0]) {
    for (const len of LENGTHS) {
      const xs = trials.filter(
        (t) => t.truth >= 0 && t.shifts === shifts && t.len === len && t.snr === snr && (Number.isFinite(snr) ? t.cond === "pink" : t.cond === "clean"),
      );
      ablation[shifts][`${Number.isFinite(snr) ? snr + " dB" : "clean"}, ${len} s`] = rate(xs, correct);
    }
  }
}

const fpRate = rate(negatives, (t) => accepts(t, rule.minScore, rule.minRatio));
const top1Wrong = rate(pos, (t) => accepts(t, rule.minScore, rule.minRatio) && t.track !== t.truth);
const msAll = pos.map((t) => t.ms).sort((a, b) => a - b);
const msByLen = Object.fromEntries(
  LENGTHS.map((len) => {
    const xs = pos.filter((t) => t.len === len).map((t) => t.ms).sort((a, b) => a - b);
    return [len, { median: xs[xs.length >> 1], p95: xs[Math.floor(xs.length * 0.95)] }];
  }),
);
const negScores = negatives.map((t) => t.score).sort((a, b) => a - b);
const negRatios = negatives.map((t) => t.score / Math.max(1, t.second)).sort((a, b) => a - b);

await mkdir("study", { recursive: true });
const results = {
  generated: new Date().toISOString(),
  index: manifest,
  positivesPerCell: nq,
  negativeQueries: allNegatives.length,
  sameArtistNegativeQueries: sameArtistNeg.length,
  sameArtistAccepted: sameArtistNeg.filter((t) => accepts(t, rule.minScore, rule.minRatio)).length,
  rule,
  ruleCandidates: candidates,
  falsePositiveRate: fpRate,
  wrongTrackAcceptedRate: top1Wrong,
  negativeScore: { median: negScores[negScores.length >> 1], p99: negScores[Math.floor(negScores.length * 0.99)], max: negScores[negScores.length - 1] },
  negativeRatio: { median: +negRatios[negRatios.length >> 1].toFixed(2), p99: +negRatios[Math.floor(negRatios.length * 0.99)].toFixed(2), max: +negRatios[negRatios.length - 1].toFixed(2) },
  positiveScoreCleanByLength: Object.fromEntries(LENGTHS.map((len) => {
    const xs = pos.filter((t) => t.cond === "clean" && t.len === len && t.track === t.truth).map((t) => t.score).sort((a, b) => a - b);
    return [len, { median: xs[xs.length >> 1], p05: xs[Math.floor(xs.length * 0.05)] }];
  })),
  accuracy,
  ablation,
  timingMs: { median: msAll[msAll.length >> 1], p95: msAll[Math.floor(msAll.length * 0.95)], byLength: msByLen },
};
await writeFile("study/results.json", JSON.stringify(results, (_, v) => (v === Infinity ? "clean" : v), 2) + "\n");

const xLabels = SNRS.map((v) => (Number.isFinite(v) ? String(v) : "clean"));
const titles: Record<Condition, string> = {
  white: "White noise",
  pink: "Pink noise",
  phone: "Phone speaker + pink noise",
};
for (const cond of CONDITIONS) {
  const svg = lineChart({
    title: titles[cond],
    xLabels,
    xTitle: "signal-to-noise ratio (dB)",
    yTitle: "accepted and correct (%)",
    series: LENGTHS.map((len) => ({ name: `${len} s query`, values: SNRS.map((snr) => 100 * accuracy[cond][len][String(snr)]) })),
  });
  await writeFile(`study/accuracy-${cond}.svg`, svg);
}
console.log(JSON.stringify({ rule, fpRate, top1Wrong, accuracy, ablation, timing: results.timingMs }, (_, v) => (v === Infinity ? "clean" : v), 1));
