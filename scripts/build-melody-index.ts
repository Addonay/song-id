// Builds the melody index for humming search from the indexed tracks.
//
//   node scripts/build-melody-index.ts [--fma data/fma] [--out static/data]
//
// Extracts the predominant melody of every track in static/data/tracks.json
// (same order, same track numbers as the fingerprint index), keeps the
// tracks with enough steady melody to hum, and writes melody.<sha>.mgz
// (gzip) plus melody.json. Per-track statistics go to data/melody-stats.json.

import { createHash } from "node:crypto";
import { readdir, readFile, unlink, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { gzipSync } from "node:zlib";
import { SongId } from "../src/lib/core/songid.ts";
import { loadPcm } from "./lib/pcm.ts";
import { readTracks } from "./lib/index-files.ts";

const { values: args } = parseArgs({
  options: {
    fma: { type: "string", default: "data/fma" },
    out: { type: "string", default: "static/data" },
    limit: { type: "string", default: "100000" },
    "min-voiced": { type: "string", default: "0.25" },
    "min-notes": { type: "string", default: "20" },
  },
});

const s = await SongId.load(await readFile("static/songid.wasm"));
const tracks = (await readTracks(args.out)).slice(0, Number(args.limit));
const minVoiced = Number(args["min-voiced"]);
const minNotes = Number(args["min-notes"]);
s.melodyBuilderReset();
const stats: { id: number; genre: string; voiced: number; notes: number; range: number; kept: boolean }[] = [];
const t0 = performance.now();
for (let i = 0; i < tracks.length; i++) {
  const t = tracks[i];
  const pcm = await loadPcm(args.fma!, t.id, s.sampleRate);
  const m = s.extractMelody(pcm);
  let voiced = 0;
  for (const v of m.contour) if (v !== 255) voiced++;
  const ps = m.notes.map((n) => n.midi).sort((a, b) => a - b);
  const range = ps.length ? ps[Math.floor(ps.length * 0.9)] - ps[Math.floor(ps.length * 0.1)] : 0;
  const v = voiced / Math.max(1, m.contour.length);
  const kept = v >= minVoiced && m.notes.length >= minNotes && range >= 2;
  s.melodyBuilderAdd(!kept);
  stats.push({ id: t.id, genre: t.genre, voiced: +v.toFixed(3), notes: m.notes.length, range: +range.toFixed(1), kept });
  if (i % 250 === 249) process.stdout.write(`\r${i + 1}/${tracks.length}, ${((performance.now() - t0) / (i + 1)).toFixed(0)} ms per track`);
}
process.stdout.write("\n");
const raw = s.melodyBuilderFinish();
const gz = gzipSync(raw, { level: 9 });
const sha = createHash("sha256").update(raw).digest("hex").slice(0, 16);
for (const f of await readdir(args.out!)) if (/^melody\.[0-9a-f]+\.mgz$/.test(f)) await unlink(`${args.out}/${f}`);
const file = `melody.${sha}.mgz`;
await writeFile(`${args.out}/${file}`, gz);
const kept = stats.filter((x) => x.kept).length;
const info = { file, bytes: gz.length, rawBytes: raw.length, tracks: tracks.length, hummable: kept, built: new Date().toISOString() };
await writeFile(`${args.out}/melody.json`, JSON.stringify(info, null, 1) + "\n");
await writeFile("data/melody-stats.json", JSON.stringify(stats) + "\n");
const byGenre: Record<string, [number, number]> = {};
for (const x of stats) (byGenre[x.genre] ??= [0, 0])[x.kept ? 0 : 1]++;
console.log(info);
console.log(Object.fromEntries(Object.entries(byGenre).map(([g, [k, n]]) => [g, `${k} of ${k + n}`])));
