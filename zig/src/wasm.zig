//! WebAssembly bindings. All state lives in this module; JavaScript calls
//! the exported functions and reads results straight out of linear memory.

const std = @import("std");
const core = @import("root.zig");
const fp = core.fingerprint;
const idx_mod = core.index;
const spectrogram = core.spectrogram;

const allocator = std.heap.wasm_allocator;

var pipeline: ?core.pipeline.Pipeline = null;
var params: spectrogram.Params = .{};
var fp_params: fp.Params = .{};
var resampled: []f32 = &.{};
/// Loaded index shards. Tracks are numbered globally across shards.
var shards: std.ArrayList(idx_mod.Index) = .empty;
var shard_ptrs: std.ArrayList(*const idx_mod.Index) = .empty;
var builder: ?idx_mod.Builder = null;
var encoded: []u8 = &.{};
var matcher: idx_mod.Matcher = .{ .allocator = allocator };
var matched: std.ArrayList(u32) = .empty;
var result: idx_mod.MatchResult = .{};
var max_postings: u32 = 4000;

fn getPipeline() !*core.pipeline.Pipeline {
    if (pipeline == null) pipeline = try core.pipeline.Pipeline.init(allocator, params, fp_params);
    return &pipeline.?;
}

// ---- memory -------------------------------------------------------------

export fn sg_alloc(len: usize) ?[*]u8 {
    const buf = allocator.alloc(u8, len) catch return null;
    return buf.ptr;
}

export fn sg_free(ptr: [*]u8, len: usize) void {
    allocator.free(ptr[0..len]);
}

// ---- parameters ---------------------------------------------------------

export fn sg_sample_rate() u32 {
    return params.sample_rate;
}
export fn sg_win() u32 {
    return params.win;
}
export fn sg_hop() u32 {
    return params.hop;
}
export fn sg_bins() u32 {
    return params.bins();
}

/// Overrides the peak and pairing parameters (used by the study).
/// Pass 0 to keep a value.
export fn sg_set_fp_params(max_in_window: u32, fanout: u32, min_prominence_db: f32, dt_max: u32) void {
    if (max_in_window != 0) fp_params.max_in_window = max_in_window;
    if (fanout != 0) fp_params.fanout = fanout;
    if (min_prominence_db != 0) fp_params.min_prominence = min_prominence_db;
    if (dt_max != 0) fp_params.dt_max = @min(dt_max, 63);
    if (pipeline) |*p| p.fp_params = fp_params;
}

/// Sets the lowest frequency bin a peak may sit in (study use).
export fn sg_set_fmin(bin: u32) void {
    fp_params.fmin = @max(1, @min(bin, 200));
    if (pipeline) |*p| p.fp_params = fp_params;
}

export fn sg_set_max_postings(n: u32) void {
    max_postings = n;
}

// ---- resampling ---------------------------------------------------------

/// Resamples to the analysis rate. Returns the output length; read it from
/// `sg_resampled_ptr`. Returns 0 on failure.
export fn sg_resample(input: [*]const f32, n: usize, in_rate: u32) usize {
    const out_len = core.resample.outputLength(n, in_rate, params.sample_rate);
    allocator.free(resampled);
    resampled = &.{};
    resampled = allocator.alloc(f32, out_len) catch return 0;
    core.resample.resample(allocator, input[0..n], in_rate, params.sample_rate, resampled) catch return 0;
    return out_len;
}

export fn sg_resampled_ptr() [*]f32 {
    return resampled.ptr;
}

// ---- fingerprinting -----------------------------------------------------

/// Fingerprints `n` samples at the analysis rate with `shifts` sub-hop
/// passes (1 for indexing, 4 for queries). Returns the hash count, or -1.
export fn sg_fingerprint(samples: [*]const f32, n: usize, shifts: u32) i32 {
    const p = getPipeline() catch return -1;
    p.runShifted(samples[0..n], shifts) catch return -1;
    return @intCast(p.hashes.len);
}

export fn sg_spec_ptr() [*]const f32 {
    return pipeline.?.spec.ptr;
}
export fn sg_spec_frames() u32 {
    return @intCast(pipeline.?.frames);
}
export fn sg_peaks_ptr() [*]const fp.Peak {
    return pipeline.?.peaks.ptr;
}
export fn sg_peaks_len() u32 {
    return @intCast(pipeline.?.peaks.len);
}
export fn sg_hashes_ptr() [*]const fp.Hash {
    return pipeline.?.hashes.ptr;
}
export fn sg_hashes_len() u32 {
    return @intCast(pipeline.?.hashes.len);
}
/// Hashes [0, primary) refer to the peaks in `sg_peaks_ptr`.
export fn sg_hashes_primary() u32 {
    return @intCast(pipeline.?.primary);
}

// ---- building an index --------------------------------------------------

export fn sg_builder_reset() void {
    if (builder) |*b| b.deinit();
    builder = .{ .allocator = allocator };
}

/// Adds the current hashes under `track`. Returns how many were added, or -1.
export fn sg_builder_add(track: u32) i32 {
    const b = &(builder orelse return -1);
    const p = &(pipeline orelse return -1);
    const n = b.add(track, p.hashes) catch return -1;
    return @intCast(n);
}

/// Builds the index, makes it the active index, and encodes it.
/// Returns the encoded length (read from `sg_encoded_ptr`), or -1.
export fn sg_builder_finish() i32 {
    const b = &(builder orelse return -1);
    const header = idx_mod.Header{
        .magic = idx_mod.magic.*,
        .version = idx_mod.version,
        .sample_rate = params.sample_rate,
        .win = params.win,
        .hop = params.hop,
        .num_tracks = 0,
        .num_keys = 0,
        .num_postings = 0,
    };
    const built = b.finish(header) catch return -1;
    b.deinit();
    builder = null;
    clearShards();
    shards.append(allocator, built) catch return -1;
    allocator.free(encoded);
    encoded = &.{};
    encoded = shards.items[0].encode(allocator) catch return -1;
    return @intCast(encoded.len);
}

export fn sg_encoded_ptr() [*]const u8 {
    return encoded.ptr;
}

export fn sg_encoded_free() void {
    allocator.free(encoded);
    encoded = &.{};
}

// ---- loading and matching -----------------------------------------------

fn clearShards() void {
    for (shards.items) |*sh| sh.deinit();
    shards.clearRetainingCapacity();
}

/// Drops every loaded shard.
export fn sg_index_clear() void {
    clearShards();
}

/// Adds an encoded index shard. Returns the number of shards loaded, or a
/// negative error: -1 corrupt or truncated, -2 out of memory, -3 analysis
/// parameters differ from this build's.
export fn sg_index_add(bytes: [*]const u8, len: usize) i32 {
    var l = idx_mod.Index.decode(allocator, bytes[0..len]) catch |e| return switch (e) {
        error.OutOfMemory => -2,
        else => -1,
    };
    if (l.header.sample_rate != params.sample_rate or l.header.win != params.win or l.header.hop != params.hop) {
        l.deinit();
        return -3;
    }
    shards.append(allocator, l) catch {
        l.deinit();
        return -2;
    };
    return @intCast(shards.items.len);
}

/// Replaces all shards with one encoded index. Returns its track count, or
/// a negative error as for `sg_index_add`.
export fn sg_index_load(bytes: [*]const u8, len: usize) i32 {
    clearShards();
    const r = sg_index_add(bytes, len);
    if (r < 0) return r;
    return @intCast(shards.items[0].header.num_tracks);
}

export fn sg_index_shards() u32 {
    return @intCast(shards.items.len);
}
export fn sg_index_tracks() u32 {
    var n: u32 = 0;
    for (shards.items) |sh| n = @max(n, sh.header.num_tracks);
    return n;
}
export fn sg_index_postings() u32 {
    var n: u32 = 0;
    for (shards.items) |sh| n += sh.header.num_postings;
    return n;
}
export fn sg_index_keys() u32 {
    var n: u32 = 0;
    for (shards.items) |sh| n += sh.header.num_keys;
    return n;
}

/// Matches the current hashes against the active index. Returns a pointer
/// to a MatchResult, or null if there is no index or matching failed.
export fn sg_match() ?*const idx_mod.MatchResult {
    if (shards.items.len == 0) return null;
    const p = &(pipeline orelse return null);
    shard_ptrs.clearRetainingCapacity();
    for (shards.items) |*sh| shard_ptrs.append(allocator, sh) catch return null;
    result = matcher.matchShards(shard_ptrs.items, p.hashes, .{ .max_postings_per_key = max_postings }, &matched) catch return null;
    return &result;
}

/// Indices into the current hashes that agree with the best alignment.
export fn sg_matched_ptr() [*]const u32 {
    return matched.items.ptr;
}
export fn sg_matched_len() u32 {
    return @intCast(matched.items.len);
}

var offsets: std.ArrayList(i32) = .empty;

/// Collects (reference frame - query frame) for every posting of `track`
/// hit by the current hashes: the raw material of the offset histogram.
/// Returns the count (read from `sg_offsets_ptr`), or -1.
export fn sg_track_offsets(track: u32) i32 {
    if (shards.items.len == 0) return -1;
    const p = &(pipeline orelse return -1);
    offsets.clearRetainingCapacity();
    for (shards.items) |*i| for (p.hashes) |h| {
        const ps = i.lookup(h.key);
        if (ps.len > max_postings) continue;
        for (ps) |v| {
            if (idx_mod.postingTrack(v) != track) continue;
            const off = @as(i32, @intCast(idx_mod.postingTime(v))) - @as(i32, @intCast(h.t));
            offsets.append(allocator, off) catch return -1;
        }
    };
    return @intCast(offsets.items.len);
}

export fn sg_offsets_ptr() [*]const i32 {
    return offsets.items.ptr;
}

// ---- melody (humming) ---------------------------------------------------

const mel = core.melody;
var mel_params: mel.Params = .{};
var mel_opts: mel.MatchOptions = .{};
var extractor: ?mel.Extractor = null;
var mel_builder: ?mel.Builder = null;
var mel_encoded: std.ArrayList(u8) = .empty;
var mel_bytes: []align(4) u8 = &.{};
var mel_index: mel.Index = .{};
var mel_matcher: mel.Matcher = .{ .allocator = allocator };
var mel_results: []const mel.Candidate = &.{};

fn getExtractor() !*mel.Extractor {
    if (extractor == null) extractor = try mel.Extractor.init(allocator, mel_params);
    return &extractor.?;
}

/// Tuning knobs (study use). Pass 0 to keep a value.
export fn hm_set_params(jump_cost: f32, voicing: f32, harmonic_decay: f32) void {
    if (jump_cost != 0) mel_params.jump_cost = jump_cost;
    if (voicing != 0) mel_params.voicing = voicing;
    if (harmonic_decay != 0) mel_params.harmonic_decay = harmonic_decay;
    if (extractor) |*e| e.params = mel_params;
}

export fn hm_set_match(shortlist: u32, interval_tolerance: f32, gap_penalty: f32, error_cap: f32, rerank: i32) void {
    if (shortlist != 0) mel_opts.shortlist = shortlist;
    if (rerank >= 0) mel_opts.rerank = @intCast(rerank);
    if (interval_tolerance != 0) mel_opts.interval_tolerance = interval_tolerance;
    if (gap_penalty != 0) mel_opts.gap_penalty = gap_penalty;
    if (error_cap != 0) mel_opts.error_cap = error_cap;
}

export fn hm_frame_rate() f32 {
    return mel_params.frameRate();
}
export fn hm_min_midi() f32 {
    return mel_params.min_midi;
}

/// Extracts the melody of `n` samples at the analysis rate. Returns the
/// number of pitch frames, or -1.
export fn hm_extract(samples: [*]const f32, n: usize) i32 {
    const e = getExtractor() catch return -1;
    e.run(samples[0..n]) catch return -1;
    return @intCast(e.track.items.len);
}

export fn hm_track_ptr() [*]const f32 {
    return extractor.?.track.items.ptr;
}
export fn hm_contour_ptr() [*]const u8 {
    return extractor.?.contour.items.ptr;
}
export fn hm_contour_len() u32 {
    return @intCast(extractor.?.contour.items.len);
}
export fn hm_notes_ptr() [*]const mel.Note {
    return extractor.?.notes.items.ptr;
}
export fn hm_notes_len() u32 {
    return @intCast(extractor.?.notes.items.len);
}

export fn hm_builder_reset() void {
    if (mel_builder) |*b| b.deinit();
    mel_builder = .{ .allocator = allocator };
}

/// Adds the last extracted melody as the next track, or an empty entry for
/// a track with no usable melody. Returns 0, or -1.
export fn hm_builder_add(empty: u32) i32 {
    const b = &(mel_builder orelse return -1);
    if (empty != 0) {
        b.add(&.{}, &.{}) catch return -1;
        return 0;
    }
    const e = &(extractor orelse return -1);
    b.add(e.notes.items, e.contour.items) catch return -1;
    return 0;
}

/// Encodes the built index. Returns its length (read from
/// `hm_encoded_ptr`), or -1.
export fn hm_builder_finish() i32 {
    const b = &(mel_builder orelse return -1);
    b.encode(&mel_encoded) catch return -1;
    return @intCast(mel_encoded.items.len);
}
export fn hm_encoded_ptr() [*]const u8 {
    return mel_encoded.items.ptr;
}

/// Loads an encoded melody index (copied). Returns the track count, or -1.
export fn hm_index_load(ptr: [*]const u8, len: usize) i32 {
    allocator.free(mel_bytes);
    mel_bytes = &.{};
    mel_index = .{};
    mel_bytes = allocator.alignedAlloc(u8, .@"4", len) catch return -1;
    @memcpy(mel_bytes, ptr[0..len]);
    mel_index = mel.Index.decode(mel_bytes) catch return -1;
    return @intCast(mel_index.tracks);
}

/// Matches the last extracted melody against the loaded index. Returns the
/// number of ranked candidates (read from `hm_results_ptr`), or -1.
export fn hm_match() i32 {
    const e = &(extractor orelse return -1);
    if (mel_index.tracks == 0) return -1;
    mel_results = mel_matcher.match(mel_index, e.notes.items, e.contour.items, mel_opts) catch return -1;
    return @intCast(mel_results.len);
}
export fn hm_results_ptr() [*]const mel.Candidate {
    return mel_results.ptr;
}
