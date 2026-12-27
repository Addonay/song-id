//! Band-limited resampling with a Blackman-windowed sinc kernel, read from a
//! precomputed table with linear interpolation between table points.

const std = @import("std");

const zero_crossings: f64 = 16;
const table_res: usize = 256; // table points per input sample

pub fn outputLength(n_in: usize, in_rate: u32, out_rate: u32) usize {
    return @intCast(@as(u64, n_in) * out_rate / in_rate);
}

pub fn resample(allocator: std.mem.Allocator, input: []const f32, in_rate: u32, out_rate: u32, out: []f32) !void {
    std.debug.assert(out.len == outputLength(input.len, in_rate, out_rate));
    if (in_rate == out_rate) {
        @memcpy(out, input);
        return;
    }
    const ratio = @as(f64, @floatFromInt(out_rate)) / @as(f64, @floatFromInt(in_rate));
    // Cut off a little below the lower Nyquist frequency.
    const fc = 0.94 * @min(1.0, ratio);
    const half_width = zero_crossings / fc; // in input samples
    const table_len: usize = @as(usize, @intFromFloat(@ceil(half_width * table_res))) + 2;
    const table = try allocator.alloc(f32, table_len);
    defer allocator.free(table);
    for (table, 0..) |*v, i| {
        const d = @as(f64, @floatFromInt(i)) / table_res;
        v.* = @floatCast(kernel(d, fc, half_width));
    }

    const hw_int: isize = @intFromFloat(@ceil(half_width));
    const n_in: isize = @intCast(input.len);
    for (out, 0..) |*o, i| {
        const x = @as(f64, @floatFromInt(i)) / ratio; // position in input samples
        const center: isize = @intFromFloat(@floor(x));
        var acc: f64 = 0;
        var k = center - hw_int + 1;
        while (k <= center + hw_int) : (k += 1) {
            if (k < 0 or k >= n_in) continue;
            const d = @abs(x - @as(f64, @floatFromInt(k))) * table_res;
            const di: usize = @intFromFloat(@floor(d));
            if (di + 1 >= table_len) continue;
            const frac: f32 = @floatCast(d - @as(f64, @floatFromInt(di)));
            const h = table[di] + (table[di + 1] - table[di]) * frac;
            acc += h * input[@intCast(k)];
        }
        o.* = @floatCast(acc);
    }
}

fn kernel(d: f64, fc: f64, half_width: f64) f64 {
    if (d >= half_width) return 0;
    const x = fc * d;
    const sinc = if (x == 0) 1.0 else @sin(std.math.pi * x) / (std.math.pi * x);
    const u = d / half_width; // 0..1
    const w = 0.42 + 0.5 * @cos(std.math.pi * u) + 0.08 * @cos(2 * std.math.pi * u);
    return fc * sinc * w;
}

test "downsampling keeps a tone and removes an alias" {
    const a = std.testing.allocator;
    const in_rate: u32 = 48000;
    const out_rate: u32 = 11025;
    const n: usize = in_rate / 2;
    const x = try a.alloc(f32, n);
    defer a.free(x);
    // 1 kHz tone (keep) + 9 kHz tone (above the new Nyquist, must vanish).
    for (x, 0..) |*v, i| {
        const t = @as(f64, @floatFromInt(i)) / in_rate;
        v.* = @floatCast(0.5 * @sin(2 * std.math.pi * 1000 * t) + 0.5 * @sin(2 * std.math.pi * 9000 * t));
    }
    const y = try a.alloc(f32, outputLength(n, in_rate, out_rate));
    defer a.free(y);
    try resample(a, x, in_rate, out_rate, y);
    // Correlate the middle of the output with the expected 1 kHz tone.
    var dot_s: f64 = 0;
    var dot_c: f64 = 0;
    var energy: f64 = 0;
    for (y[1000 .. y.len - 1000], 1000..) |v, i| {
        const t = @as(f64, @floatFromInt(i)) / out_rate;
        dot_s += v * @sin(2 * std.math.pi * 1000 * t);
        dot_c += v * @cos(2 * std.math.pi * 1000 * t);
        energy += v * v;
    }
    const m: f64 = @floatFromInt(y.len - 2000);
    const amp = 2 * @sqrt(dot_s * dot_s + dot_c * dot_c) / m;
    try std.testing.expectApproxEqAbs(0.5, amp, 0.02);
    // Nearly all remaining energy belongs to the 1 kHz tone (0.5^2 / 2).
    try std.testing.expectApproxEqAbs(0.125, energy / m, 0.005);
}
