//! Constellation peaks and peak-pair hashes, after Wang (2003),
//! "An Industrial-Strength Audio Search Algorithm".

const std = @import("std");

pub const Peak = extern struct {
    /// Frame index.
    t: u32,
    /// Frequency bin.
    f: u32,
    /// Height above the frame's mean level, in dB.
    prominence: f32,
};

pub const Hash = extern struct {
    /// 24-bit hash: f1 (9 bits) | f2 (9 bits) | dt (6 bits).
    key: u32,
    /// Frame of the anchor peak.
    t: u32,
    /// Index of the anchor peak.
    a: u32,
    /// Index of the target peak.
    b: u32,
};

pub const Params = struct {
    /// Lowest and highest (exclusive) frequency bins considered: about
    /// 150 Hz to 5.2 kHz. Phone and laptop speakers barely reproduce the
    /// bass below that, and a sparse index otherwise spends its few peaks there.
    fmin: u32 = 14,
    fmax: u32 = 480,
    /// Neighbourhood half-sizes for the local-maximum test.
    nf: u32 = 12,
    nt: u32 = 5,
    /// A peak must stand this many dB above its frame's mean.
    min_prominence: f32 = 6,
    /// And no more than this many dB below the loudest bin in the clip.
    dynamic_range: f32 = 60,
    /// Density cap: a peak survives only if fewer than `max_in_window` peaks
    /// within `density_window` frames on either side are more prominent.
    /// Unlike fixed blocks, this does not depend on where a clip starts.
    /// The defaults here are the query side. The index is built sparser
    /// (fewer peaks, smaller fan-out, set by the index builder), and because
    /// the index's peaks are a subset of the query's, a dense query still
    /// produces the index's pairs. See STUDY.md, "Index size".
    density_window: u32 = 11,
    max_in_window: u32 = 14,
    /// Pairing: each anchor pairs with up to `fanout` later peaks with
    /// dt in [dt_min, dt_max] frames and |df| <= df_max bins.
    fanout: u32 = 8,
    dt_min: u32 = 1,
    dt_max: u32 = 63,
    df_max: u32 = 96,
};

pub fn makeKey(f1: u32, f2: u32, dt: u32) u32 {
    return ((f1 & 511) << 15) | ((f2 & 511) << 6) | (dt & 63);
}

pub fn keyF1(key: u32) u32 {
    return (key >> 15) & 511;
}
pub fn keyF2(key: u32) u32 {
    return (key >> 6) & 511;
}
pub fn keyDt(key: u32) u32 {
    return key & 63;
}

/// Reusable scratch space for peak picking.
pub const Workspace = struct {
    allocator: std.mem.Allocator,
    tmp: []f32 = &.{},
    mx: []f32 = &.{},
    line_g: []f32 = &.{},
    line_h: []f32 = &.{},
    line_in: []f32 = &.{},

    pub fn deinit(self: *Workspace) void {
        self.allocator.free(self.tmp);
        self.allocator.free(self.mx);
        self.allocator.free(self.line_g);
        self.allocator.free(self.line_h);
        self.allocator.free(self.line_in);
        self.* = undefined;
    }

    fn ensureLine(self: *Workspace, n: usize) !void {
        if (self.line_g.len >= n) return;
        for ([_]*[]f32{ &self.line_g, &self.line_h, &self.line_in }) |buf| {
            self.allocator.free(buf.*);
            buf.* = &.{};
            buf.* = try self.allocator.alloc(f32, n);
        }
    }

    fn ensure(self: *Workspace, cells: usize) !void {
        if (self.tmp.len < cells) {
            self.allocator.free(self.tmp);
            self.allocator.free(self.mx);
            self.tmp = &.{};
            self.mx = &.{};
            self.tmp = try self.allocator.alloc(f32, cells);
            self.mx = try self.allocator.alloc(f32, cells);
        }
    }
};

/// out[i * stride] = max(in[j * stride]) for |j - i| <= r, j in [0, n).
/// van Herk/Gil-Werman: block-wise prefix and suffix maxima, so each output
/// costs two lookups whatever the window size.
fn slidingMax(in: []const f32, stride: usize, out: []f32, n: usize, r: u32, ws: *Workspace) void {
    const w: usize = 2 * @as(usize, r) + 1;
    const pad: usize = r;
    const len = n + 2 * pad;
    const x = ws.line_in[0..len];
    const g = ws.line_g[0..len];
    const h = ws.line_h[0..len];
    const ninf = -std.math.inf(f32);
    @memset(x[0..pad], ninf);
    @memset(x[pad + n ..], ninf);
    for (0..n) |i| x[pad + i] = in[i * stride];
    // g: running max from the start of each block; h: from the end.
    var i: usize = 0;
    while (i < len) : (i += 1) {
        g[i] = if (i % w == 0) x[i] else @max(g[i - 1], x[i]);
    }
    var j: usize = len;
    while (j > 0) {
        j -= 1;
        h[j] = if (j == len - 1 or (j + 1) % w == 0) x[j] else @max(h[j + 1], x[j]);
    }
    // Window [k, k + w - 1] in padded coordinates gives output k.
    for (0..n) |k| out[k * stride] = @max(h[k], g[k + w - 1]);
}

test "sliding max matches brute force" {
    const a = std.testing.allocator;
    var ws = Workspace{ .allocator = a };
    defer ws.deinit();
    var prng = std.Random.DefaultPrng.init(3);
    const rand = prng.random();
    for ([_]usize{ 1, 2, 7, 50, 513 }) |n| {
        for ([_]u32{ 0, 1, 5, 12 }) |r| {
            const x = try a.alloc(f32, n);
            defer a.free(x);
            const y = try a.alloc(f32, n);
            defer a.free(y);
            for (x) |*v| v.* = rand.float(f32);
            try ws.ensureLine(n + 2 * r + 1);
            slidingMax(x, 1, y, n, r, &ws);
            for (0..n) |k| {
                var m: f32 = -std.math.inf(f32);
                for ((k -| r)..@min(n, k + r + 1)) |q| m = @max(m, x[q]);
                try std.testing.expectEqual(m, y[k]);
            }
        }
    }
}

fn byTimeThenFreq(_: void, x: Peak, y: Peak) bool {
    return if (x.t != y.t) x.t < y.t else x.f < y.f;
}

/// Finds constellation peaks in a dB spectrogram of `frames` rows of `bins`.
/// Returns peaks sorted by time, then frequency. Caller owns the slice.
pub fn findPeaks(ws: *Workspace, spec: []const f32, frames: usize, bins: usize, p: Params) ![]Peak {
    const a = ws.allocator;
    if (frames == 0) return try a.alloc(Peak, 0);
    try ws.ensure(frames * bins);
    const tmp = ws.tmp[0 .. frames * bins];
    const mx = ws.mx[0 .. frames * bins];
    const fmax = @min(p.fmax, @as(u32, @intCast(bins)));

    // Separable max filter: along frequency, then along time, each in
    // O(n) with the van Herk/Gil-Werman algorithm.
    try ws.ensureLine(@max(frames, bins) + 2 * @max(p.nf, p.nt) + 1);
    for (0..frames) |t| {
        slidingMax(spec[t * bins .. (t + 1) * bins], 1, tmp[t * bins .. (t + 1) * bins], bins, p.nf, ws);
    }
    for (0..bins) |f| {
        slidingMax(tmp[f..], bins, mx[f..], frames, p.nt, ws);
    }

    var gmax: f32 = -std.math.inf(f32);
    for (spec[0 .. frames * bins]) |v| gmax = @max(gmax, v);
    const floor = gmax - p.dynamic_range;

    var cand: std.ArrayList(Peak) = .empty;
    defer cand.deinit(a);
    for (0..frames) |t| {
        const row = spec[t * bins .. (t + 1) * bins];
        var mean: f32 = 0;
        for (row[p.fmin..fmax]) |v| mean += v;
        mean /= @floatFromInt(fmax - p.fmin);
        for (p.fmin..fmax) |f| {
            const v = row[f];
            if (v < floor) continue;
            if (v != mx[t * bins + f]) continue;
            const prom = v - mean;
            if (prom < p.min_prominence) continue;
            try cand.append(a, .{ .t = @intCast(t), .f = @intCast(f), .prominence = prom });
        }
    }

    // Candidates are in time order; scan a window around each one.
    var out: std.ArrayList(Peak) = .empty;
    errdefer out.deinit(a);
    var lo: usize = 0;
    for (cand.items, 0..) |c, i| {
        while (cand.items[lo].t + p.density_window < c.t) lo += 1;
        var stronger: u32 = 0;
        var j = lo;
        while (j < cand.items.len and cand.items[j].t <= c.t + p.density_window) : (j += 1) {
            const o = cand.items[j];
            if (o.prominence > c.prominence or (o.prominence == c.prominence and j < i)) stronger += 1;
        }
        if (stronger < p.max_in_window) try out.append(a, c);
    }
    std.sort.pdq(Peak, out.items, {}, byTimeThenFreq);
    return try out.toOwnedSlice(a);
}

/// Pairs each anchor peak with later peaks in its target zone.
/// `peaks` must be sorted by time, then frequency. Caller owns the slice.
pub fn makeHashes(a: std.mem.Allocator, peaks: []const Peak, p: Params) ![]Hash {
    var out: std.ArrayList(Hash) = .empty;
    errdefer out.deinit(a);
    for (peaks, 0..) |anchor, i| {
        var count: u32 = 0;
        var j = i + 1;
        while (j < peaks.len and count < p.fanout) : (j += 1) {
            const target = peaks[j];
            const dt = target.t - anchor.t;
            if (dt < p.dt_min) continue;
            if (dt > p.dt_max) break;
            const df = if (target.f > anchor.f) target.f - anchor.f else anchor.f - target.f;
            if (df > p.df_max) continue;
            try out.append(a, .{
                .key = makeKey(anchor.f, target.f, dt),
                .t = anchor.t,
                .a = @intCast(i),
                .b = @intCast(j),
            });
            count += 1;
        }
    }
    return try out.toOwnedSlice(a);
}

test "key packing round-trips" {
    const k = makeKey(300, 17, 42);
    try std.testing.expectEqual(@as(u32, 300), keyF1(k));
    try std.testing.expectEqual(@as(u32, 17), keyF2(k));
    try std.testing.expectEqual(@as(u32, 42), keyDt(k));
    try std.testing.expect(k < (1 << 24));
}

test "isolated spectral spikes become peaks and pairs" {
    const a = std.testing.allocator;
    const frames = 40;
    const bins = 128;
    var spec: [frames * bins]f32 = @splat(-40);
    // Three spikes, well apart.
    spec[5 * bins + 20] = 10;
    spec[12 * bins + 60] = 12;
    spec[20 * bins + 40] = 11;
    var ws = Workspace{ .allocator = a };
    defer ws.deinit();
    const peaks = try findPeaks(&ws, &spec, frames, bins, .{ .fmax = bins });
    defer a.free(peaks);
    try std.testing.expectEqual(@as(usize, 3), peaks.len);
    try std.testing.expectEqual(@as(u32, 5), peaks[0].t);
    try std.testing.expectEqual(@as(u32, 20), peaks[0].f);
    const hashes = try makeHashes(a, peaks, .{});
    defer a.free(hashes);
    try std.testing.expectEqual(@as(usize, 3), hashes.len);
    try std.testing.expectEqual(makeKey(20, 60, 7), hashes[0].key);
    try std.testing.expectEqual(@as(u32, 5), hashes[0].t);
}

test "density cap keeps the most prominent peaks" {
    const a = std.testing.allocator;
    const frames = 22;
    const bins = 256;
    var spec: [frames * bins]f32 = @splat(-40);
    // 10 spikes within one window; cap at 4.
    for (0..10) |i| spec[(2 * i) * bins + 10 + 24 * i] = @as(f32, @floatFromInt(i)) - 20;
    var ws = Workspace{ .allocator = a };
    defer ws.deinit();
    const peaks = try findPeaks(&ws, &spec, frames, bins, .{ .fmax = bins, .max_in_window = 4, .density_window = 30, .nt = 0, .min_prominence = 1 });
    defer a.free(peaks);
    try std.testing.expectEqual(@as(usize, 4), peaks.len);
    for (peaks) |pk| try std.testing.expect(pk.t >= 12);
}
