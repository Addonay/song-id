// Builds the track index from the Free Music Archive "small" subset.
//
//   node scripts/build-fma-index.ts --fma data/fma --tracks 4000 --holdout 500
//
// Expects data/fma/fma_metadata/tracks.csv and data/fma/fma_small/ (from
// fma_metadata.zip and fma_small.zip). Steps:
//   1. keep tracks whose licence allows indexing (scripts/lib/licenses.ts);
//   2. shuffle them with a fixed seed;
//   3. find duplicates: FMA has the same recording under several track
//      ids, so every candidate is matched against an index of all
//      candidates and only the first of each duplicate group is kept;
//   4. index the first --tracks tracks and hold out the next --holdout as
//      audio the index has never seen (for the false-positive study).
// Writes web/public/data/{index.sgid,tracks.json,manifest.json} and
// data/{holdout.json,duplicates.json,build-report.json}.

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { parseArgs } from "node:util";
import { SongId } from "../web/src/core/songid.ts";
import { mapLimit } from "./lib/audio.ts";
import { eligibleTracks, shuffled, type FmaTrack } from "./lib/fma.ts";
import { loadPcm } from "./lib/pcm.ts";

const { values: args } = parseArgs({
  options: {
    fma: { type: "string", default: "data/fma" },
    out: { type: "string", default: "web/public/data" },
    tracks: { type: "string", default: "4000" },
    holdout: { type: "string", default: "500" },
    seed: { type: "string", default: "2003" },
  },
});
const nTracks = Number(args.tracks);
const nHoldout = Number(args.holdout);

const wasm = await readFile(new URL("../web/public/songid.wasm", import.meta.url));
const s = await SongId.load(wasm);
const sr = s.sampleRate;

const { eligible, dropped } = await eligibleTracks(args.fma!);
const droppedTotal = Object.values(dropped).reduce((a, b) => a + b, 0);
console.log(`${eligible.length} tracks eligible, ${droppedTotal} dropped by licence or missing audio`);

// Candidates: enough to survive duplicate removal and decode failures.
const pool = shuffled(eligible, Number(args.seed));
const candidates = pool.slice(0, Math.min(pool.length, Math.ceil((nTracks + nHoldout) * 1.12)));
console.log(`decoding ${candidates.length} candidates`);
const failed: { id: number; error: string }[] = [];
let done = 0;
const pcms = await mapLimit(candidates, 4, async (t) => {
  try {
    const pcm = await loadPcm(args.fma!, t.id, sr);
    if (pcm.length < 10 * sr) throw new Error(`only ${(pcm.length / sr).toFixed(1)} s of audio`);
    return pcm;
  } catch (e) {
    failed.push({ id: t.id, error: (e as Error).message });
    return null;
  } finally {
    if (++done % 100 === 0) process.stdout.write(`\r${done}/${candidates.length}`);
  }
});
process.stdout.write("\n");

// Pass 1: index the candidates (in chunks, since an index holds at most
// 4,096 tracks) and match a 10 s excerpt of every candidate against each.
const parent = candidates.map((_, i) => i);
const find = (i: number): number => (parent[i] === i ? i : (parent[i] = find(parent[i])));
const dupPairs: { a: number; b: number; score: number; self: number }[] = [];
const excerpts = pcms.map((pcm) => {
  if (!pcm) return null;
  const mid = Math.floor(pcm.length / 2);
  s.fingerprint(pcm.subarray(mid - 5 * sr, mid + 5 * sr), 1);
  return s.hashes().count; // self-score scale: hashes in the excerpt
});
const CHUNK = 4000;
for (let c0 = 0; c0 < candidates.length; c0 += CHUNK) {
  const c1 = Math.min(candidates.length, c0 + CHUNK);
  s.builderReset();
  for (let i = c0; i < c1; i++) {
    if (!pcms[i]) continue;
    s.fingerprint(pcms[i]!, 1);
    s.builderAdd(i - c0);
  }
  s.builderFinish();
  pcms.forEach((pcm, i) => {
    if (!pcm) return;
    const mid = Math.floor(pcm.length / 2);
    s.fingerprint(pcm.subarray(mid - 5 * sr, mid + 5 * sr), 1);
    const r = s.match();
    if (!r || r.track < 0) return;
    const self = excerpts[i]!;
    // Inside its own chunk a track's best match is itself, so look at the
    // runner-up; elsewhere, at the best match. An unrelated track scores a
    // handful; a re-upload of the same recording scores close to the
    // track's own hash count.
    const inside = i >= c0 && i < c1;
    if (inside && r.track !== i - c0) return;
    const other = inside ? r.secondTrack : r.track;
    const score = inside ? r.secondScore : r.score;
    if (other < 0 || score < 25 || score < 0.2 * self) return;
    const j = other + c0;
    dupPairs.push({ a: i, b: j, score, self });
    const ra = find(i), rb = find(j);
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
  });
}
const isDuplicate = candidates.map((_, i) => find(i) !== i);
const groups = new Map<number, number[]>();
candidates.forEach((_, i) => {
  const root = find(i);
  groups.set(root, [...(groups.get(root) ?? []), i]);
});
const dupGroups = [...groups.values()].filter((g) => g.length > 1).map((g) => g.map((i) => candidates[i].id));
console.log(`${dupPairs.length} duplicate pairs, ${isDuplicate.filter(Boolean).length} tracks dropped as duplicates`);

// Pass 2: the final index.
const usable = candidates.map((t, i) => ({ t, i })).filter(({ i }) => pcms[i] && !isDuplicate[i]);
const chosen = usable.slice(0, nTracks);
const holdout = usable.slice(nTracks, nTracks + nHoldout).map(({ t }) => t.id);
if (chosen.length < nTracks || holdout.length < nHoldout) console.warn(`short of tracks: ${chosen.length} indexed, ${holdout.length} held out`);
s.builderReset();
let totalHashes = 0;
let totalSeconds = 0;
const indexed: FmaTrack[] = [];
for (const { t, i } of chosen) {
  const pcm = pcms[i]!;
  s.fingerprint(pcm, 1);
  totalHashes += s.builderAdd(indexed.length);
  totalSeconds += pcm.length / sr;
  indexed.push(t);
}
const bytes = s.builderFinish();
const stats = s.indexStats();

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
await writeFile("data/holdout.json", JSON.stringify(holdout));
await writeFile("data/duplicates.json", JSON.stringify({ pairs: dupPairs.map((p) => ({ ...p, a: candidates[p.a].id, b: candidates[p.b].id })), groups: dupGroups }, null, 1));
await writeFile("data/build-report.json", JSON.stringify({ manifest, eligible: eligible.length, dropped, failed, duplicatesDropped: isDuplicate.filter(Boolean).length }, null, 2));
console.log(manifest);
if (failed.length) console.log(`failed to decode: ${failed.map((f) => `${f.id} (${f.error})`).join(", ")}`);
