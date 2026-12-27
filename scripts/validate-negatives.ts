// Out-of-sample check of the acceptance rule picked in study.ts.
//
//   node scripts/validate-negatives.ts
//
// study.ts picks the rule on 500 held-out tracks, so its false-positive
// count is measured on the same data it was tuned on. This script queries
// excerpts of a disjoint set: the fma_small tracks whose licence kept them
// out of the index. They are only analysed locally, never indexed or
// redistributed. Hits on a track by the same artist are counted apart, as
// in the study. Adds a "validation" section to study/results.json.

import { readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { SongId, isConfident } from "../web/src/core/songid.ts";
import { mulberry32 } from "../web/src/core/synth.ts";
import { decodeAudio, mapLimit } from "./lib/audio.ts";
import { audioPath, eligibleTracks } from "./lib/fma.ts";
import { degrade } from "./lib/noise.ts";

const { values: args } = parseArgs({
  options: { fma: { type: "string", default: "data/fma" }, limit: { type: "string", default: "100000" } },
});

const results = JSON.parse(await readFile("study/results.json", "utf8"));
const rule = { minScore: results.rule.minScore, minRatio: results.rule.minRatio };
const s = await SongId.load(await readFile("web/public/songid.wasm"));
s.loadIndex(new Uint8Array(await readFile("web/public/data/index.sgid")));
const tracks = JSON.parse(await readFile("web/public/data/tracks.json", "utf8")) as { artist: string }[];
const sr = s.sampleRate;
const { licenceExcluded } = await eligibleTracks(args.fma!);
const pool = licenceExcluded.filter((t) => existsSync(audioPath(args.fma!, t.id))).slice(0, Number(args.limit));
console.log(`${pool.length} tracks excluded by licence, used as unseen audio`);
const rand = mulberry32(11);
let queries = 0, accepted = 0, sameArtist = 0, sameArtistAccepted = 0;
const hits: { id: number; len: number; cond: string; score: number; second: number }[] = [];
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
        const ok = isConfident(r, rule);
        if (same) {
          sameArtist++;
          if (ok) sameArtistAccepted++;
          continue;
        }
        queries++;
        if (ok) {
          accepted++;
          hits.push({ id: batch[j].id, len, cond, score: r.score, second: r.secondScore });
        }
      }
    }
  });
  process.stdout.write(`\r${Math.min(b + 32, pool.length)}/${pool.length}, ${queries} queries, ${accepted} accepted`);
}
process.stdout.write("\n");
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
results.validation = {
  tracks: pool.length,
  queries,
  accepted,
  falsePositiveRate: accepted / queries,
  falsePositiveRateUpper95: upper95(accepted, queries),
  sameArtistQueries: sameArtist,
  sameArtistAccepted,
  hits,
};
await writeFile("study/results.json", JSON.stringify(results, null, 2) + "\n");
console.log(results.validation);
