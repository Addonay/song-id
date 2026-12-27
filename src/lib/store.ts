// Downloads the index shards in the background and keeps them in IndexedDB.

export interface TrackInfo {
  id: number; // Free Music Archive track id
  title: string;
  artist: string;
  genre: string;
  licence: string;
  licenceUrl: string;
}

export interface ShardInfo {
  file: string;
  /** Size of the file as served (gzip). */
  bytes: number;
  /** Size once decompressed. */
  rawBytes: number;
  tracks: number;
  sha: string;
}

export interface Manifest {
  version: string;
  tracks: number;
  postings: number;
  seconds: number;
  hashesPerSecond: number;
  bytes: number;
  shards: ShardInfo[];
  params: { sampleRate: number; win: number; hop: number };
  built: string;
}

const DB = "humm";
const STORE = "files";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function idbGet<T>(key: string): Promise<T | undefined> {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const req = db.transaction(STORE, "readonly").objectStore(STORE).get(key);
      req.onsuccess = () => resolve(req.result as T | undefined);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return undefined; // private mode or storage disabled
  }
}

async function idbPut(key: string, value: unknown): Promise<void> {
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Storage full or unavailable: carry on without caching.
  }
}

interface CompactTracks {
  licences: { code: string; url: string }[];
  tracks: [number, string, string, string, number][];
}

function parseTracks(c: CompactTracks): TrackInfo[] {
  return c.tracks.map(([id, title, artist, genre, l]) => ({
    id,
    title,
    artist,
    genre,
    licence: c.licences[l].code,
    licenceUrl: c.licences[l].url,
  }));
}

async function pruneShards(keep: Set<string>): Promise<void> {
  try {
    const db = await openDb();
    const tx = db.transaction(STORE, "readwrite");
    const store = tx.objectStore(STORE);
    const req = store.getAllKeys();
    req.onsuccess = () => {
      for (const k of req.result) if (typeof k === "string" && k.startsWith("shard:") && !keep.has(k)) store.delete(k);
    };
  } catch {
    // Nothing to prune.
  }
}

async function gunzip(bytes: Uint8Array): Promise<Uint8Array> {
  // The host may already have removed our gzip layer; check the magic bytes.
  if (bytes[0] !== 0x1f || bytes[1] !== 0x8b) return bytes;
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function download(url: string, onBytes: (n: number) => void): Promise<Uint8Array> {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`could not download ${url} (${res.status})`);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
    onBytes(value.byteLength);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out;
}

export interface Progress {
  loadedBytes: number;
  totalBytes: number;
  shardsReady: number;
  shardCount: number;
  tracksReady: number;
  fromCache: boolean;
}

/**
 * Fetches the manifest and track list, then each shard in order, from
 * IndexedDB when cached or else from the network. `onShard` receives each
 * decompressed shard as soon as it is ready, so search can start with the
 * first one.
 */
export async function loadIndex(
  base: string,
  onManifest: (m: Manifest, tracks: TrackInfo[]) => void,
  onShard: (bytes: Uint8Array, shard: ShardInfo) => void,
  onProgress: (p: Progress) => void,
): Promise<Manifest> {
  let manifest: Manifest;
  let tracks: TrackInfo[];
  try {
    const res = await fetch(`${base}/data/manifest.json`, { cache: "no-cache" });
    if (!res.ok) throw new Error(`manifest ${res.status}`);
    manifest = (await res.json()) as Manifest;
    const cachedTracks = await idbGet<{ version: string; tracks: TrackInfo[] }>("tracks");
    if (cachedTracks?.version === manifest.version) tracks = cachedTracks.tracks;
    else {
      tracks = parseTracks(await (await fetch(`${base}/data/tracks.json?v=${manifest.version}`)).json());
      void idbPut("tracks", { version: manifest.version, tracks });
    }
    void idbPut("manifest", manifest);
  } catch (e) {
    // Offline: fall back to whatever is cached.
    const m = await idbGet<Manifest>("manifest");
    const t = await idbGet<{ version: string; tracks: TrackInfo[] }>("tracks");
    if (!m || !t || t.version !== m.version) throw e;
    manifest = m;
    tracks = t.tracks;
  }
  onManifest(manifest, tracks);

  const p: Progress = {
    loadedBytes: 0,
    totalBytes: manifest.shards.reduce((a, s) => a + s.bytes, 0),
    shardsReady: 0,
    shardCount: manifest.shards.length,
    tracksReady: 0,
    fromCache: true,
  };
  onProgress({ ...p });
  for (const shard of manifest.shards) {
    const key = `shard:${shard.sha}`;
    let raw = await idbGet<Uint8Array>(key);
    if (!raw) {
      p.fromCache = false;
      const gz = await download(`${base}/data/${shard.file}`, (n) => {
        p.loadedBytes += n;
        onProgress({ ...p });
      });
      raw = await gunzip(gz);
      void idbPut(key, raw);
    } else {
      p.loadedBytes += shard.bytes;
    }
    onShard(raw, shard);
    p.shardsReady++;
    p.tracksReady += shard.tracks;
    onProgress({ ...p });
    // Give the page a frame between shards.
    await new Promise((r) => setTimeout(r, 0));
  }
  void pruneShards(new Set(manifest.shards.map((x) => `shard:${x.sha}`)));
  return manifest;
}

export interface MelodyInfo {
  file: string;
  bytes: number;
  rawBytes: number;
  tracks: number;
  hummable: number;
}

/**
 * Fetches the melody index for humming search (only when first needed),
 * from IndexedDB when cached.
 */
export async function loadMelodyIndex(base: string, onProgress: (loaded: number, total: number) => void): Promise<{ info: MelodyInfo; bytes: Uint8Array; fromCache: boolean }> {
  let info: MelodyInfo;
  try {
    const res = await fetch(`${base}/data/melody.json`, { cache: "no-cache" });
    if (!res.ok) throw new Error(`melody.json ${res.status}`);
    info = (await res.json()) as MelodyInfo;
    void idbPut("melody-info", info);
  } catch (e) {
    const cached = await idbGet<MelodyInfo>("melody-info");
    if (!cached) throw e;
    info = cached;
  }
  const key = `melody:${info.file}`;
  const cached = await idbGet<Uint8Array>(key);
  if (cached) {
    onProgress(info.bytes, info.bytes);
    return { info, bytes: cached, fromCache: true };
  }
  let loaded = 0;
  const gz = await download(`${base}/data/${info.file}`, (n) => {
    loaded += n;
    onProgress(loaded, info.bytes);
  });
  const bytes = await gunzip(gz);
  void idbPut(key, bytes);
  try {
    const db = await openDb();
    const store = db.transaction(STORE, "readwrite").objectStore(STORE);
    const req = store.getAllKeys();
    req.onsuccess = () => {
      for (const k of req.result) if (typeof k === "string" && k.startsWith("melody:") && k !== key) store.delete(k);
    };
  } catch {
    // Nothing to prune.
  }
  return { info, bytes, fromCache: false };
}
