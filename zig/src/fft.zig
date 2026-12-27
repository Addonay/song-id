//! Radix-2 FFT for real input.
//!
//! A real signal of length `n` is packed into a complex signal of length
//! `n / 2` (even samples in the real part, odd samples in the imaginary part),
//! transformed with an iterative Cooley-Tukey FFT, and then split back into
//! the spectrum of the real signal. This does half the work of a full complex
//! FFT of length `n`.

const std = @import("std");

pub const Error = error{ OutOfMemory, InvalidLength };

pub const Fft = struct {
    allocator: std.mem.Allocator,
    /// Real input length (a power of two, at least 4).
    n: usize,
    /// Complex FFT length, `n / 2`.
    m: usize,
    /// Bit-reversal permutation for length `m`.
    bitrev: []u32,
    /// Twiddles exp(-2*pi*i*k/m) for k < m/2, interleaved re, im.
    tw: []f32,
    /// Twiddles exp(-2*pi*i*k/n) for k <= m, interleaved re, im.
    rtw: []f32,
    /// Scratch buffer: `m` complex values, interleaved.
    buf: []f32,

    pub fn init(allocator: std.mem.Allocator, n: usize) Error!Fft {
        if (n < 4 or !std.math.isPowerOfTwo(n)) return error.InvalidLength;
        const m = n / 2;
        const bits: u5 = @intCast(std.math.log2_int(usize, m));

        const bitrev = try allocator.alloc(u32, m);
        errdefer allocator.free(bitrev);
        for (bitrev, 0..) |*r, i| r.* = reverseBits(@intCast(i), bits);

        const tw = try allocator.alloc(f32, @max(m, 2));
        errdefer allocator.free(tw);
        for (0..m / 2) |k| {
            const a = -2.0 * std.math.pi * @as(f64, @floatFromInt(k)) / @as(f64, @floatFromInt(m));
            tw[2 * k] = @floatCast(@cos(a));
            tw[2 * k + 1] = @floatCast(@sin(a));
        }

        const rtw = try allocator.alloc(f32, 2 * (m + 1));
        errdefer allocator.free(rtw);
        for (0..m + 1) |k| {
            const a = -2.0 * std.math.pi * @as(f64, @floatFromInt(k)) / @as(f64, @floatFromInt(n));
            rtw[2 * k] = @floatCast(@cos(a));
            rtw[2 * k + 1] = @floatCast(@sin(a));
        }

        const buf = try allocator.alloc(f32, 2 * m);
        return .{ .allocator = allocator, .n = n, .m = m, .bitrev = bitrev, .tw = tw, .rtw = rtw, .buf = buf };
    }

    pub fn deinit(self: *Fft) void {
        self.allocator.free(self.bitrev);
        self.allocator.free(self.tw);
        self.allocator.free(self.rtw);
        self.allocator.free(self.buf);
        self.* = undefined;
    }

    /// In-place complex FFT of length `m` on interleaved data (len 2*m).
    pub fn complexForward(self: *Fft, data: []f32) void {
        std.debug.assert(data.len == 2 * self.m);
        for (0..self.m) |i| {
            const j = self.bitrev[i];
            if (j > i) {
                std.mem.swap(f32, &data[2 * i], &data[2 * j]);
                std.mem.swap(f32, &data[2 * i + 1], &data[2 * j + 1]);
            }
        }
        self.butterflies(data);
    }

    fn butterflies(self: *Fft, d: []f32) void {
        const m = self.m;
        var size: usize = 2;
        while (size <= m) : (size *= 2) {
            const half = size / 2;
            const step = m / size;
            var start: usize = 0;
            while (start < m) : (start += size) {
                for (0..half) |j| {
                    const wr = self.tw[2 * j * step];
                    const wi = self.tw[2 * j * step + 1];
                    const a = start + j;
                    const b = a + half;
                    const br = d[2 * b];
                    const bi = d[2 * b + 1];
                    const tr = br * wr - bi * wi;
                    const ti = br * wi + bi * wr;
                    d[2 * b] = d[2 * a] - tr;
                    d[2 * b + 1] = d[2 * a + 1] - ti;
                    d[2 * a] += tr;
                    d[2 * a + 1] += ti;
                }
            }
        }
    }

    /// Spectrum of a real signal of length `n`. Writes `n / 2 + 1` complex
    /// values (interleaved) to `out`, which must have length `n + 2`.
    pub fn realForward(self: *Fft, input: []const f32, out: []f32) void {
        std.debug.assert(input.len == self.n);
        std.debug.assert(out.len == self.n + 2);
        const m = self.m;
        const z = self.buf;
        // Pack and bit-reverse in one pass.
        for (0..m) |i| {
            const j = self.bitrev[i];
            z[2 * j] = input[2 * i];
            z[2 * j + 1] = input[2 * i + 1];
        }
        self.butterflies(z);
        for (0..m + 1) |k| {
            const k1 = k % m;
            const k2 = (m - k) % m;
            const zr = z[2 * k1];
            const zi = z[2 * k1 + 1];
            const cr = z[2 * k2]; // conj(Z[m-k]) = (cr, -ci)
            const ci = -z[2 * k2 + 1];
            const er = 0.5 * (zr + cr);
            const ei = 0.5 * (zi + ci);
            // Fo = (Z[k] - conj(Z[m-k])) / (2i)
            const or_ = 0.5 * (zi - ci);
            const oi = -0.5 * (zr - cr);
            const wr = self.rtw[2 * k];
            const wi = self.rtw[2 * k + 1];
            out[2 * k] = er + (or_ * wr - oi * wi);
            out[2 * k + 1] = ei + (or_ * wi + oi * wr);
        }
    }
};

fn reverseBits(x: u32, bits: u5) u32 {
    if (bits == 0) return 0;
    return @bitReverse(x) >> @intCast(32 - @as(u6, bits));
}

fn naiveDft(input: []const f32, out: []f64) void {
    const n = input.len;
    for (0..n / 2 + 1) |k| {
        var re: f64 = 0;
        var im: f64 = 0;
        for (input, 0..) |x, t| {
            const a = -2.0 * std.math.pi * @as(f64, @floatFromInt(k * t % n)) / @as(f64, @floatFromInt(n));
            re += x * @cos(a);
            im += x * @sin(a);
        }
        out[2 * k] = re;
        out[2 * k + 1] = im;
    }
}

test "real FFT matches a naive DFT" {
    const a = std.testing.allocator;
    var prng = std.Random.DefaultPrng.init(42);
    const rand = prng.random();
    for ([_]usize{ 4, 8, 16, 64, 256, 1024 }) |n| {
        var fft = try Fft.init(a, n);
        defer fft.deinit();
        const x = try a.alloc(f32, n);
        defer a.free(x);
        for (x) |*v| v.* = rand.float(f32) * 2 - 1;
        const got = try a.alloc(f32, n + 2);
        defer a.free(got);
        const want = try a.alloc(f64, n + 2);
        defer a.free(want);
        fft.realForward(x, got);
        naiveDft(x, want);
        const tol = 1e-4 * @as(f64, @floatFromInt(n));
        for (got, want) |g, w| try std.testing.expectApproxEqAbs(w, @as(f64, g), tol);
    }
}

test "complex FFT of an impulse is flat" {
    const a = std.testing.allocator;
    var fft = try Fft.init(a, 32);
    defer fft.deinit();
    var d: [32]f32 = @splat(0);
    d[0] = 1;
    fft.complexForward(&d);
    for (0..16) |k| {
        try std.testing.expectApproxEqAbs(@as(f32, 1), d[2 * k], 1e-6);
        try std.testing.expectApproxEqAbs(@as(f32, 0), d[2 * k + 1], 1e-6);
    }
}

test "rejects lengths that are not powers of two" {
    try std.testing.expectError(error.InvalidLength, Fft.init(std.testing.allocator, 1000));
    try std.testing.expectError(error.InvalidLength, Fft.init(std.testing.allocator, 2));
}
