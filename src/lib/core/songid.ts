// Thin TypeScript wrapper around songid.wasm. Works in browsers and Node.

export interface Peak {
  t: number;
  f: number;
  prominence: number;
}

export interface MatchResult {
  track: number;
  score: number;
  offset: number;
  secondTrack: number;
  secondScore: number;
  queryHashes: number;
  candidates: number;
  matched: number;
  thirdTrack: number;
  thirdScore: number;
}

export interface Spectrogram {
  frames: number;
  bins: number;
  /** Row-major, frames x bins, in dB. */
  data: Float32Array;
}

/** Four u32 per hash: key, anchor frame, anchor peak index, target peak index. */
export interface Hashes {
  data: Uint32Array;
  count: number;
  /** Hashes [0, primary) refer to the peaks returned by `peaks()`. */
  primary: number;
}

interface Exports {
  memory: WebAssembly.Memory;
  sg_alloc(len: number): number;
  sg_free(ptr: number, len: number): void;
  sg_sample_rate(): number;
  sg_win(): number;
  sg_hop(): number;
  sg_bins(): number;
  sg_set_fp_params(maxInWindow: number, fanout: number, minProminence: number, dtMax: number): void;
  sg_set_max_postings(n: number): void;
  sg_set_fmin(bin: number): void;
  sg_resample(ptr: number, n: number, inRate: number): number;
  sg_resampled_ptr(): number;
  sg_fingerprint(ptr: number, n: number, shifts: number): number;
  sg_spec_ptr(): number;
  sg_spec_frames(): number;
  sg_peaks_ptr(): number;
  sg_peaks_len(): number;
  sg_hashes_ptr(): number;
  sg_hashes_len(): number;
  sg_hashes_primary(): number;
  sg_builder_reset(): void;
  sg_builder_add(track: number): number;
  sg_builder_finish(): number;
  sg_encoded_ptr(): number;
  sg_encoded_free(): void;
  sg_index_load(ptr: number, len: number): number;
  sg_index_add(ptr: number, len: number): number;
  sg_index_clear(): void;
  sg_index_shards(): number;
  sg_index_tracks(): number;
  sg_index_postings(): number;
  sg_index_keys(): number;
  sg_match(): number;
  sg_matched_ptr(): number;
  sg_matched_len(): number;
  sg_track_offsets(track: number): number;
  sg_offsets_ptr(): number;
  hm_set_params(jumpCost: number, voicing: number, harmonicDecay: number): void;
  hm_set_match(shortlist: number, intervalTolerance: number, gapPenalty: number, errorCap: number, rerank: number): void;
  hm_frame_rate(): number;
  hm_min_midi(): number;
  hm_extract(ptr: number, n: number): number;
  hm_track_ptr(): number;
  hm_contour_ptr(): number;
  hm_contour_len(): number;
  hm_notes_ptr(): number;
  hm_notes_len(): number;
  hm_builder_reset(): void;
  hm_builder_add(empty: number): number;
  hm_builder_finish(): number;
  hm_encoded_ptr(): number;
  hm_index_load(ptr: number, len: number): number;
  hm_match(): number;
  hm_results_ptr(): number;
}

/** A note of an extracted melody. */
export interface Note {
  /** MIDI pitch. */
  midi: number;
  /** Start and length in contour frames (10 per second). */
  start: number;
  len: number;
}

export interface Melody {
  /** Pitch per analysis frame in MIDI units, 0 where unvoiced. */
  track: Float32Array;
  frameRate: number;
  /** Pitch every 100 ms in fifths of a semitone above `minMidi`; 255 = none. */
  contour: Uint8Array;
  minMidi: number;
  notes: Note[];
}

export interface MelodyCandidate {
  track: number;
  /** Mean pitch error in semitones after alignment; lower is better. */
  cost: number;
  noteScore: number;
  /** Where the hum starts in the song, in seconds, and how much slower the song is. */
  start: number;
  scale: number;
  /** Semitones the hum is above the song. */
  transpose: number;
}

export class SongId {
  private readonly x: Exports;

  private constructor(instance: WebAssembly.Instance) {
    this.x = instance.exports as unknown as Exports;
  }

  static async load(source: BufferSource | Response | PromiseLike<Response>): Promise<SongId> {
    const resolved = await source;
    let instance: WebAssembly.Instance;
    if (resolved instanceof Response) {
      if (typeof WebAssembly.instantiateStreaming === "function" && resolved.headers.get("content-type")?.includes("wasm")) {
        instance = (await WebAssembly.instantiateStreaming(resolved, {})).instance;
      } else {
        instance = (await WebAssembly.instantiate(await resolved.arrayBuffer(), {})).instance;
      }
    } else {
      instance = (await WebAssembly.instantiate(resolved, {})).instance;
    }
    return new SongId(instance);
  }

  get sampleRate(): number {
    return this.x.sg_sample_rate();
  }
  get hop(): number {
    return this.x.sg_hop();
  }
  get win(): number {
    return this.x.sg_win();
  }
  get bins(): number {
    return this.x.sg_bins();
  }
  /** Seconds per spectrogram frame. */
  get frameSeconds(): number {
    return this.hop / this.sampleRate;
  }

  private buffer(): ArrayBuffer {
    return this.x.memory.buffer;
  }

  private withBytes<T>(bytes: Uint8Array, fn: (ptr: number) => T): T {
    const ptr = this.x.sg_alloc(bytes.byteLength);
    if (ptr === 0) throw new Error("songid: out of memory");
    try {
      new Uint8Array(this.buffer(), ptr, bytes.byteLength).set(bytes);
      return fn(ptr);
    } finally {
      this.x.sg_free(ptr, bytes.byteLength);
    }
  }

  private withSamples<T>(samples: Float32Array, fn: (ptr: number) => T): T {
    return this.withBytes(new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength), fn);
  }

  setFingerprintParams(p: { maxInWindow?: number; fanout?: number; minProminence?: number; dtMax?: number }): void {
    this.x.sg_set_fp_params(p.maxInWindow ?? 0, p.fanout ?? 0, p.minProminence ?? 0, p.dtMax ?? 0);
  }

  /** Lowest frequency bin a peak may sit in (10.8 Hz per bin). */
  setMinBin(bin: number): void {
    this.x.sg_set_fmin(bin);
  }

  setMaxPostingsPerKey(n: number): void {
    this.x.sg_set_max_postings(n);
  }

  /** Resamples mono audio to the analysis rate. */
  resample(samples: Float32Array, inRate: number): Float32Array {
    if (inRate === this.sampleRate) return samples.slice();
    const n = this.withSamples(samples, (ptr) => this.x.sg_resample(ptr, samples.length, inRate));
    if (n === 0 && samples.length > 0) throw new Error("songid: resample failed");
    return new Float32Array(this.buffer(), this.x.sg_resampled_ptr(), n).slice();
  }

  /**
   * Computes the spectrogram, peaks and hashes for mono audio at the
   * analysis rate. Use shifts = 1 when indexing and 4 for queries.
   */
  fingerprint(samples: Float32Array, shifts = 1): number {
    const n = this.withSamples(samples, (ptr) => this.x.sg_fingerprint(ptr, samples.length, shifts));
    if (n < 0) throw new Error("songid: fingerprint failed");
    return n;
  }

  spectrogram(): Spectrogram {
    const frames = this.x.sg_spec_frames();
    const bins = this.bins;
    const data = new Float32Array(this.buffer(), this.x.sg_spec_ptr(), frames * bins).slice();
    return { frames, bins, data };
  }

  peaks(): Peak[] {
    const n = this.x.sg_peaks_len();
    const ptr = this.x.sg_peaks_ptr();
    const u = new Uint32Array(this.buffer(), ptr, n * 3);
    const f = new Float32Array(this.buffer(), ptr, n * 3);
    const out: Peak[] = new Array(n);
    for (let i = 0; i < n; i++) out[i] = { t: u[3 * i], f: u[3 * i + 1], prominence: f[3 * i + 2] };
    return out;
  }

  hashes(): Hashes {
    const count = this.x.sg_hashes_len();
    const data = new Uint32Array(this.buffer(), this.x.sg_hashes_ptr(), count * 4).slice();
    return { data, count, primary: this.x.sg_hashes_primary() };
  }

  builderReset(): void {
    this.x.sg_builder_reset();
  }

  /** Adds the hashes from the last `fingerprint` call under `track`. */
  builderAdd(track: number): number {
    const n = this.x.sg_builder_add(track);
    if (n < 0) throw new Error("songid: builder add failed (call builderReset first?)");
    return n;
  }

  /** Builds the index, makes it active, and returns its encoding. */
  builderFinish(): Uint8Array {
    const n = this.x.sg_builder_finish();
    if (n < 0) throw new Error("songid: builder finish failed");
    const bytes = new Uint8Array(this.buffer(), this.x.sg_encoded_ptr(), n).slice();
    this.x.sg_encoded_free();
    return bytes;
  }

  /** Loads an encoded index. Returns its track count. */
  loadIndex(bytes: Uint8Array): number {
    const r = this.withBytes(bytes, (ptr) => this.x.sg_index_load(ptr, bytes.byteLength));
    if (r === -3) throw new Error("songid: index was built with different analysis parameters");
    if (r === -2) throw new Error("songid: out of memory loading index");
    if (r < 0) throw new Error("songid: index file is corrupt or truncated");
    return r;
  }

  /** Adds an encoded index shard (tracks numbered globally). Returns the shard count. */
  addIndexShard(bytes: Uint8Array): number {
    const r = this.withBytes(bytes, (ptr) => this.x.sg_index_add(ptr, bytes.byteLength));
    if (r === -3) throw new Error("songid: index was built with different analysis parameters");
    if (r === -2) throw new Error("songid: out of memory loading index");
    if (r < 0) throw new Error("songid: index file is corrupt or truncated");
    return r;
  }

  clearIndex(): void {
    this.x.sg_index_clear();
  }

  indexStats(): { tracks: number; keys: number; postings: number; shards: number } {
    return {
      tracks: this.x.sg_index_tracks(),
      keys: this.x.sg_index_keys(),
      postings: this.x.sg_index_postings(),
      shards: this.x.sg_index_shards(),
    };
  }

  /** Matches the hashes from the last `fingerprint` call against the index. */
  match(): MatchResult | null {
    const ptr = this.x.sg_match();
    if (ptr === 0) return null;
    const i = new Int32Array(this.buffer(), ptr, 10);
    return {
      track: i[0],
      score: i[1] >>> 0,
      offset: i[2],
      secondTrack: i[3],
      secondScore: i[4] >>> 0,
      queryHashes: i[5] >>> 0,
      candidates: i[6] >>> 0,
      matched: i[7] >>> 0,
      thirdTrack: i[8],
      thirdScore: i[9] >>> 0,
    };
  }

  /**
   * Time offsets (reference frame minus query frame) of every index hit on
   * `track` for the current hashes. A true match piles up at one offset.
   */
  trackOffsets(track: number): Int32Array {
    const n = this.x.sg_track_offsets(track);
    if (n < 0) throw new Error("songid: no index or fingerprint");
    return new Int32Array(this.buffer(), this.x.sg_offsets_ptr(), n).slice();
  }

  // ---- melody (humming) ----

  setMelodyParams(p: { jumpCost?: number; voicing?: number; harmonicDecay?: number }): void {
    this.x.hm_set_params(p.jumpCost ?? 0, p.voicing ?? 0, p.harmonicDecay ?? 0);
  }

  setMelodyMatch(p: { shortlist?: number; intervalTolerance?: number; gapPenalty?: number; errorCap?: number; rerank?: number }): void {
    this.x.hm_set_match(p.shortlist ?? 0, p.intervalTolerance ?? 0, p.gapPenalty ?? 0, p.errorCap ?? 0, p.rerank ?? -1);
  }

  /** Extracts the predominant melody of samples at the analysis rate. */
  extractMelody(samples: Float32Array): Melody {
    const frames = this.withSamples(samples, (ptr) => this.x.hm_extract(ptr, samples.length));
    if (frames < 0) throw new Error("songid: melody extraction failed");
    const minMidi = this.x.hm_min_midi();
    const track = new Float32Array(this.buffer(), this.x.hm_track_ptr(), frames).slice();
    const contour = new Uint8Array(this.buffer(), this.x.hm_contour_ptr(), this.x.hm_contour_len()).slice();
    const raw = new Uint8Array(this.buffer(), this.x.hm_notes_ptr(), 3 * this.x.hm_notes_len());
    const notes: Note[] = [];
    let at = 0;
    for (let i = 0; i < raw.length; i += 3) {
      at += raw[i + 2];
      notes.push({ midi: minMidi + raw[i] / 5, start: at, len: raw[i + 1] });
      at += raw[i + 1];
    }
    return { track, frameRate: this.x.hm_frame_rate(), contour, minMidi, notes };
  }

  melodyBuilderReset(): void {
    this.x.hm_builder_reset();
  }

  /** Adds the last extracted melody as the next track, or an empty entry. */
  melodyBuilderAdd(empty = false): void {
    if (this.x.hm_builder_add(empty ? 1 : 0) < 0) throw new Error("songid: melody builder failed");
  }

  melodyBuilderFinish(): Uint8Array {
    const n = this.x.hm_builder_finish();
    if (n < 0) throw new Error("songid: melody encode failed");
    return new Uint8Array(this.buffer(), this.x.hm_encoded_ptr(), n).slice();
  }

  loadMelodyIndex(bytes: Uint8Array): number {
    const n = this.withBytes(bytes, (ptr) => this.x.hm_index_load(ptr, bytes.byteLength));
    if (n < 0) throw new Error("songid: bad melody index");
    return n;
  }

  /** Ranks indexed songs against the last extracted melody, best first. */
  matchMelody(): MelodyCandidate[] {
    const n = this.x.hm_match();
    if (n < 0) return [];
    const u = new Uint32Array(this.buffer(), this.x.hm_results_ptr(), n * 6);
    const f = new Float32Array(this.buffer(), this.x.hm_results_ptr(), n * 6);
    const out: MelodyCandidate[] = [];
    for (let i = 0; i < n; i++) {
      out.push({ track: u[i * 6], cost: f[i * 6 + 1], noteScore: f[i * 6 + 2], start: f[i * 6 + 3] / 10, scale: f[i * 6 + 4], transpose: f[i * 6 + 5] });
    }
    return out;
  }

  get melodyMinMidi(): number {
    return this.x.hm_min_midi();
  }

  /** Indices of query hashes that agree with the last match's alignment. */
  matchedHashes(): Uint32Array {
    return new Uint32Array(this.buffer(), this.x.sg_matched_ptr(), this.x.sg_matched_len()).slice();
  }
}

/**
 * Decision rule for reporting a match. Thresholds come from the
 * false-positive analysis in STUDY.md.
 */
export const DEFAULT_ACCEPT = { minScore: 14, minRatio: 2.5 };

export function isConfident(r: MatchResult | null, rule = DEFAULT_ACCEPT): boolean {
  if (!r || r.track < 0) return false;
  return r.score >= rule.minScore && r.score >= rule.minRatio * Math.max(1, r.secondScore);
}

/**
 * Decision rule for calling a hum a match: a low pitch error that is
 * clearly below the runner-up's. From the humming study (HUMMING.md).
 */
export const DEFAULT_HUM_ACCEPT = { maxCost: 0.9, minMargin: 0.34 };

export function isHumConfident(ranked: MelodyCandidate[], rule = DEFAULT_HUM_ACCEPT): boolean {
  if (ranked.length === 0) return false;
  const second = ranked.length > 1 ? ranked[1].cost : Infinity;
  return ranked[0].cost <= rule.maxCost && second - ranked[0].cost >= rule.minMargin;
}
