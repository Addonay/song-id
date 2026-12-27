// Query-by-humming experiments on synthetic material.
//
//   node scripts/hum-lab.ts [--songs 300] [--queries 200] [--jump 0.04] [--voicing 0.5]
//
// 1. Melody extraction accuracy on full arrangements with a known melody.
// 2. End to end: index the arrangements, hum part of each tune (transposed,
//    at another tempo, a little out of tune), and rank.

import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { SongId } from "../src/lib/core/songid.ts";
import { addNoise, mulberry32, pinkNoise } from "../src/lib/core/synth.ts";
import { arrangement, randomMelody, randomSinger, renderHum, sing, truthTrack } from "../src/lib/core/hum.ts";

const { values: args } = parseArgs({
  options: {
    songs: { type: "string", default: "300" },
    queries: { type: "string", default: "200" },
    jump: { type: "string", default: "0" },
    voicing: { type: "string", default: "0" },
    decay: { type: "string", default: "0" },
    lead: { type: "string", default: "0" },
    level: { type: "string", default: "casual" },
    seconds: { type: "string", default: "10" },
    rerank: { type: "string", default: "-1" },
    tol: { type: "string", default: "0" },
    gap: { type: "string", default: "0" },
    skipExtraction: { type: "boolean", default: false },
  },
});

const s = await SongId.load(await readFile("static/songid.wasm"));
s.setMelodyParams({ jumpCost: Number(args.jump), voicing: Number(args.voicing), harmonicDecay: Number(args.decay) });
s.setMelodyMatch({ rerank: Number(args.rerank), intervalTolerance: Number(args.tol), gapPenalty: Number(args.gap) });
const sr = s.sampleRate;
const nSongs = Number(args.songs);
const SONG_S = 30;

// 1. Extraction accuracy.
const acc: Record<string, { rpa: number; rca: number; vr: number; vfa: number }> = {};
for (const lead of args.skipExtraction ? [] : [6, 3, 0, -3]) {
  let voicedTruth = 0, hit = 0, chroma = 0, vrec = 0, unv = 0, fa = 0;
  for (let k = 0; k < 20; k++) {
    const mel = randomMelody(1000 + k, SONG_S);
    const x = arrangement(mel, SONG_S, 2000 + k, lead, sr);
    const m = s.extractMelody(x);
    const truth = truthTrack(mel, m.track.length, m.frameRate, 1024, sr);
    for (let t = 0; t < truth.length; t++) {
      if (truth[t] > 0) {
        voicedTruth++;
        if (m.track[t] > 0) vrec++;
        const d = Math.abs(m.track[t] - truth[t]);
        if (m.track[t] > 0 && d < 0.5) hit++;
        if (m.track[t] > 0 && Math.abs(((d + 6) % 12) - 6) < 0.5) chroma++;
      } else {
        unv++;
        if (m.track[t] > 0) fa++;
      }
    }
  }
  acc[`lead ${lead >= 0 ? "+" : ""}${lead} dB`] = { rpa: hit / voicedTruth, rca: chroma / voicedTruth, vr: vrec / voicedTruth, vfa: fa / Math.max(1, unv) };
}
console.log("extraction (pitch right within a quarter tone / ignoring octave / voicing recall / false voicing):");
for (const [k, v] of Object.entries(acc)) console.log(`  ${k}: ${(v.rpa * 100).toFixed(1)}% / ${(v.rca * 100).toFixed(1)}% / ${(v.vr * 100).toFixed(1)}% / ${(v.vfa * 100).toFixed(1)}%`);

// 2. End to end.
const melodies = Array.from({ length: nSongs }, (_, k) => randomMelody(5000 + k, SONG_S));
s.melodyBuilderReset();
let notes = 0;
const t0 = performance.now();
for (let k = 0; k < nSongs; k++) {
  const m = s.extractMelody(arrangement(melodies[k], SONG_S, 7000 + k, Number(args.lead), sr));
  notes += m.notes.length;
  s.melodyBuilderAdd();
}
const bytes = s.melodyBuilderFinish();
console.log(`indexed ${nSongs} songs in ${((performance.now() - t0) / 1000).toFixed(1)} s, ${(notes / nSongs).toFixed(0)} notes each, ${(bytes.length / nSongs).toFixed(0)} bytes each`);
s.loadMelodyIndex(bytes);

const rand = mulberry32(42);
const nq = Number(args.queries);
const qs = Number(args.seconds);
let top1 = 0, top5 = 0, top10 = 0, mrr = 0, n1 = 0, n10 = 0, n100 = 0;
const ms: number[] = [];
for (let q = 0; q < nq; q++) {
  const k = Math.floor(rand() * nSongs);
  const mel = melodies[k];
  const start = rand() * (SONG_S - qs - 1);
  const part = mel.filter((n) => n.start >= start && n.start + n.dur <= start + qs);
  const singer = randomSinger(rand, args.level as "careful" | "casual" | "rough");
  const hum = renderHum(sing(part, singer, rand), sr, rand);
  const noisy = addNoise(hum, pinkNoise(hum.length, q), 20);
  const t = performance.now();
  s.extractMelody(noisy);
  const res = s.matchMelody();
  ms.push(performance.now() - t);
  const rank = res.findIndex((r) => r.track === k);
  const nrank = [...res].sort((a, b) => b.noteScore - a.noteScore).findIndex((r) => r.track === k);
  if (nrank === 0) n1++;
  if (nrank >= 0 && nrank < 10) n10++;
  if (nrank >= 0) n100++;
  if (rank === 0) top1++;
  if (rank >= 0 && rank < 5) top5++;
  if (rank >= 0 && rank < 10) top10++;
  if (rank >= 0) mrr += 1 / (rank + 1);
}
ms.sort((a, b) => a - b);
console.log(`hums (${args.level}, ${qs} s): top-1 ${((top1 / nq) * 100).toFixed(1)}%, top-5 ${((top5 / nq) * 100).toFixed(1)}%, top-10 ${((top10 / nq) * 100).toFixed(1)}%, MRR ${(mrr / nq).toFixed(3)}, median ${ms[ms.length >> 1].toFixed(1)} ms`);
console.log(`note stage alone: top-1 ${((n1 / nq) * 100).toFixed(1)}%, top-10 ${((n10 / nq) * 100).toFixed(1)}%, in shortlist ${((n100 / nq) * 100).toFixed(1)}%`);
