// Out-of-sample check of the acceptance rule picked in study.ts.
//
//   node scripts/validate-negatives.ts
//
// study.ts picks the rule on 500 held-out tracks, so its false-positive
// count is measured on the same data it was tuned on. This script queries
// excerpts of a disjoint set: the fma_small tracks whose licence kept them
// out of the index. They are only analysed locally, never indexed or
// redistributed. Hits on a track by the same artist are counted apart, as
// in the study. Writes study/validation.json with every query's score, so
// the rule can be re-applied, and the rule from study/results.json applied.
// With --rescore it skips the queries and re-applies the current rule to the
// scores already in study/validation.json.

import { readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { SongId } from "../src/lib/core/songid.ts";
import { mulberry32 } from "../src/lib/core/synth.ts";
import { decodeAudio, mapLimit } from "./lib/audio.ts";
import { audioPath, eligibleTracks } from "./lib/fma.ts";
import { degrade } from "./lib/noise.ts";
import { loadShards, readTracks } from "./lib/index-files.ts";

const { values: args } = parseArgs({
  options: { fma: { type: "string", default: "data/fma" }, limit: { type: "string", default: "100000" }, rescore: { type: "boolean", default: false } },
});

type Raw = { id: number; len: number; cond: string; score: number; second: number; track: number; sameArtist: boolean };
const tracks = await readTracks();
let raw: Raw[] = [];
let poolSize: number;
if (args.rescore) {
  const prev = JSON.parse(await readFile("study/validation.json", "utf8"));
  raw = prev.raw;
  poolSize = prev.tracks;
} else {
const s = await SongId.load(await readFile("static/songid.wasm"));
await loadShards(s);
const sr = s.sampleRate;
const { licenceExcluded } = await eligibleTracks(args.fma!);
const pool = licenceExcluded.filter((t) => existsSync(audioPath(args.fma!, t.id))).slice(0, Number(args.limit));
poolSize = pool.length;
console.log(`${pool.length} tracks excluded by licence, used as unseen audio`);
const rand = mulberry32(11);
for (let b = 0; b < pool.length; b += 32) {
  const batch = pool.slice(b, b + 32);
  const pcms = await mapLimit(batch, 4, (t) => decodeAudio(audioPath(args.fma!, t.id), sr).catch(() => null));
  pcms.forEach((pcm, j) => {
    if (!pcm || pcm.length < 11 * sr) return;
    for (const len of [3, 5, 10]) {
      const n = len * sr;
      const st = Math.floor(rand() * (pcm.length - n));
      const clip = pcm.slice(st, st + n);
      for (const [cond, snr] of [["clean", Infinity], ["pink", 5], ["phone", 10]] as const) {
        const x = cond === "clean" ? clip : degrade(clip, cond, snr, (rand() * 1e9) | 0, sr);
        s.fingerprint(x, 4);
        const r = s.match()!;
        const same = r.track >= 0 && tracks[r.track].artist.toLowerCase().trim() === batch[j].artist.toLowerCase().trim();
        raw.push({ id: batch[j].id, len, cond, score: r.score, second: r.secondScore, track: r.track, sameArtist: same });
      }
    }
  });
  process.stdout.write(`\r${Math.min(b + 32, pool.length)}/${pool.length}, ${raw.length} queries`);
}
process.stdout.write("\n");
}
// 95% upper bound on the false-positive rate (exact binomial; "rule of
// three" when nothing was accepted).
function upper95(k: number, n: number): number {
  if (k === 0) return 3 / n;
  let lo = k / n, hi = 1;
  for (let i = 0; i < 60; i++) {
    const p = (lo + hi) / 2;
    let cdf = 0, term = Math.pow(1 - p, n);
    for (let x = 0; x <= k; x++) {
      cdf += term;
      term *= ((n - x) / (x + 1)) * (p / (1 - p));
    }
    if (cdf > 0.025) lo = p; else hi = p;
  }
  return hi;
}
// Apply the rule the study picked (read now, in case the study finished
// while this ran).
const results = JSON.parse(await readFile("study/results.json", "utf8"));
const rule = { minScore: results.rule.minScore, minRatio: results.rule.minRatio };
const ok = (q: Raw) => q.score >= rule.minScore && q.score >= rule.minRatio * Math.max(1, q.second);
const unrelated = raw.filter((q) => !q.sameArtist);
const accepted = unrelated.filter(ok);
const validation = {
  rule,
  tracks: poolSize,
  queries: unrelated.length,
  accepted: accepted.length,
  falsePositiveRate: accepted.length / unrelated.length,
  falsePositiveRateUpper95: upper95(accepted.length, unrelated.length),
  sameArtistQueries: raw.length - unrelated.length,
  sameArtistAccepted: raw.filter((q) => q.sameArtist && ok(q)).length,
  hits: accepted.map((q) => ({ ...q, matched: tracks[q.track] ? { id: (tracks[q.track] as { id?: number }).id, title: (tracks[q.track] as { title?: string }).title, artist: tracks[q.track].artist } : null })),
};
await writeFile("study/validation.json", JSON.stringify({ ...validation, raw }) + "\n");
console.log({ ...validation, hits: validation.hits.length });
console.log(validation.hits);
