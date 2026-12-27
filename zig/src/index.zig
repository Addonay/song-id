//! The track index: an inverted file from 24-bit hash keys to
//! (track, frame) postings, its compact on-disk encoding, and the matcher.

const std = @import("std");
const fp = @import("fingerprint.zig");

pub const max_tracks = 1 << 12;
pub const max_frames = 1 << 12;
pub const magic = "SGID";
pub const version: u32 = 1;

pub const Header = extern struct {
    magic: [4]u8,
    version: u32,
    sample_rate: u32,
    win: u32,
    hop: u32,
    num_tracks: u32,
    num_keys: u32,
    num_postings: u32,
};

pub fn posting(track: u32, t: u32) u32 {
    return (track << 12) | t;
}
pub fn postingTrack(v: u32) u32 {
    return v >> 12;
}
pub fn postingTime(v: u32) u32 {
    return v & 0xfff;
}

/// Collects (key, track, frame) triples for many tracks.
pub const Builder = struct {
    allocator: std.mem.Allocator,
    items: std.ArrayList(u64) = .empty,
    num_tracks: u32 = 0,

    pub fn deinit(self: *Builder) void {
        self.items.deinit(self.allocator);
        self.* = undefined;
    }

    /// Adds a track's hashes. Hashes past `max_frames` are skipped.
    /// Returns how many were added.
    pub fn add(self: *Builder, track: u32, hashes: []const fp.Hash) !u32 {
        if (track >= max_tracks) return error.TooManyTracks;
        self.num_tracks = @max(self.num_tracks, track + 1);
        var n: u32 = 0;
        for (hashes) |h| {
            if (h.t >= max_frames) continue;
            try self.items.append(self.allocator, (@as(u64, h.key) << 24) | posting(track, h.t));
            n += 1;
        }
        return n;
    }

    /// Sorts the postings and builds a searchable index.
    pub fn finish(self: *Builder, header: Header) !Index {
        const a = self.allocator;
        std.sort.pdq(u64, self.items.items, {}, std.sort.asc(u64));
        // Drop exact duplicates (same key, track and frame).
        var w: usize = 0;
        for (self.items.items, 0..) |v, i| {
            if (i > 0 and v == self.items.items[w - 1]) continue;
            self.items.items[w] = v;
            w += 1;
        }
        const items = self.items.items[0..w];
        var num_keys: usize = 0;
        for (items, 0..) |v, i| {
            if (i == 0 or (v >> 24) != (items[i - 1] >> 24)) num_keys += 1;
        }
        var idx = try Index.alloc(a, num_keys, items.len);
        errdefer idx.deinit();
        var k: usize = 0;
        for (items, 0..) |v, i| {
            const key: u32 = @intCast(v >> 24);
            if (i == 0 or key != idx.keys[k - 1]) {
                idx.keys[k] = key;
                idx.starts[k] = @intCast(i);
                k += 1;
            }
            idx.postings[i] = @intCast(v & 0xffffff);
        }
        idx.starts[num_keys] = @intCast(items.len);
        idx.header = header;
        idx.header.num_tracks = self.num_tracks;
        idx.header.num_keys = @intCast(num_keys);
        idx.header.num_postings = @intCast(items.len);
        idx.buildBuckets();
        return idx;
    }
};

pub const Index = struct {
    allocator: std.mem.Allocator,
    header: Header,
    /// Distinct keys, ascending.
    keys: []u32,
    /// Postings of keys[i] are postings[starts[i]..starts[i + 1]].
    starts: []u32,
    postings: []u32,
    /// keys[buckets[b]..buckets[b + 1]] are the keys whose top 16 bits are b.
    buckets: []u32,

    fn alloc(a: std.mem.Allocator, num_keys: usize, num_postings: usize) !Index {
        const keys = try a.alloc(u32, num_keys);
        errdefer a.free(keys);
        const starts = try a.alloc(u32, num_keys + 1);
        errdefer a.free(starts);
        const postings = try a.alloc(u32, num_postings);
        errdefer a.free(postings);
        const buckets = try a.alloc(u32, (1 << 16) + 1);
        return .{ .allocator = a, .header = undefined, .keys = keys, .starts = starts, .postings = postings, .buckets = buckets };
    }

    pub fn deinit(self: *Index) void {
        self.allocator.free(self.keys);
        self.allocator.free(self.starts);
        self.allocator.free(self.postings);
        self.allocator.free(self.buckets);
        self.* = undefined;
    }

    fn buildBuckets(self: *Index) void {
        var k: usize = 0;
        for (0..(1 << 16) + 1) |b| {
            while (k < self.keys.len and (self.keys[k] >> 8) < b) k += 1;
            self.buckets[b] = @intCast(k);
        }
    }

    pub fn lookup(self: *const Index, key: u32) []const u32 {
        const b = key >> 8;
        if (b >= (1 << 16)) return &.{};
        var lo: usize = self.buckets[b];
        var hi: usize = self.buckets[b + 1];
        while (lo < hi) {
            const mid = (lo + hi) / 2;
            if (self.keys[mid] < key) lo = mid + 1 else hi = mid;
        }
        if (lo < self.buckets[b + 1] and self.keys[lo] == key) {
            return self.postings[self.starts[lo]..self.starts[lo + 1]];
        }
        return &.{};
    }

    /// Encoding: header, then per key: varint(key delta), varint(count),
    /// and `count` postings of 3 bytes each (little-endian).
    pub fn encode(self: *const Index, a: std.mem.Allocator) ![]u8 {
        var out: std.ArrayList(u8) = .empty;
        errdefer out.deinit(a);
        try out.appendSlice(a, std.mem.asBytes(&self.header));
        var prev: u32 = 0;
        for (self.keys, 0..) |key, i| {
            try writeVarint(&out, a, key - prev);
            prev = key;
            const ps = self.postings[self.starts[i]..self.starts[i + 1]];
            try writeVarint(&out, a, @intCast(ps.len));
            for (ps) |v| {
                try out.append(a, @truncate(v));
                try out.append(a, @truncate(v >> 8));
                try out.append(a, @truncate(v >> 16));
            }
        }
        return try out.toOwnedSlice(a);
    }

    pub fn decode(a: std.mem.Allocator, bytes: []const u8) !Index {
        if (bytes.len < @sizeOf(Header)) return error.Truncated;
        var header: Header = undefined;
        @memcpy(std.mem.asBytes(&header), bytes[0..@sizeOf(Header)]);
        if (!std.mem.eql(u8, &header.magic, magic)) return error.BadMagic;
        if (header.version != version) return error.BadVersion;
        var idx = try Index.alloc(a, header.num_keys, header.num_postings);
        errdefer idx.deinit();
        idx.header = header;
        var pos: usize = @sizeOf(Header);
        var prev: u32 = 0;
        var n: usize = 0;
        for (0..header.num_keys) |i| {
            prev += try readVarint(bytes, &pos);
            idx.keys[i] = prev;
            idx.starts[i] = @intCast(n);
            const count = try readVarint(bytes, &pos);
            if (n + count > header.num_postings) return error.Corrupt;
            if (pos + 3 * @as(usize, count) > bytes.len) return error.Truncated;
            for (0..count) |_| {
                idx.postings[n] = @as(u32, bytes[pos]) | (@as(u32, bytes[pos + 1]) << 8) | (@as(u32, bytes[pos + 2]) << 16);
                pos += 3;
                n += 1;
            }
        }
        if (n != header.num_postings) return error.Corrupt;
        idx.starts[header.num_keys] = @intCast(n);
        idx.buildBuckets();
        return idx;
    }
};

fn writeVarint(out: *std.ArrayList(u8), a: std.mem.Allocator, value: u32) !void {
    var v = value;
    while (v >= 0x80) : (v >>= 7) try out.append(a, @as(u8, @truncate(v)) | 0x80);
    try out.append(a, @truncate(v));
}

fn readVarint(bytes: []const u8, pos: *usize) !u32 {
    var result: u32 = 0;
    var shift: u5 = 0;
    while (true) {
        if (pos.* >= bytes.len) return error.Truncated;
        const b = bytes[pos.*];
        pos.* += 1;
        result |= @as(u32, b & 0x7f) << shift;
        if (b & 0x80 == 0) return result;
        if (shift >= 28) return error.Corrupt;
        shift += 7;
    }
}

pub const MatchResult = extern struct {
    /// Best track, or -1 if nothing matched.
    track: i32 = -1,
    /// Aligned hash count for the best track (offset bins t-1, t, t+1).
    score: u32 = 0,
    /// Frame offset of the query within the track (ref frame - query frame).
    offset: i32 = 0,
    second_track: i32 = -1,
    second_score: u32 = 0,
    query_hashes: u32 = 0,
    /// Postings visited.
    candidates: u32 = 0,
    /// Query hashes that agree with the best alignment.
    matched: u32 = 0,
    third_track: i32 = -1,
    third_score: u32 = 0,
};

pub const MatchOptions = struct {
    /// Keys with more postings than this are skipped as uninformative.
    max_postings_per_key: u32 = 4000,
};

/// Reusable scratch space for matching.
pub const Matcher = struct {
    allocator: std.mem.Allocator,
    slots_key: []u32 = &.{},
    slots_count: []u32 = &.{},
    best_score: []u32 = &.{},
    best_offset: []i32 = &.{},

    const empty: u32 = 0xffff_ffff;
    const offset_bias: i32 = 1 << 13;

    pub fn deinit(self: *Matcher) void {
        self.allocator.free(self.slots_key);
        self.allocator.free(self.slots_count);
        self.allocator.free(self.best_score);
        self.allocator.free(self.best_offset);
        self.* = undefined;
    }

    fn slot(self: *Matcher, key: u32) usize {
        const mask = self.slots_key.len - 1;
        var i: usize = (key *% 0x9E3779B1) & mask;
        while (self.slots_key[i] != empty and self.slots_key[i] != key) i = (i + 1) & mask;
        return i;
    }

    fn get(self: *Matcher, key: u32) u32 {
        const i = self.slot(key);
        return if (self.slots_key[i] == key) self.slots_count[i] else 0;
    }

    /// Scores every (track, offset) pair. `matched_out` receives the indices
    /// of query hashes that agree with the winning alignment.
    pub fn match(self: *Matcher, idx: *const Index, query: []const fp.Hash, opts: MatchOptions, matched_out: *std.ArrayList(u32)) !MatchResult {
        return self.matchShards(&.{idx}, query, opts, matched_out);
    }

    /// Like `match`, over several indexes (shards) holding disjoint tracks
    /// numbered in one global space.
    pub fn matchShards(self: *Matcher, shards: []const *const Index, query: []const fp.Hash, opts: MatchOptions, matched_out: *std.ArrayList(u32)) !MatchResult {
        const a = self.allocator;
        var res = MatchResult{ .query_hashes = @intCast(query.len) };
        matched_out.clearRetainingCapacity();

        var total: usize = 0;
        var nt: u32 = 0;
        for (shards) |idx| {
            nt = @max(nt, idx.header.num_tracks);
            for (query) |h| {
                const ps = idx.lookup(h.key);
                if (ps.len <= opts.max_postings_per_key) total += ps.len;
            }
        }
        res.candidates = @intCast(total);
        if (total == 0) return res;

        const cap = std.math.ceilPowerOfTwo(usize, @max(1024, total * 2)) catch return error.OutOfMemory;
        if (self.slots_key.len < cap) {
            a.free(self.slots_key);
            a.free(self.slots_count);
            self.slots_key = &.{};
            self.slots_count = &.{};
            self.slots_key = try a.alloc(u32, cap);
            self.slots_count = try a.alloc(u32, cap);
        }
        // Use exactly `cap` slots so the mask is right.
        const keys_all = self.slots_key;
        const counts_all = self.slots_count;
        self.slots_key = keys_all[0..cap];
        self.slots_count = counts_all[0..cap];
        defer {
            self.slots_key = keys_all;
            self.slots_count = counts_all;
        }
        @memset(self.slots_key, empty);

        if (self.best_score.len < nt) {
            a.free(self.best_score);
            a.free(self.best_offset);
            self.best_score = &.{};
            self.best_offset = &.{};
            self.best_score = try a.alloc(u32, nt);
            self.best_offset = try a.alloc(i32, nt);
        }
        @memset(self.best_score[0..nt], 0);

        for (shards) |idx| for (query) |h| {
            const ps = idx.lookup(h.key);
            if (ps.len > opts.max_postings_per_key) continue;
            for (ps) |v| {
                const off: i32 = @as(i32, @intCast(postingTime(v))) - @as(i32, @intCast(h.t));
                const k = (postingTrack(v) << 14) | @as(u32, @intCast(off + offset_bias));
                const i = self.slot(k);
                if (self.slots_key[i] != k) {
                    self.slots_key[i] = k;
                    self.slots_count[i] = 0;
                }
                self.slots_count[i] += 1;
            }
        };

        // Smooth over neighbouring offsets to absorb one-frame jitter.
        for (self.slots_key, 0..) |k, i| {
            if (k == empty) continue;
            const s = self.slots_count[i] + self.get(k -% 1) + self.get(k +% 1);
            const track = k >> 14;
            if (s > self.best_score[track]) {
                self.best_score[track] = s;
                self.best_offset[track] = @as(i32, @intCast(k & 0x3fff)) - offset_bias;
            }
        }
        for (self.best_score[0..nt], 0..) |s, t| {
            if (s > res.score) {
                res.third_score = res.second_score;
                res.third_track = res.second_track;
                res.second_score = res.score;
                res.second_track = res.track;
                res.score = s;
                res.track = @intCast(t);
            } else if (s > res.second_score) {
                res.third_score = res.second_score;
                res.third_track = res.second_track;
                res.second_score = s;
                res.second_track = @intCast(t);
            } else if (s > res.third_score) {
                res.third_score = s;
                res.third_track = @intCast(t);
            }
        }
        if (res.track < 0) return res;
        const best: u32 = @intCast(res.track);
        res.offset = self.best_offset[best];

        for (query, 0..) |h, qi| {
            found: for (shards) |idx| {
                const ps = idx.lookup(h.key);
                if (ps.len > opts.max_postings_per_key) continue;
                for (ps) |v| {
                    if (postingTrack(v) != best) continue;
                    const off: i32 = @as(i32, @intCast(postingTime(v))) - @as(i32, @intCast(h.t));
                    if (@abs(off - res.offset) <= 1) {
                        try matched_out.append(a, @intCast(qi));
                        break :found;
                    }
                }
            }
        }
        res.matched = @intCast(matched_out.items.len);
        return res;
    }
};

fn testHeader() Header {
    return .{ .magic = magic.*, .version = version, .sample_rate = 11025, .win = 1024, .hop = 512, .num_tracks = 0, .num_keys = 0, .num_postings = 0 };
}

test "build, encode, decode and look up" {
    const a = std.testing.allocator;
    var b = Builder{ .allocator = a };
    defer b.deinit();
    const h0 = [_]fp.Hash{
        .{ .key = 100, .t = 3, .a = 0, .b = 1 },
        .{ .key = 70000, .t = 9, .a = 0, .b = 1 },
        .{ .key = 100, .t = 3, .a = 0, .b = 1 }, // duplicate
        .{ .key = 5, .t = max_frames, .a = 0, .b = 1 }, // too late, skipped
    };
    const h1 = [_]fp.Hash{.{ .key = 100, .t = 4000, .a = 0, .b = 1 }};
    _ = try b.add(0, &h0);
    _ = try b.add(2, &h1);
    var idx = try b.finish(testHeader());
    defer idx.deinit();
    try std.testing.expectEqual(@as(u32, 3), idx.header.num_tracks);
    try std.testing.expectEqual(@as(u32, 3), idx.header.num_postings);

    const bytes = try idx.encode(a);
    defer a.free(bytes);
    var back = try Index.decode(a, bytes);
    defer back.deinit();
    const ps = back.lookup(100);
    try std.testing.expectEqual(@as(usize, 2), ps.len);
    try std.testing.expectEqual(posting(0, 3), ps[0]);
    try std.testing.expectEqual(posting(2, 4000), ps[1]);
    try std.testing.expectEqual(@as(usize, 1), back.lookup(70000).len);
    try std.testing.expectEqual(@as(usize, 0), back.lookup(5).len);
    try std.testing.expectEqual(@as(usize, 0), back.lookup(101).len);
    try std.testing.expectError(error.Truncated, Index.decode(a, bytes[0 .. bytes.len - 1]));
}

test "matcher finds the track and offset" {
    const a = std.testing.allocator;
    var prng = std.Random.DefaultPrng.init(7);
    const rand = prng.random();
    var b = Builder{ .allocator = a };
    defer b.deinit();
    var tracks: [5][200]fp.Hash = undefined;
    for (&tracks, 0..) |*tr, ti| {
        for (tr, 0..) |*h, i| h.* = .{ .key = rand.int(u24), .t = @intCast(i * 2), .a = 0, .b = 0 };
        _ = try b.add(@intCast(ti), tr);
    }
    var idx = try b.finish(testHeader());
    defer idx.deinit();

    // Query: hashes 50..90 of track 3, shifted so they start at frame 0,
    // with a third replaced by noise.
    var q: [40]fp.Hash = undefined;
    for (&q, 0..) |*h, i| {
        h.* = tracks[3][50 + i];
        h.t -= 100;
        if (i % 3 == 0) h.key = rand.int(u24);
    }
    var m = Matcher{ .allocator = a };
    defer m.deinit();
    var matched: std.ArrayList(u32) = .empty;
    defer matched.deinit(a);
    const r = try m.match(&idx, &q, .{}, &matched);
    try std.testing.expectEqual(@as(i32, 3), r.track);
    try std.testing.expectEqual(@as(i32, 100), r.offset);
    try std.testing.expect(r.score >= 26);
    try std.testing.expect(r.second_score <= 3);
    try std.testing.expect(r.matched >= 26);
}

test "matching across shards equals matching one index" {
    const a = std.testing.allocator;
    var prng = std.Random.DefaultPrng.init(9);
    const rand = prng.random();
    var tracks: [6][120]fp.Hash = undefined;
    for (&tracks) |*tr| {
        for (tr, 0..) |*h, i| h.* = .{ .key = rand.int(u24), .t = @intCast(i * 3), .a = 0, .b = 0 };
    }
    var whole = Builder{ .allocator = a };
    defer whole.deinit();
    var s0 = Builder{ .allocator = a };
    defer s0.deinit();
    var s1 = Builder{ .allocator = a };
    defer s1.deinit();
    for (tracks, 0..) |tr, ti| {
        _ = try whole.add(@intCast(ti), &tr);
        _ = try (if (ti < 3) &s0 else &s1).add(@intCast(ti), &tr);
    }
    var iw = try whole.finish(testHeader());
    defer iw.deinit();
    var x0 = try s0.finish(testHeader());
    defer x0.deinit();
    var x1 = try s1.finish(testHeader());
    defer x1.deinit();
    var q: [30]fp.Hash = undefined;
    for (&q, 0..) |*h, i| {
        h.* = tracks[4][20 + i];
        h.t -= 60;
    }
    var m = Matcher{ .allocator = a };
    defer m.deinit();
    var matched: std.ArrayList(u32) = .empty;
    defer matched.deinit(a);
    const r1 = try m.match(&iw, &q, .{}, &matched);
    const r2 = try m.matchShards(&.{ &x0, &x1 }, &q, .{}, &matched);
    try std.testing.expectEqual(@as(i32, 4), r2.track);
    try std.testing.expectEqual(r1.score, r2.score);
    try std.testing.expectEqual(r1.offset, r2.offset);
    try std.testing.expectEqual(r1.matched, r2.matched);
}
