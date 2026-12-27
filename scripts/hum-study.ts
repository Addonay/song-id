// Humming search on the real index.
//
//   node scripts/hum-study.ts [--queries 300] [--negatives 300]
//
// There are no recordings of people humming these songs, so the queries are
// simulated: for a random song and a random 6, 10 or 15 seconds of it, the
// notes humm extracted from the song are sung back by a model singer
// (transposed, at another tempo, a little out of tune, some wrong or
// skipped notes), rendered as a hummed tone in room noise, and searched.
// This measures how well a hum of what the extractor hears can be told
// apart from 4,000 songs, and how fast. It does not measure whether the
// extractor hears the melody a person would hum; see HUMMING.md.
//
// Negatives are hums of random tunes that are not in the index, used to
// pick when to call a result a match. Writes study/humming.json.

import { readFile, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";
import { SongId } from "../src/lib/core/songid.ts";
import { addNoise, mulberry32, pinkNoise } from "../src/lib/core/synth.ts";
import { randomMelody, randomSinger, renderHum, sing, type MelNote } from "../src/lib/core/hum.ts";
import { loadPcm } from "./lib/pcm.ts";
import { readTracks } from "./lib/index-files.ts";

const { values: args } = parseArgs({
  options: {
    fma: { type: "string", default: "data/fma" },
    queries: { type: "string", default: "300" },
    negatives: { type: "string", default: "300" },
  },
});

const s = await SongId.load(await readFile("static/songid.wasm"));
const info = JSON.parse(await readFile("static/data/melody.json", "utf8"));
s.loadMelodyIndex(new Uint8Array(gunzipSync(await readFile(`static/data/${info.file}`))));
const tracks = await readTracks();
const stats = JSON.parse(await readFile("data/melody-stats.json", "utf8")) as { id: number; kept: boolean; genre: string }[];
const hummable = stats.map((x, i) => (x.kept ? i : -1)).filter((i) => i >= 0);
const sr = s.sampleRate;
const rand = mulberry32(2026);

interface Q { track: number; genre: string; seconds: number; level: string; rank: number; cost: number; second: number; noteScore: number; ms: number }
const results: Q[] = [];

function search(hum: Float32Array, seed: number) {
  const noisy = addNoise(hum, pinkNoise(hum.length, seed), 20);
  const t = performance.now();
  s.extractMelody(noisy);
  const res = s.matchMelody();
  return { res, ms: performance.now() - t };
}

const nq = Number(args.queries);
for (let q = 0; q < nq; q++) {
  const track = hummable[Math.floor(rand() * hummable.length)];
  const pcm = await loadPcm(args.fma!, tracks[track].id, sr);
  const mel = s.extractMelody(pcm);
  const notes: MelNote[] = mel.notes.map((n) => ({ midi: n.midi, start: n.start / 10, dur: n.len / 10 }));
  for (const seconds of [6, 10, 15]) {
    for (const level of ["careful", "casual", "rough"] as const) {
      const start = rand() * Math.max(0, 29 - seconds);
      const part = notes.filter((n) => n.start >= start && n.start + n.dur <= start + seconds);
      if (part.length < 3) continue;
      const hum = renderHum(sing(part, randomSinger(rand, level), rand), sr, rand);
      const { res, ms } = search(hum, q * 31 + seconds);
      const rank = res.findIndex((r) => r.track === track);
      results.push({
        track, genre: stats[track].genre, seconds, level, rank,
        cost: res[0]?.cost ?? Infinity, second: res[1]?.cost ?? Infinity, noteScore: res[0]?.noteScore ?? 0, ms,
      });
    }
  }
  if (q % 20 === 19) process.stdout.write(`\r${q + 1}/${nq}`);
}
process.stdout.write("\n");

const neg: { cost: number; second: number; seconds: number }[] = [];
for (let k = 0; k < Number(args.negatives); k++) {
  const seconds = [6, 10, 15][k % 3];
  const mel = randomMelody(900000 + k, 30);
  const start = rand() * (29 - seconds);
  const part = mel.filter((n) => n.start >= start && n.start + n.dur <= start + seconds);
  const hum = renderHum(sing(part, randomSinger(rand, "casual"), rand), sr, rand);
  const { res } = search(hum, 777 + k);
  neg.push({ cost: res[0]?.cost ?? Infinity, second: res[1]?.cost ?? Infinity, seconds });
}

// Decision rule: report a song when its cost is low and clearly below the
// runner-up's. Pick the rule that accepts at most 1% of the negatives and
// the most correct casual 10-second hums.
const accept = (cost: number, second: number, c: number, m: number) => cost <= c && second - cost >= m;
let rule = { maxCost: 0, minMargin: 0, negAccepted: 0, tp: -1 };
for (let c = 0.2; c <= 1.2; c += 0.05) {
  for (let m = 0; m <= 0.4; m += 0.02) {
    const na = neg.filter((x) => accept(x.cost, x.second, c, m)).length;
    if (na > neg.length * 0.01) continue;
    const tp = results.filter((r) => r.seconds === 10 && r.level === "casual" && r.rank === 0 && accept(r.cost, r.second, c, m)).length;
    if (tp > rule.tp) rule = { maxCost: +c.toFixed(2), minMargin: +m.toFixed(2), negAccepted: na, tp };
  }
}

const table: Record<string, Record<string, unknown>> = {};
for (const seconds of [6, 10, 15]) {
  for (const level of ["careful", "casual", "rough"]) {
    const rs = results.filter((r) => r.seconds === seconds && r.level === level);
    const pct = (f: (r: Q) => boolean) => +((rs.filter(f).length / rs.length) * 100).toFixed(1);
    table[`${seconds} s ${level}`] = {
      n: rs.length,
      top1: pct((r) => r.rank === 0),
      top5: pct((r) => r.rank >= 0 && r.rank < 5),
      top10: pct((r) => r.rank >= 0 && r.rank < 10),
      confident: pct((r) => r.rank === 0 && accept(r.cost, r.second, rule.maxCost, rule.minMargin)),
      wrongConfident: pct((r) => r.rank !== 0 && accept(r.cost, r.second, rule.maxCost, rule.minMargin)),
    };
  }
}
const byGenre: Record<string, number> = {};
for (const g of new Set(results.map((r) => r.genre))) {
  const rs = results.filter((r) => r.genre === g && r.seconds === 10 && r.level === "casual");
  byGenre[g] = +((rs.filter((r) => r.rank >= 0 && r.rank < 5).length / rs.length) * 100).toFixed(1);
}
const ms = results.filter((r) => r.seconds === 10).map((r) => r.ms).sort((a, b) => a - b);
const out = {
  generated: new Date().toISOString(),
  index: info,
  rule,
  table,
  top5ByGenre10sCasual: byGenre,
  msMedian10s: +ms[ms.length >> 1].toFixed(1),
  msP95_10s: +ms[Math.floor(ms.length * 0.95)].toFixed(1),
  negatives: neg.length,
};
await writeFile("study/humming.json", JSON.stringify({ ...out, raw: results, neg }) + "\n");
console.log(JSON.stringify(out, null, 1));
