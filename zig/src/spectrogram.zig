//! Short-time Fourier transform with a Hann window, in decibels.

const std = @import("std");
const Fft = @import("fft.zig").Fft;

pub const Params = struct {
    sample_rate: u32 = 11025,
    win: u32 = 1024,
    hop: u32 = 512,

    pub fn bins(self: Params) u32 {
        return self.win / 2;
    }
};

pub fn numFrames(n_samples: usize, p: Params) usize {
    if (n_samples < p.win) return 0;
    return 1 + (n_samples - p.win) / p.hop;
}

pub const Stft = struct {
    allocator: std.mem.Allocator,
    params: Params,
    fft: Fft,
    window: []f32,
    frame: []f32,
    spectrum: []f32,

    pub fn init(allocator: std.mem.Allocator, params: Params) !Stft {
        var fft = try Fft.init(allocator, params.win);
        errdefer fft.deinit();
        const window = try allocator.alloc(f32, params.win);
        errdefer allocator.free(window);
        const w: f64 = @floatFromInt(params.win);
        for (window, 0..) |*v, i| {
            const x = 2.0 * std.math.pi * @as(f64, @floatFromInt(i)) / w;
            v.* = @floatCast(0.5 - 0.5 * @cos(x));
        }
        const frame = try allocator.alloc(f32, params.win);
        errdefer allocator.free(frame);
        const spectrum = try allocator.alloc(f32, params.win + 2);
        return .{ .allocator = allocator, .params = params, .fft = fft, .window = window, .frame = frame, .spectrum = spectrum };
    }

    pub fn deinit(self: *Stft) void {
        self.fft.deinit();
        self.allocator.free(self.window);
        self.allocator.free(self.frame);
        self.allocator.free(self.spectrum);
        self.* = undefined;
    }

    /// Writes `numFrames(samples.len) * bins` values (row-major by frame) of
    /// 10*log10(power) to `out`. The Nyquist bin is dropped.
    pub fn compute(self: *Stft, samples: []const f32, out: []f32) void {
        const p = self.params;
        const frames = numFrames(samples.len, p);
        const nb = p.bins();
        std.debug.assert(out.len >= frames * nb);
        for (0..frames) |t| {
            const start = t * p.hop;
            for (self.frame, self.window, samples[start .. start + p.win]) |*f, w, s| f.* = s * w;
            self.fft.realForward(self.frame, self.spectrum);
            const row = out[t * nb .. (t + 1) * nb];
            for (row, 0..) |*o, k| {
                const re = self.spectrum[2 * k];
                const im = self.spectrum[2 * k + 1];
                o.* = 10.0 * @log10(re * re + im * im + 1e-12);
            }
        }
    }
};

test "a sine lands in the right bin" {
    const a = std.testing.allocator;
    const p = Params{};
    var stft = try Stft.init(a, p);
    defer stft.deinit();
    const n: usize = p.sample_rate; // one second
    const x = try a.alloc(f32, n);
    defer a.free(x);
    const freq: f64 = 1000.0;
    for (x, 0..) |*v, i| v.* = @floatCast(0.5 * @sin(2.0 * std.math.pi * freq * @as(f64, @floatFromInt(i)) / @as(f64, @floatFromInt(p.sample_rate))));
    const frames = numFrames(n, p);
    const out = try a.alloc(f32, frames * p.bins());
    defer a.free(out);
    stft.compute(x, out);
    const expected: usize = @intFromFloat(@round(freq * @as(f64, @floatFromInt(p.win)) / @as(f64, @floatFromInt(p.sample_rate))));
    for (0..frames) |t| {
        const row = out[t * p.bins() .. (t + 1) * p.bins()];
        try std.testing.expectEqual(expected, std.mem.indexOfMax(f32, row));
    }
}
