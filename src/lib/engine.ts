// The recognition engine on the page: songid.wasm plus the index shards.

import { SongId, isConfident, isHumConfident, type MatchResult, type Melody, type MelodyCandidate } from "$lib/core/songid.ts";
import { loadIndex, loadMelodyIndex, type Manifest, type MelodyInfo, type Progress, type TrackInfo } from "$lib/store.ts";
import { randomSinger, renderHum, sing, type MelNote } from "$lib/core/hum.ts";
import { mulberry32 } from "$lib/core/synth.ts";

export interface Candidate {
  track: TrackInfo;
  score: number;
}

export interface Analysis {
  result: MatchResult | null;
  confident: boolean;
  seconds: number;
  ms: number;
}

export interface HumGuess extends MelodyCandidate {
  info: TrackInfo;
}

export interface HumAnalysis {
  guesses: HumGuess[];
  confident: boolean;
  melody: Melody;
  ms: number;
}

export class Engine {
  songid: SongId | null = null;
  manifest: Manifest | null = null;
  tracks: TrackInfo[] = [];
  shardsReady = 0;
  ready: Promise<void>;
  private resolveReady!: () => void;
  firstShard: Promise<void>;
  private resolveFirst!: () => void;

  constructor() {
    this.ready = new Promise((r) => (this.resolveReady = r));
    this.firstShard = new Promise((r) => (this.resolveFirst = r));
  }

  async start(base: string, onProgress: (p: Progress, m: Manifest | null) => void): Promise<void> {
    this.songid = await SongId.load(fetch(`${base}/songid.wasm`));
    await loadIndex(
      base,
      (m, tracks) => {
        this.manifest = m;
        this.tracks = tracks;
      },
      (bytes) => {
        this.songid!.addIndexShard(bytes);
        this.shardsReady++;
        if (this.shardsReady === 1) this.resolveFirst();
      },
      (p) => onProgress(p, this.manifest),
    );
    this.resolveReady();
  }

  get allLoaded(): boolean {
    return !!this.manifest && this.shardsReady === this.manifest.shards.length;
  }

  /** Fingerprints audio at any sample rate and matches it. */
  analyze(samples: Float32Array, rate: number): Analysis {
    const s = this.songid!;
    const t0 = performance.now();
    const x = rate === s.sampleRate ? samples : s.resample(samples, rate);
    s.fingerprint(x, 4);
    const result = this.shardsReady > 0 ? s.match() : null;
    return { result, confident: isConfident(result), seconds: x.length / s.sampleRate, ms: performance.now() - t0 };
  }

  // ---- humming ----

  melodyInfo: MelodyInfo | null = null;
  private melodyBytes: Uint8Array | null = null;
  private melodyLoad: Promise<void> | null = null;

  /** Downloads (or reads from cache) the melody index, once. */
  loadMelody(base: string, onProgress: (loaded: number, total: number, fromCache: boolean) => void): Promise<void> {
    this.melodyLoad ??= (async () => {
      await this.firstShard; // the WASM module is loaded by then
      const r = await loadMelodyIndex(base, (l, t) => onProgress(l, t, false));
      this.songid!.loadMelodyIndex(r.bytes);
      this.melodyBytes = r.bytes;
      this.melodyInfo = r.info;
      onProgress(r.info.bytes, r.info.bytes, r.fromCache);
    })();
    this.melodyLoad.catch(() => (this.melodyLoad = null));
    return this.melodyLoad;
  }

  get melodyReady(): boolean {
    return this.melodyBytes !== null;
  }

  /** Pitch track of audio at any rate, for the live view. */
  pitch(samples: Float32Array, rate: number): Melody {
    const s = this.songid!;
    return s.extractMelody(rate === s.sampleRate ? samples : s.resample(samples, rate));
  }

  /** Extracts the melody of a hum and ranks the songs. */
  hum(samples: Float32Array, rate: number): HumAnalysis {
    const s = this.songid!;
    const t0 = performance.now();
    const melody = this.pitch(samples, rate);
    const ranked = s.matchMelody().filter((c) => Number.isFinite(c.cost));
    const guesses = ranked.slice(0, 5).map((c) => ({ ...c, info: this.tracks[c.track] }));
    return { guesses, confident: isHumConfident(ranked), melody, ms: performance.now() - t0 };
  }

  /** A track's notes as stored in the melody index (seconds). */
  trackNotes(track: number): MelNote[] {
    const b = this.melodyBytes;
    if (!b) return [];
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const n = v.getUint32(8, true);
    if (track >= n) return [];
    const lo = v.getUint32(12 + track * 4, true);
    const hi = v.getUint32(12 + (track + 1) * 4, true);
    const body = 12 + 2 * (n + 1) * 4;
    const minMidi = this.songid!.melodyMinMidi;
    const out: MelNote[] = [];
    let at = 0;
    for (let i = lo; i < hi; i++) {
      const o = body + i * 3;
      at += b[o + 2];
      out.push({ midi: minMidi + b[o] / 5, start: at / 10, dur: b[o + 1] / 10 });
      at += b[o + 1];
    }
    return out;
  }

  /** A track's contour from the melody index (10 per second, 255 = none). */
  trackContour(track: number): Uint8Array {
    const b = this.melodyBytes;
    if (!b) return new Uint8Array();
    const v = new DataView(b.buffer, b.byteOffset, b.byteLength);
    const n = v.getUint32(8, true);
    const off = 12 + (n + 1) * 4;
    const lo = v.getUint32(off + track * 4, true);
    const hi = v.getUint32(off + (track + 1) * 4, true);
    const nn = v.getUint32(12 + n * 4, true);
    const body = 12 + 2 * (n + 1) * 4 + nn * 3;
    return b.subarray(body + lo, body + hi);
  }

  /** Synthesises someone humming ~12 s of a track's melody, for the demo. */
  hummedSample(track: number, seed = Date.now()): Float32Array {
    const rand = mulberry32(seed);
    const notes = this.trackNotes(track);
    if (!notes.length) return new Float32Array();
    const end = notes[notes.length - 1].start;
    const from = rand() * Math.max(0, end - 14);
    const part = notes.filter((n) => n.start >= from && n.start + n.dur <= from + 12);
    return renderHum(sing(part, randomSinger(rand, "careful"), rand), this.songid!.sampleRate, rand);
  }

  candidates(r: MatchResult | null): Candidate[] {
    if (!r) return [];
    const out: Candidate[] = [];
    for (const [t, score] of [[r.track, r.score], [r.secondTrack, r.secondScore], [r.thirdTrack, r.thirdScore]] as const) {
      if (t >= 0 && score > 0 && this.tracks[t]) out.push({ track: this.tracks[t], score });
    }
    return out;
  }
}
