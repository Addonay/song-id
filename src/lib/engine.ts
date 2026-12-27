// The recognition engine on the page: songid.wasm plus the index shards.

import { SongId, isConfident, type MatchResult } from "$lib/core/songid.ts";
import { loadIndex, type Manifest, type Progress, type TrackInfo } from "$lib/store.ts";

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

  candidates(r: MatchResult | null): Candidate[] {
    if (!r) return [];
    const out: Candidate[] = [];
    for (const [t, score] of [[r.track, r.score], [r.secondTrack, r.secondScore], [r.thirdTrack, r.thirdScore]] as const) {
      if (t >= 0 && score > 0 && this.tracks[t]) out.push({ track: this.tracks[t], score });
    }
    return out;
  }
}
