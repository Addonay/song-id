//! Samples in, spectrogram + peaks + hashes out.

const std = @import("std");
const spectrogram = @import("spectrogram.zig");
const fp = @import("fingerprint.zig");

pub const Pipeline = struct {
    allocator: std.mem.Allocator,
    stft: spectrogram.Stft,
    params: spectrogram.Params,
    fp_params: fp.Params,
    ws: fp.Workspace,
    spec: []f32 = &.{},
    frames: usize = 0,
    peaks: []fp.Peak = &.{},
    hashes: []fp.Hash = &.{},
    /// After `runShifted`, hashes[0..primary] come from the unshifted pass
    /// and refer to `peaks`; the rest come from sub-hop shifted passes.
    primary: usize = 0,

    pub fn init(a: std.mem.Allocator, params: spectrogram.Params, fp_params: fp.Params) !Pipeline {
        return .{
            .allocator = a,
            .stft = try spectrogram.Stft.init(a, params),
            .params = params,
            .fp_params = fp_params,
            .ws = .{ .allocator = a },
        };
    }

    pub fn deinit(self: *Pipeline) void {
        self.stft.deinit();
        self.ws.deinit();
        self.allocator.free(self.spec);
        self.allocator.free(self.peaks);
        self.allocator.free(self.hashes);
        self.* = undefined;
    }

    pub fn run(self: *Pipeline, samples: []const f32) !void {
        const a = self.allocator;
        const bins = self.params.bins();
        self.frames = spectrogram.numFrames(samples.len, self.params);
        const cells = self.frames * bins;
        if (self.spec.len < cells) {
            a.free(self.spec);
            self.spec = &.{};
            self.spec = try a.alloc(f32, cells);
        }
        self.stft.compute(samples, self.spec[0..cells]);
        a.free(self.peaks);
        self.peaks = &.{};
        a.free(self.hashes);
        self.hashes = &.{};
        self.peaks = try fp.findPeaks(&self.ws, self.spec[0..cells], self.frames, bins, self.fp_params);
        self.hashes = try fp.makeHashes(a, self.peaks, self.fp_params);
        self.primary = self.hashes.len;
    }

    /// Fingerprints a query at `shifts` evenly spaced sub-hop offsets and
    /// pools the hashes. A recording starts at an arbitrary sample, so its
    /// frames rarely line up with the indexed track's frames; one of the
    /// shifted passes always lands within hop / (2 * shifts) samples of them.
    pub fn runShifted(self: *Pipeline, samples: []const f32, shifts: u32) !void {
        const a = self.allocator;
        try self.run(samples);
        if (shifts <= 1) return;
        var all: std.ArrayList(fp.Hash) = .empty;
        errdefer all.deinit(a);
        try all.appendSlice(a, self.hashes);
        const bins = self.params.bins();
        for (1..shifts) |s| {
            const off = s * self.params.hop / shifts;
            if (off >= samples.len) break;
            const sub = samples[off..];
            const frames = spectrogram.numFrames(sub.len, self.params);
            const spec = try a.alloc(f32, frames * bins);
            defer a.free(spec);
            self.stft.compute(sub, spec);
            const peaks = try fp.findPeaks(&self.ws, spec, frames, bins, self.fp_params);
            defer a.free(peaks);
            const hashes = try fp.makeHashes(a, peaks, self.fp_params);
            defer a.free(hashes);
            try all.appendSlice(a, hashes);
        }
        a.free(self.hashes);
        self.hashes = try all.toOwnedSlice(a);
    }
};

test "a noisy, shifted excerpt shares many hashes with the original" {
    const a = std.testing.allocator;
    const sr: usize = 11025;
    var prng = std.Random.DefaultPrng.init(1);
    const rand = prng.random();
    // A crude "song": a random melody of decaying harmonic notes.
    const n = sr * 12;
    const song = try a.alloc(f32, n);
    defer a.free(song);
    @memset(song, 0);
    var t: usize = 0;
    while (t < n) : (t += sr / 4) {
        const f0 = 110.0 * std.math.pow(f64, 2.0, @as(f64, @floatFromInt(rand.intRangeAtMost(u8, 0, 36))) / 12.0);
        const len = @min(sr / 2, n - t);
        for (0..len) |i| {
            const x = @as(f64, @floatFromInt(i)) / @as(f64, @floatFromInt(sr));
            const env = @exp(-4.0 * x);
            var v: f64 = 0;
            for (1..4) |h| v += @sin(2 * std.math.pi * f0 * @as(f64, @floatFromInt(h)) * x) / @as(f64, @floatFromInt(h));
            song[t + i] += @floatCast(0.3 * env * v);
        }
    }
    var p = try Pipeline.init(a, .{}, .{});
    defer p.deinit();
    try p.run(song);
    const ref_keys = try a.alloc(u32, p.hashes.len);
    defer a.free(ref_keys);
    for (ref_keys, p.hashes) |*k, h| k.* = h.key;
    std.sort.pdq(u32, ref_keys, {}, std.sort.asc(u32));

    // Excerpt from 3.3 s, 5 s long, with white noise at roughly 10 dB SNR.
    const start = sr * 33 / 10 + 117;
    const noise_amp: f32 = 0.05;
    const q = try a.alloc(f32, sr * 5);
    defer a.free(q);
    for (q, 0..) |*v, i| v.* = song[start + i] + (rand.float(f32) * 2 - 1) * noise_amp;
    try p.runShifted(q, 4);
    var hits: usize = 0;
    for (p.hashes) |h| {
        if (std.sort.binarySearch(u32, ref_keys, h.key, struct {
            fn cmp(k: u32, x: u32) std.math.Order {
                return std.math.order(k, x);
            }
        }.cmp) != null) hits += 1;
    }
    try std.testing.expect(p.hashes.len > 50);
    // With four shifted passes, plenty of hashes survive noise and misalignment.
    try std.testing.expect(hits > 150);
}
