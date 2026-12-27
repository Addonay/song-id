// Reading the Free Music Archive metadata and picking tracks to index.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { readCsv } from "./csv.ts";
import { classifyLicence, type Licence } from "./licenses.ts";
import { mulberry32 } from "../../web/src/core/synth.ts";

export interface FmaTrack {
  id: number;
  title: string;
  artist: string;
  album: string;
  genre: string;
  duration: number;
  licenceRaw: string;
  licence: Licence;
}

export function audioPath(fmaDir: string, id: number, subset = "fma_small"): string {
  const s = String(id).padStart(6, "0");
  return join(fmaDir, subset, s.slice(0, 3), `${s}.mp3`);
}

/** Tracks in the given subset whose licence allows indexing and whose audio exists. */
export async function eligibleTracks(
  fmaDir: string,
  subset = "small",
): Promise<{ eligible: FmaTrack[]; dropped: Record<string, number>; licenceExcluded: { id: number; artist: string }[] }> {
  const rows = readCsv(join(fmaDir, "fma_metadata", "tracks.csv"));
  const h1 = (await rows.next()).value as string[];
  const h2 = (await rows.next()).value as string[];
  await rows.next(); // "track_id" row
  const cols = h1.map((a, i) => (h2[i] ? `${a}.${h2[i]}` : a));
  const col = (name: string) => {
    const i = cols.indexOf(name);
    if (i < 0) throw new Error(`tracks.csv has no column ${name}`);
    return i;
  };
  const c = {
    subset: col("set.subset"),
    licence: col("track.license"),
    title: col("track.title"),
    artist: col("artist.name"),
    album: col("album.title"),
    genre: col("track.genre_top"),
    duration: col("track.duration"),
  };
  const eligible: FmaTrack[] = [];
  const dropped: Record<string, number> = {};
  const licenceExcluded: { id: number; artist: string }[] = [];
  for await (const row of rows) {
    if (row[c.subset] !== subset) continue;
    const id = Number(row[0]);
    const licence = classifyLicence(row[c.licence]);
    if (!licence) {
      const k = row[c.licence].trim() || "(none)";
      dropped[k] = (dropped[k] ?? 0) + 1;
      licenceExcluded.push({ id, artist: row[c.artist].trim() });
      continue;
    }
    if (!existsSync(audioPath(fmaDir, id, `fma_${subset}`))) {
      dropped["(audio file missing)"] = (dropped["(audio file missing)"] ?? 0) + 1;
      continue;
    }
    eligible.push({
      id,
      title: row[c.title].trim(),
      artist: row[c.artist].trim(),
      album: row[c.album].trim(),
      genre: row[c.genre].trim(),
      duration: Number(row[c.duration]),
      licenceRaw: row[c.licence].trim(),
      licence,
    });
  }
  eligible.sort((a, b) => a.id - b.id);
  return { eligible, dropped, licenceExcluded };
}

export function shuffled<T>(items: T[], seed: number): T[] {
  const rand = mulberry32(seed);
  const a = items.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}
