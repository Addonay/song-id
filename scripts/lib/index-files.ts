// Reading the shipped index (static/data) from Node.
import { readFile } from "node:fs/promises";
import { gunzipSync } from "node:zlib";
import type { SongId } from "../../src/lib/core/songid.ts";

export interface Track {
  id: number;
  title: string;
  artist: string;
  genre: string;
  licence: string;
  licenceUrl: string;
}

export async function readManifest(dir = "static/data") {
  return JSON.parse(await readFile(`${dir}/manifest.json`, "utf8")) as {
    version: string;
    tracks: number;
    postings: number;
    bytes: number;
    rawBytes: number;
    indexParams: { maxInWindow: number; fanout: number };
    shards: { file: string; bytes: number; rawBytes: number; tracks: number; sha: string }[];
    [k: string]: unknown;
  };
}

export async function readTracks(dir = "static/data"): Promise<Track[]> {
  const c = JSON.parse(await readFile(`${dir}/tracks.json`, "utf8")) as {
    licences: { code: string; url: string }[];
    tracks: [number, string, string, string, number][];
  };
  return c.tracks.map(([id, title, artist, genre, l]) => ({ id, title, artist, genre, licence: c.licences[l].code, licenceUrl: c.licences[l].url }));
}

/** Loads every shard into `s`. */
export async function loadShards(s: SongId, dir = "static/data"): Promise<void> {
  const m = await readManifest(dir);
  s.clearIndex();
  for (const sh of m.shards) s.addIndexShard(new Uint8Array(gunzipSync(await readFile(`${dir}/${sh.file}`))));
}
