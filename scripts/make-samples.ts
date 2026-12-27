// Cuts the demo samples: 12-second excerpts of first-shard tracks whose licence
// allows sharing an excerpt with attribution (CC BY, CC BY-SA, CC0, public
// domain), one per genre where possible. Writes static/samples/ and
// static/samples/samples.json, with attribution in SAMPLES.md.
//
//   node scripts/make-samples.ts --count 6

import { writeFile, mkdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { audioPath } from "./lib/fma.ts";
import { readManifest, readTracks } from "./lib/index-files.ts";

const { values: args } = parseArgs({
  options: {
    fma: { type: "string", default: "data/fma" },
    count: { type: "string", default: "6" },
    start: { type: "string", default: "9" },
    seconds: { type: "string", default: "12" },
  },
});

interface Track { id: number; title: string; artist: string; album: string; genre: string; licence: string; licenceUrl: string }
const tracks = (await readTracks()) as Track[];
// Samples come from the first shard, which the page can search first.
const firstShard = (await readManifest()).shards[0].tracks;
const shareable = (l: string) => /^CC BY( |-SA )/.test(l) || l.startsWith("CC0") || l.startsWith("Public Domain");
const byGenre = new Map<string, number>();
tracks.forEach((t, n) => {
  if (n >= firstShard || !shareable(t.licence) || !t.title || !t.artist) return;
  const g = t.genre || "Other";
  if (!byGenre.has(g)) byGenre.set(g, n);
});
const picks = [...byGenre.values()].slice(0, Number(args.count));
await mkdir("static/samples", { recursive: true });
const out = [];
for (const n of picks) {
  const t = tracks[n];
  const file = `fma-${t.id}.mp3`;
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-ss", args.start!, "-t", args.seconds!, "-i", audioPath(args.fma!, t.id), "-ac", "1", "-ar", "22050", "-b:a", "64k", `static/samples/${file}`]);
  if (r.status !== 0) throw new Error(`ffmpeg failed for ${t.id}: ${r.stderr}`);
  out.push({ file, track: n, start: Number(args.start), title: t.title, artist: t.artist, genre: t.genre, licence: t.licence, licenceUrl: t.licenceUrl, fmaId: t.id });
}
await writeFile("static/samples/samples.json", JSON.stringify(out, null, 2) + "\n");
const md = [
  "# Demo samples",
  "",
  `Each file in \`static/samples/\` is a ${args.seconds}-second excerpt, starting ${args.start} s into the Free Music Archive clip, downmixed to mono and re-encoded at 64 kbit/s. The excerpts are shared under the licence of the original track.`,
  "",
  "| File | Track | Artist | Genre | Licence |",
  "| --- | --- | --- | --- | --- |",
  ...out.map((s) => `| \`${s.file}\` | ${s.title.replace(/\|/g, "\\|")} | ${s.artist.replace(/\|/g, "\\|")} | ${s.genre} | [${s.licence}](${s.licenceUrl}) |`),
  "",
  "Source: Free Music Archive dataset, Defferrard et al., \"FMA: A Dataset for Music Analysis\", ISMIR 2017, https://github.com/mdeff/fma (FMA track ids are in the file names).",
  "",
];
await writeFile("SAMPLES.md", md.join("\n"));
console.log(out.map((s) => `${s.file}: ${s.title} / ${s.artist} (${s.licence})`).join("\n"));
