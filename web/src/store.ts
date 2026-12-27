// Downloads the index once and keeps it in IndexedDB.

export interface TrackInfo {
  id: number;
  title: string;
  artist: string;
  album: string;
  genre: string;
  licence: string;
  licenceUrl: string;
}

export interface Manifest {
  version: string;
  bytes: number;
  tracks: number;
  keys: number;
  postings: number;
  seconds: number;
  hashesPerSecond: number;
  params: { sampleRate: number; win: number; hop: number };
  source: string;
  built: string;
}

interface Stored {
  version: string;
  index: ArrayBuffer;
  tracks: TrackInfo[];
  manifest: Manifest;
}

const DB = "song-id";
const STORE = "files";
const KEY = "index";

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function get(): Promise<Stored | undefined> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const req = db.transaction(STORE, "readonly").objectStore(STORE).get(KEY);
    req.onsuccess = () => resolve(req.result as Stored | undefined);
    req.onerror = () => reject(req.error);
  });
}

async function put(value: Stored): Promise<void> {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).put(value, KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function clearCache(): Promise<void> {
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).delete(KEY);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function download(url: string, total: number, onProgress: (loaded: number, total: number) => void): Promise<ArrayBuffer> {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`could not download ${url} (${res.status})`);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let loaded = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    onProgress(loaded, Math.max(total, loaded));
  }
  const out = new Uint8Array(loaded);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.byteLength;
  }
  return out.buffer;
}

export interface LoadedIndex {
  index: Uint8Array;
  tracks: TrackInfo[];
  manifest: Manifest;
  fromCache: boolean;
}

/** Returns the index, from IndexedDB when it is current, else from the network. */
export async function loadIndex(base: string, onProgress: (loaded: number, total: number) => void): Promise<LoadedIndex> {
  let cached: Stored | undefined;
  try {
    cached = await get();
  } catch {
    cached = undefined; // private mode or IndexedDB disabled
  }
  let manifest: Manifest;
  try {
    const res = await fetch(`${base}data/manifest.json`, { cache: "no-cache" });
    if (!res.ok) throw new Error(`manifest ${res.status}`);
    manifest = (await res.json()) as Manifest;
  } catch (e) {
    if (cached) return { index: new Uint8Array(cached.index), tracks: cached.tracks, manifest: cached.manifest, fromCache: true };
    throw e;
  }
  if (cached && cached.version === manifest.version) {
    return { index: new Uint8Array(cached.index), tracks: cached.tracks, manifest, fromCache: true };
  }
  const [index, tracks] = await Promise.all([
    download(`${base}data/index.sgid?v=${manifest.version}`, manifest.bytes, onProgress),
    fetch(`${base}data/tracks.json?v=${manifest.version}`).then((r) => r.json() as Promise<TrackInfo[]>),
  ]);
  try {
    await put({ version: manifest.version, index, tracks, manifest });
  } catch {
    // Storage full or unavailable: carry on without caching.
  }
  return { index: new Uint8Array(index), tracks, manifest, fromCache: false };
}
