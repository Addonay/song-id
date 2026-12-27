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
