// Builds the track index from the Free Music Archive "small" subset.
//
//   node scripts/build-fma-index.ts --fma data/fma --tracks 4000 --holdout 500
//
// Expects data/fma/fma_metadata/tracks.csv and data/fma/fma_small/ (from
// fma_metadata.zip and fma_small.zip). Writes the index, track list and
// manifest to web/public/data/, and the held-out track list (used by the
// study as audio that is not in the index) to data/holdout.json.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { availableParallelism } from "node:os";
import { parseArgs } from "node:util";
import { SongId } from "../web/src/core/songid.ts";
import { decodeAudio } from "./lib/audio.ts";
import { audioPath, eligibleTracks, shuffled, type FmaTrack } from "./lib/fma.ts";

const { values: args } = parseArgs({
  options: {
    fma: { type: "string", default: "data/fma" },
    out: { type: "string", default: "web/public/data" },
    tracks: { type: "string", default: "4000" },
    holdout: { type: "string", default: "500" },
    seed: { type: "string", default: "2003" },
    jobs: { type: "string", default: String(availableParallelism()) },
  },
});

const nTracks = Number(args.tracks);
const nHoldout = Number(args.holdout);
const jobs = Number(args.jobs);

const { eligible, dropped } = await eligibleTracks(args.fma!);
const droppedTotal = Object.values(dropped).reduce((a, b) => a + b, 0);
console.log(`${eligible.length} tracks eligible, ${droppedTotal} dropped by licence or missing audio`);
const pool = shuffled(eligible, Number(args.seed));
if (pool.length < nTracks + nHoldout) console.warn(`only ${pool.length} eligible tracks; indexing fewer`);

const s = await SongId.load(await readFile(new URL("../web/public/songid.wasm", import.meta.url)));
s.builderReset();

const indexed: FmaTrack[] = [];
const failed: { id: number; error: string }[] = [];
let totalHashes = 0;
let totalSeconds = 0;
const t0 = performance.now();

// Decode in parallel, fingerprint in order so track numbers are deterministic.
let cursor = 0;
while (indexed.length < nTracks && cursor < pool.length - nHoldout) {
  const want = Math.min(jobs * 4, nTracks - indexed.length);
  const batch = pool.slice(cursor, Math.min(cursor + want, pool.length - nHoldout));
  cursor += batch.length;
  const decoded = await Promise.all(
    batch.map((t) =>
      decodeAudio(audioPath(args.fma!, t.id), s.sampleRate).then(
        (pcm) => ({ t, pcm }),
        (e: Error) => ({ t, error: e.message }),
      ),
    ),
  );
  for (const d of decoded) {
    if ("error" in d) {
      failed.push({ id: d.t.id, error: d.error });
      continue;
    }
    if (d.pcm.length < s.sampleRate * 10) {
      failed.push({ id: d.t.id, error: `only ${(d.pcm.length / s.sampleRate).toFixed(1)} s of audio` });
      continue;
    }
    s.fingerprint(d.pcm, 1);
    totalHashes += s.builderAdd(indexed.length);
    totalSeconds += d.pcm.length / s.sampleRate;
    indexed.push(d.t);
  }
  const el = (performance.now() - t0) / 1000;
  process.stdout.write(`\r${indexed.length}/${nTracks} indexed, ${failed.length} failed, ${el.toFixed(0)} s`);
}
process.stdout.write("\n");

const bytes = s.builderFinish();
const stats = s.indexStats();
const holdout = pool.slice(cursor, cursor + nHoldout);

await mkdir(args.out!, { recursive: true });
await mkdir("data", { recursive: true });
const sha = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
await writeFile(`${args.out}/index.sgid`, bytes);
await writeFile(
  `${args.out}/tracks.json`,
  JSON.stringify(
    indexed.map((t) => ({ id: t.id, title: t.title, artist: t.artist, album: t.album, genre: t.genre, licence: t.licence.code, licenceUrl: t.licence.url })),
  ),
);
const manifest = {
  version: sha,
  bytes: bytes.byteLength,
  tracks: stats.tracks,
  keys: stats.keys,
  postings: stats.postings,
  seconds: Math.round(totalSeconds),
  hashesPerSecond: +(totalHashes / totalSeconds).toFixed(1),
  params: { sampleRate: s.sampleRate, win: s.win, hop: s.hop },
  source: "Free Music Archive, fma_small subset (Defferrard et al., 2017), Creative Commons and public domain tracks only",
  built: new Date().toISOString(),
};
await writeFile(`${args.out}/manifest.json`, JSON.stringify(manifest, null, 2) + "\n");
await writeFile("data/holdout.json", JSON.stringify(holdout.map((t) => t.id)));
await writeFile("data/build-report.json", JSON.stringify({ manifest, dropped, failed }, null, 2));
console.log(manifest);
if (failed.length) console.log(`failed: ${failed.map((f) => f.id).join(", ")}`);
