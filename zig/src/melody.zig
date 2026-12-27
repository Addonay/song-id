//! Melody extraction and query-by-humming.
//!
//! A recording is fingerprinted by its exact spectral peaks, which a hummed
//! tune shares none of: different timbre, different key, different tempo.
//! What a hum and a recording do share is the melody's shape. This module
//!
//!  1. estimates the predominant pitch of each frame with harmonic summation
//!     over interpolated spectral peaks (Salamon & Gómez 2012, simplified),
//!  2. tracks it with a Viterbi pass that charges for pitch jumps, and marks
//!     frames voiced only where the pitch is salient,
//!  3. segments the track into notes and a 10-per-second pitch contour, and
//!  4. matches a hum against an index of songs in two stages: local
//!     alignment of note intervals (key- and tempo-free) to shortlist, then
//!     contour alignment over a range of tempo scales to rank.
//!
//! The same extractor runs on hums and on songs, so the two sides make the
//! same kind of mistakes.

const std = @import("std");
const spectrogram = @import("spectrogram.zig");

pub const Params = struct {
    sample_rate: u32 = 11025,
    win: u32 = 1024,
    hop: u32 = 256,
    /// Lowest pitch tracked, as a MIDI note (44 = G#2, 104 Hz).
    min_midi: f32 = 44,
    /// Range above it, in semitones (40: up to C6, 1047 Hz).
    semitones: u32 = 40,
    bins_per_semitone: u32 = 5,
    harmonics: u32 = 8,
    harmonic_decay: f32 = 0.8,
    /// Peaks quieter than the frame's loudest by more than this are ignored.
    peak_floor_db: f32 = 40,
    max_peak_hz: f32 = 5000,
    /// Path cost per semitone jumped between frames, against salience
    /// normalised to about 1 on a typical loud frame.
    jump_cost: f32 = 0.04,
    /// A frame is voiced if its path salience is at least this fraction of
    /// the mean along the path.
    voicing: f32 = 0.8,
    /// Frames quieter than the loudest frame by more than this are silent.
    silence_db: f32 = 50,

    pub fn bins(self: Params) u32 {
        return self.semitones * self.bins_per_semitone;
    }
    pub fn frameRate(self: Params) f32 {
        return @as(f32, @floatFromInt(self.sample_rate)) / @as(f32, @floatFromInt(self.hop));
    }
};

/// Contour frames per second and the "no pitch" marker.
pub const contour_rate: f32 = 10;
pub const unvoiced: u8 = 255;

pub const Note = extern struct {
    /// Pitch in fifths of a semitone above `min_midi`.
    pitch: u8,
    /// Length in contour frames (100 ms), at least 1.
    len: u8,
    /// Silence before the note, in contour frames.
    gap: u8,
};

pub const Extractor = struct {
    allocator: std.mem.Allocator,
    params: Params,
    stft: spectrogram.Stft,
    spec: std.ArrayList(f32) = .empty,
    salience: std.ArrayList(f32) = .empty,
    loudness: std.ArrayList(f32) = .empty,
    /// Pitch per analysis frame in MIDI units, 0 where unvoiced.
    track: std.ArrayList(f32) = .empty,
    contour: std.ArrayList(u8) = .empty,
    notes: std.ArrayList(Note) = .empty,
    // Viterbi scratch.
    score: []f32 = &.{},
    next: []f32 = &.{},
    arg: []u16 = &.{},
    back: std.ArrayList(u16) = .empty,

    pub fn init(allocator: std.mem.Allocator, params: Params) !Extractor {
        var stft = try spectrogram.Stft.init(allocator, .{ .sample_rate = params.sample_rate, .win = params.win, .hop = params.hop });
        errdefer stft.deinit();
        const nb = params.bins();
        const score = try allocator.alloc(f32, nb);
        errdefer allocator.free(score);
        const next = try allocator.alloc(f32, nb);
        errdefer allocator.free(next);
        const arg = try allocator.alloc(u16, nb);
        return .{ .allocator = allocator, .params = params, .stft = stft, .score = score, .next = next, .arg = arg };
    }

    pub fn deinit(self: *Extractor) void {
        const a = self.allocator;
        self.stft.deinit();
        self.spec.deinit(a);
        self.salience.deinit(a);
        self.loudness.deinit(a);
        self.track.deinit(a);
        self.contour.deinit(a);
        self.notes.deinit(a);
        self.back.deinit(a);
        a.free(self.score);
        a.free(self.next);
        a.free(self.arg);
        self.* = undefined;
    }

    pub fn frames(self: *const Extractor) usize {
        return self.track.items.len;
    }

    /// Runs the whole chain on samples at `params.sample_rate`.
    pub fn run(self: *Extractor, samples: []const f32) !void {
        try self.computeSalience(samples);
        try self.trackPitch();
        try self.makeContour();
        try self.makeNotes();
    }

    pub fn computeSalience(self: *Extractor, samples: []const f32) !void {
        const p = self.params;
        const a = self.allocator;
        const nf = spectrogram.numFrames(samples.len, .{ .sample_rate = p.sample_rate, .win = p.win, .hop = p.hop });
        const sb = p.win / 2;
        const nb = p.bins();
        try self.spec.resize(a, nf * sb);
        try self.salience.resize(a, nf * nb);
        try self.loudness.resize(a, nf);
        if (nf == 0) return;
        self.stft.compute(samples, self.spec.items);
        @memset(self.salience.items, 0);
        const sr: f32 = @floatFromInt(p.sample_rate);
        const winf: f32 = @floatFromInt(p.win);
        const bps: f32 = @floatFromInt(p.bins_per_semitone);
        const nbf: f32 = @floatFromInt(nb);
        const max_k: usize = @min(sb - 2, @as(usize, @intFromFloat(p.max_peak_hz * winf / sr)));
        var hweight: [32]f32 = undefined;
        var hw: f32 = 1;
        for (0..p.harmonics) |h| {
            hweight[h] = hw;
            hw *= p.harmonic_decay;
        }
        for (0..nf) |t| {
            const row = self.spec.items[t * sb .. (t + 1) * sb];
            const sal = self.salience.items[t * nb .. (t + 1) * nb];
            var top: f32 = -1000;
            for (row[1 .. max_k + 1]) |v| top = @max(top, v);
            self.loudness.items[t] = top;
            const floor = top - p.peak_floor_db;
            var k: usize = 2;
            while (k < max_k) : (k += 1) {
                const b = row[k];
                if (b <= floor or b <= row[k - 1] or b < row[k + 1]) continue;
                const l = row[k - 1];
                const r = row[k + 1];
                const den = l - 2 * b + r;
                const off: f32 = if (den != 0) 0.5 * (l - r) / den else 0;
                const freq = (@as(f32, @floatFromInt(k)) + off) * sr / winf;
                const db = b - 0.25 * (l - r) * off;
                const amp = @exp(db * (std.math.ln10 / 20.0));
                for (0..p.harmonics) |h| {
                    const f0 = freq / @as(f32, @floatFromInt(h + 1));
                    const pos = (69 + 12 * @log2(f0 / 440) - p.min_midi) * bps;
                    if (pos < -bps or pos > nbf + bps) continue;
                    const lo: i32 = @intFromFloat(@ceil(pos - bps));
                    const hi: i32 = @intFromFloat(@floor(pos + bps));
                    var bi = @max(lo, 0);
                    while (bi <= @min(hi, @as(i32, @intCast(nb)) - 1)) : (bi += 1) {
                        const d = @abs(@as(f32, @floatFromInt(bi)) - pos) / bps;
                        if (d >= 1) continue;
                        const c = @cos(0.5 * std.math.pi * d);
                        sal[@intCast(bi)] += c * c * hweight[h] * amp;
                    }
                }
            }
        }
    }

    /// Viterbi over salience with a linear cost per semitone jumped.
    pub fn trackPitch(self: *Extractor) !void {
        const p = self.params;
        const a = self.allocator;
        const nb = p.bins();
        const nf = self.loudness.items.len;
        try self.track.resize(a, nf);
        try self.back.resize(a, nf * nb);
        if (nf == 0) return;
        // Silence and normalisation.
        var loudest: f32 = -1000;
        for (self.loudness.items) |v| loudest = @max(loudest, v);
        var norm: f64 = 0;
        var counted: usize = 0;
        for (0..nf) |t| {
            if (self.loudness.items[t] < loudest - p.silence_db) continue;
            var m: f32 = 0;
            for (self.salience.items[t * nb .. (t + 1) * nb]) |v| m = @max(m, v);
            norm += m;
            counted += 1;
        }
        const scale: f32 = if (counted > 0 and norm > 0) @floatCast(@as(f64, @floatFromInt(counted)) / norm) else 1;
        const step = p.jump_cost / @as(f32, @floatFromInt(p.bins_per_semitone));
        for (self.score, 0..) |*s, b| s.* = self.salience.items[b] * scale;
        @memset(self.back.items[0..nb], 0);
        for (1..nf) |t| {
            // Max-convolution of the previous scores with -step*|d|, in two
            // passes, keeping the argmax.
            for (0..nb) |b| {
                self.next[b] = self.score[b];
                self.arg[b] = @intCast(b);
            }
            for (1..nb) |b| {
                const c = self.next[b - 1] - step;
                if (c > self.next[b]) {
                    self.next[b] = c;
                    self.arg[b] = self.arg[b - 1];
                }
            }
            var b: usize = nb - 1;
            while (b > 0) : (b -= 1) {
                const c = self.next[b] - step;
                if (c > self.next[b - 1]) {
                    self.next[b - 1] = c;
                    self.arg[b - 1] = self.arg[b];
                }
            }
            const sal = self.salience.items[t * nb .. (t + 1) * nb];
            const bk = self.back.items[t * nb .. (t + 1) * nb];
            for (0..nb) |j| {
                self.score[j] = self.next[j] + sal[j] * scale;
                bk[j] = self.arg[j];
            }
            // Keep the numbers small.
            var mx: f32 = self.score[0];
            for (self.score) |v| mx = @max(mx, v);
            for (self.score) |*v| v.* -= mx;
        }
        var best: usize = std.mem.indexOfMax(f32, self.score);
        var t: usize = nf;
        while (t > 0) {
            t -= 1;
            self.track.items[t] = @floatFromInt(best);
            best = self.back.items[t * nb + best];
        }
        // Voicing: salient along the path and not silent.
        var path_mean: f64 = 0;
        var pn: usize = 0;
        for (0..nf) |i| {
            if (self.loudness.items[i] < loudest - p.silence_db) continue;
            const bi: usize = @intFromFloat(self.track.items[i]);
            path_mean += self.salience.items[i * nb + bi] * scale;
            pn += 1;
        }
        const thr: f32 = if (pn > 0) p.voicing * @as(f32, @floatCast(path_mean / @as(f64, @floatFromInt(pn)))) else 0;
        const bps: f32 = @floatFromInt(p.bins_per_semitone);
        for (0..nf) |i| {
            const bi: usize = @intFromFloat(self.track.items[i]);
            const s = self.salience.items[i * nb + bi] * scale;
            const loud = self.loudness.items[i] >= loudest - p.silence_db;
            self.track.items[i] = if (loud and s >= thr and s > 0) p.min_midi + @as(f32, @floatFromInt(bi)) / bps else 0;
        }
    }

    /// Pitch contour at `contour_rate`: the median voiced pitch in each
    /// window if at least half its frames are voiced.
    pub fn makeContour(self: *Extractor) !void {
        const p = self.params;
        const a = self.allocator;
        const fr = p.frameRate();
        const nf = self.track.items.len;
        const n: usize = @intFromFloat(@floor(@as(f32, @floatFromInt(nf)) / fr * contour_rate));
        try self.contour.resize(a, n);
        var buf: [64]f32 = undefined;
        for (0..n) |c| {
            const lo: usize = @intFromFloat(@round(@as(f32, @floatFromInt(c)) * fr / contour_rate));
            const hi: usize = @min(nf, @as(usize, @intFromFloat(@round(@as(f32, @floatFromInt(c + 1)) * fr / contour_rate))));
            var k: usize = 0;
            for (self.track.items[lo..hi]) |v| {
                if (v > 0 and k < buf.len) {
                    buf[k] = v;
                    k += 1;
                }
            }
            if (k * 2 < hi - lo or k == 0) {
                self.contour.items[c] = unvoiced;
                continue;
            }
            self.contour.items[c] = quantize(p, median(buf[0..k]));
        }
    }

    /// Splits the contour into notes: runs of voiced frames that stay within
    /// about half a semitone of the run's first two frames.
    pub fn makeNotes(self: *Extractor) !void {
        self.smoothContour();
        try self.segment();
        try self.dropBlips();
        // Drop notes far from the local melody register: in a song these are
        // mostly bass or chord tones picked up where the melody rests.
        const c = self.contour.items;
        const notes = self.notes.items;
        var keep: std.ArrayList(Note) = .empty;
        defer keep.deinit(self.allocator);
        var at: usize = 0;
        var carry: usize = 0;
        var buf: [256]f32 = undefined;
        for (notes) |n| {
            at += n.gap;
            const lo = at -| outlier_window;
            const hi = @min(c.len, at + n.len + outlier_window);
            var k: usize = 0;
            var i = lo;
            while (i < hi and k < buf.len) : (i += 1) {
                if (c[i] != unvoiced) {
                    buf[k] = @floatFromInt(c[i]);
                    k += 1;
                }
            }
            const med = median(buf[0..k]);
            const dev = @abs(@as(f32, @floatFromInt(n.pitch)) - med);
            if (dev > outlier_semitones * @as(f32, @floatFromInt(self.params.bins_per_semitone))) {
                carry += n.gap + n.len;
            } else {
                var m = n;
                m.gap = @intCast(@min(255, n.gap + carry));
                carry = 0;
                try keep.append(self.allocator, m);
            }
            at += n.len;
        }
        // Blank the dropped notes in the contour too.
        at = 0;
        var ki: usize = 0;
        var kept_at: usize = 0;
        for (notes) |n| {
            at += n.gap;
            const kept = ki < keep.items.len and blk: {
                const start = kept_at + keep.items[ki].gap;
                break :blk start == at;
            };
            if (kept) {
                kept_at = at + n.len;
                ki += 1;
            } else {
                @memset(c[at..@min(c.len, at + n.len)], unvoiced);
            }
            at += n.len;
        }
        self.notes.clearRetainingCapacity();
        try self.notes.appendSlice(self.allocator, keep.items);
    }

    /// Median of three over voiced frames, so vibrato and one-frame jumps
    /// don't split notes. Frames next to silence are left alone.
    fn smoothContour(self: *Extractor) void {
        const c = self.contour.items;
        if (c.len < 3) return;
        var prev = c[0];
        for (1..c.len - 1) |i| {
            const cur = c[i];
            const nxt = c[i + 1];
            if (cur != unvoiced and prev != unvoiced and nxt != unvoiced) {
                c[i] = @max(@min(prev, cur), @min(@max(prev, cur), nxt));
            }
            prev = cur;
        }
    }

    /// Single-frame notes are mostly the tracker hopping to another
    /// instrument: fold them into a touching neighbour within a semitone,
    /// otherwise drop them (and blank them in the contour).
    fn dropBlips(self: *Extractor) !void {
        const c = self.contour.items;
        const ns = self.notes.items;
        const Span = struct { start: usize, len: usize, pitch: u8 };
        var spans: std.ArrayList(Span) = .empty;
        defer spans.deinit(self.allocator);
        var at: usize = 0;
        var pending: ?usize = null; // a blip folded into the next note
        for (ns, 0..) |n, i| {
            at += n.gap;
            const start = at;
            at += n.len;
            if (n.len > 1) {
                if (pending) |ps| {
                    c[ps] = n.pitch;
                    try spans.append(self.allocator, .{ .start = ps, .len = n.len + (start - ps), .pitch = n.pitch });
                    pending = null;
                } else try spans.append(self.allocator, .{ .start = start, .len = n.len, .pitch = n.pitch });
                continue;
            }
            if (pending) |ps| {
                c[ps] = unvoiced;
                pending = null;
            }
            const last = if (spans.items.len > 0) &spans.items[spans.items.len - 1] else null;
            if (last != null and last.?.start + last.?.len == start and @abs(@as(i32, last.?.pitch) - n.pitch) <= 5) {
                last.?.len += 1;
                c[start] = last.?.pitch;
            } else if (i + 1 < ns.len and ns[i + 1].gap == 0 and ns[i + 1].len > 1 and @abs(@as(i32, ns[i + 1].pitch) - n.pitch) <= 5) {
                pending = start;
            } else {
                c[start] = unvoiced;
            }
        }
        if (pending) |ps| c[ps] = unvoiced;
        self.notes.clearRetainingCapacity();
        var end: usize = 0;
        for (spans.items) |sp| {
            try self.notes.append(self.allocator, .{ .pitch = sp.pitch, .len = @intCast(@min(sp.len, 255)), .gap = @intCast(@min(sp.start - end, 255)) });
            end = sp.start + sp.len;
        }
    }

    /// Splits the contour into runs of voiced frames that stay within about
    /// half a semitone of the run's mean.
    fn segment(self: *Extractor) !void {
        const a = self.allocator;
        self.notes.clearRetainingCapacity();
        const c = self.contour.items;
        var gap: usize = 0;
        var i: usize = 0;
        while (i < c.len) {
            if (c[i] == unvoiced) {
                gap += 1;
                i += 1;
                continue;
            }
            var j = i + 1;
            var sum: u32 = c[i];
            while (j < c.len and c[j] != unvoiced) : (j += 1) {
                const mean = sum / @as(u32, @intCast(j - i));
                const d = @as(i32, c[j]) - @as(i32, @intCast(mean));
                if (@abs(d) > 3) break; // 0.6 semitone
                sum += c[j];
            }
            const len = j - i;
            try self.notes.append(a, .{
                .pitch = @intCast(sum / @as(u32, @intCast(len))),
                .len = @intCast(@min(len, 255)),
                .gap = @intCast(@min(gap, 255)),
            });
            gap = 0;
            i = j;
        }
    }
};

/// Notes further than this from the median pitch within `outlier_window`
/// contour frames either side are dropped.
const outlier_semitones: f32 = 12;
const outlier_window: usize = 40;

pub fn quantize(p: Params, midi: f32) u8 {
    const v = @round((midi - p.min_midi) * @as(f32, @floatFromInt(p.bins_per_semitone)));
    return @intFromFloat(std.math.clamp(v, 0, 254));
}

// ---- matching -----------------------------------------------------------

pub const MatchOptions = struct {
    /// Songs kept after the note-interval stage, and how many of them are
    /// re-ranked by contour alignment.
    shortlist: u32 = 100,
    rerank: u32 = 20,
    /// Tempo scales tried in the contour stage, as reference frames per
    /// query frame.
    scale_min: f32 = 0.7,
    scale_max: f32 = 1.45,
    scale_steps: u32 = 16,
    /// Interval error (semitones) at which a note pair stops counting.
    interval_tolerance: f32 = 1.5,
    gap_penalty: f32 = 0.4,
    /// Contour error per frame is capped at this many semitones.
    error_cap: f32 = 2.5,
    /// A contour alignment must have at least this fraction of query frames
    /// facing voiced reference frames.
    min_overlap: f32 = 0.5,
};

pub const Candidate = extern struct {
    track: u32,
    /// Mean contour error in semitones (lower is better).
    cost: f32,
    note_score: f32,
    /// Reference start frame and scale of the best alignment.
    start: f32,
    scale: f32,
    /// Semitones the hum is above the song.
    transpose: f32,
};

/// A melody index: notes and contours for each track.
pub const Index = struct {
    tracks: u32 = 0,
    note_off: []const u32 = &.{},
    contour_off: []const u32 = &.{},
    notes: []const Note = &.{},
    contour: []const u8 = &.{},

    pub const magic = "HMEL".*;
    pub const version: u32 = 1;

    pub fn trackNotes(self: Index, t: u32) []const Note {
        return self.notes[self.note_off[t]..self.note_off[t + 1]];
    }
    pub fn trackContour(self: Index, t: u32) []const u8 {
        return self.contour[self.contour_off[t]..self.contour_off[t + 1]];
    }

    /// Parses an encoded index. The slices point into `bytes`, which must be
    /// 4-byte aligned and outlive the index.
    pub fn decode(bytes: []const u8) !Index {
        if (bytes.len < 12 or !std.mem.eql(u8, bytes[0..4], &magic)) return error.BadIndex;
        const ver = std.mem.readInt(u32, bytes[4..8], .little);
        if (ver != version) return error.BadIndex;
        const n = std.mem.readInt(u32, bytes[8..12], .little);
        const offs_len = 2 * (n + 1) * 4;
        if (bytes.len < 12 + offs_len) return error.BadIndex;
        if (@intFromPtr(bytes.ptr) % 4 != 0) return error.Unaligned;
        const offs: [*]const u32 = @ptrCast(@alignCast(bytes.ptr + 12));
        const note_off = offs[0 .. n + 1];
        const contour_off = offs[n + 1 .. 2 * (n + 1)];
        const nn = note_off[n];
        const nc = contour_off[n];
        const body = 12 + offs_len;
        if (bytes.len < body + nn * 3 + nc) return error.BadIndex;
        const notes_ptr: [*]const Note = @ptrCast(bytes.ptr + body);
        return .{
            .tracks = n,
            .note_off = note_off,
            .contour_off = contour_off,
            .notes = notes_ptr[0..nn],
            .contour = bytes[body + nn * 3 .. body + nn * 3 + nc],
        };
    }
};

pub const Builder = struct {
    allocator: std.mem.Allocator,
    note_off: std.ArrayList(u32) = .empty,
    contour_off: std.ArrayList(u32) = .empty,
    notes: std.ArrayList(Note) = .empty,
    contour: std.ArrayList(u8) = .empty,

    pub fn deinit(self: *Builder) void {
        self.note_off.deinit(self.allocator);
        self.contour_off.deinit(self.allocator);
        self.notes.deinit(self.allocator);
        self.contour.deinit(self.allocator);
    }

    /// Appends the next track (tracks are numbered in order of adding).
    pub fn add(self: *Builder, notes: []const Note, contour: []const u8) !void {
        const a = self.allocator;
        if (self.note_off.items.len == 0) {
            try self.note_off.append(a, 0);
            try self.contour_off.append(a, 0);
        }
        try self.notes.appendSlice(a, notes);
        try self.contour.appendSlice(a, contour);
        try self.note_off.append(a, @intCast(self.notes.items.len));
        try self.contour_off.append(a, @intCast(self.contour.items.len));
    }

    pub fn encode(self: *Builder, out: *std.ArrayList(u8)) !void {
        const a = self.allocator;
        if (self.note_off.items.len == 0) {
            try self.note_off.append(a, 0);
            try self.contour_off.append(a, 0);
        }
        const n: u32 = @intCast(self.note_off.items.len - 1);
        out.clearRetainingCapacity();
        try out.appendSlice(a, &Index.magic);
        var b4: [4]u8 = undefined;
        std.mem.writeInt(u32, &b4, Index.version, .little);
        try out.appendSlice(a, &b4);
        std.mem.writeInt(u32, &b4, n, .little);
        try out.appendSlice(a, &b4);
        for (self.note_off.items) |v| {
            std.mem.writeInt(u32, &b4, v, .little);
            try out.appendSlice(a, &b4);
        }
        for (self.contour_off.items) |v| {
            std.mem.writeInt(u32, &b4, v, .little);
            try out.appendSlice(a, &b4);
        }
        try out.appendSlice(a, std.mem.sliceAsBytes(self.notes.items));
        try out.appendSlice(a, self.contour.items);
    }
};

/// Local alignment of note intervals (Smith-Waterman). Key-free because it
/// compares intervals, and tempo-free because it ignores durations. A step
/// may skip up to two reference notes or one query note, and the interval
/// is then measured across the skipped notes, so one stray note costs a
/// skip penalty instead of breaking two intervals.
pub fn noteScore(q: []const Note, r: []const Note, opts: MatchOptions, work: []f32) f32 {
    if (q.len < 2 or r.len < 2) return 0;
    const L = 8;
    const V = @Vector(L, f32);
    const P = 3; // leading pad so j - 3 is always a valid index
    const m = r.len;
    const mp = (m + L - 1) / L * L;
    const stride = P + mp;
    std.debug.assert(work.len >= noteWorkLen(m));
    var r2 = work[0..stride];
    var r1 = work[stride .. 2 * stride];
    var r0 = work[2 * stride .. 3 * stride];
    const dr = work[3 * stride .. 3 * stride + 3 * mp];
    @memset(work[0 .. 3 * stride], 0);
    // Reference intervals across 1, 2 and 3 notes; impossible ones are huge
    // so they score -1.
    for (0..3) |k| {
        const d = dr[k * mp .. (k + 1) * mp];
        for (d, 0..) |*v, j| {
            v.* = if (j < m and j >= k + 1) @as(f32, @floatFromInt(@as(i32, r[j].pitch) - @as(i32, r[j - k - 1].pitch))) * 0.2 else 1e6;
        }
    }
    const inv: V = @splat(1.0 / opts.interval_tolerance);
    const one: V = @splat(1.0);
    const neg1: V = @splat(-1.0);
    const zero: V = @splat(0.0);
    var best: f32 = 0;
    for (1..q.len) |i| {
        const dq1: V = @splat(@as(f32, @floatFromInt(@as(i32, q[i].pitch) - @as(i32, q[i - 1].pitch))) * 0.2);
        const has2 = i >= 2;
        const dq2: V = @splat(if (has2) @as(f32, @floatFromInt(@as(i32, q[i].pitch) - @as(i32, q[i - 2].pitch))) * 0.2 else 0);
        var j: usize = 0;
        while (j < mp) : (j += L) {
            var acc = zero;
            inline for (0..3) |k| {
                const d: V = dr[k * mp + j ..][0..L].*;
                const pen: V = @splat(@as(f32, @floatFromInt(k)) * opts.gap_penalty);
                const p1: V = r1[P + j - k - 1 ..][0..L].*;
                acc = vmax(acc, p1 + vmax(neg1, one - @abs(dq1 - d) * inv) - pen);
                if (has2) {
                    const p2: V = r2[P + j - k - 1 ..][0..L].*;
                    acc = vmax(acc, p2 + vmax(neg1, one - @abs(dq2 - d) * inv) - pen - @as(V, @splat(opts.gap_penalty)));
                }
            }
            r0[P + j ..][0..L].* = acc;
        }
        // Padding lanes past the last note must stay empty.
        @memset(r0[P + m .. P + mp], 0);
        for (r0[P .. P + m]) |v| best = @max(best, v);
        const t = r2;
        r2 = r1;
        r1 = r0;
        r0 = t;
    }
    return best;
}

/// Lane-wise max without NaN handling, which WebAssembly's f32x4.max
/// would otherwise force into scalar code.
inline fn vmax(a: @Vector(8, f32), b: @Vector(8, f32)) @Vector(8, f32) {
    return @select(f32, a > b, a, b);
}

/// Scratch floats `noteScore` needs for a reference of `m` notes.
pub fn noteWorkLen(m: usize) usize {
    const mp = (m + 7) / 8 * 8;
    return 3 * (3 + mp) + 3 * mp;
}

/// Best alignment of a query contour against a reference contour, over
/// start positions and tempo scales: a coarse grid first, then a finer one
/// around its best point. The transposition is the median pitch difference;
/// errors are folded by octave (an octave slip costs one semitone) and
/// capped.
pub fn contourCost(q: []const u8, r: []const u8, opts: MatchOptions, diffs: []f32, out: *Candidate) void {
    out.cost = std.math.inf(f32);
    var qv: usize = 0;
    for (q) |v| {
        if (v != unvoiced) qv += 1;
    }
    if (qv < 4 or r.len < 4) return;
    const qn: f32 = @floatFromInt(q.len);
    const rl: f32 = @floatFromInt(r.len);
    const steps = @max(opts.scale_steps, 2);
    const ratio = @log(opts.scale_max / opts.scale_min) / @as(f32, @floatFromInt(steps - 1));
    var best_si: f32 = 0;
    // Coarse: every other scale, every other start.
    var si: u32 = 0;
    while (si < steps) : (si += 2) {
        const scale = opts.scale_min * @exp(ratio * @as(f32, @floatFromInt(si)));
        const span = scale * qn;
        var start: f32 = -0.25 * span;
        while (start + 0.75 * span <= rl) : (start += 2) {
            if (evalAlignment(q, r, start, scale, qv, opts, diffs, out)) best_si = @floatFromInt(si);
        }
    }
    if (out.cost == std.math.inf(f32)) return;
    // Fine: half-steps of scale and single frames around the best.
    const s0 = out.start;
    var ds: f32 = -1;
    while (ds <= 1) : (ds += 0.5) {
        const scale = opts.scale_min * @exp(ratio * (best_si + ds));
        var dt: f32 = -2;
        while (dt <= 2) : (dt += 1) _ = evalAlignment(q, r, s0 + dt, scale, qv, opts, diffs, out);
    }
}

/// Scores one alignment; updates `out` and returns true if it is the best.
fn evalAlignment(q: []const u8, r: []const u8, start: f32, scale: f32, qv: usize, opts: MatchOptions, diffs: []f32, out: *Candidate) bool {
    const rl: f32 = @floatFromInt(r.len);
    var k: usize = 0;
    for (q, 0..) |qvv, i| {
        if (qvv == unvoiced) continue;
        const pos = start + (@as(f32, @floatFromInt(i)) + 0.5) * scale;
        if (pos < 0 or pos >= rl) continue;
        const rv = r[@intFromFloat(pos)];
        if (rv == unvoiced) continue;
        diffs[k] = @as(f32, @floatFromInt(@as(i32, qvv) - @as(i32, rv))) / 5.0;
        k += 1;
    }
    if (@as(f32, @floatFromInt(k)) < opts.min_overlap * @as(f32, @floatFromInt(qv))) return false;
    // Unmatched query frames count as capped errors; give up early if even
    // perfect matches couldn't win.
    const missing = @as(f32, @floatFromInt(qv - k)) * opts.error_cap;
    const qvf: f32 = @floatFromInt(qv);
    if (missing / qvf >= out.cost) return false;
    const tr = median(diffs[0..k]);
    var sum: f32 = missing;
    for (diffs[0..k]) |d| sum += foldError(d - tr, opts.error_cap);
    const cost = sum / qvf;
    if (cost >= out.cost) return false;
    out.cost = cost;
    out.start = start;
    out.scale = scale;
    out.transpose = tr;
    return true;
}

fn foldError(d: f32, cap: f32) f32 {
    var e = @abs(d);
    if (e > 6) e = @abs(e - 12) + 1; // octave slip
    return @min(e, cap);
}

/// Median by quickselect; reorders `xs`.
fn median(xs: []f32) f32 {
    if (xs.len == 0) return 0;
    const k = xs.len / 2;
    var lo: usize = 0;
    var hi: usize = xs.len - 1;
    while (lo < hi) {
        const pivot = xs[lo + (hi - lo) / 2];
        var i = lo;
        var j = hi;
        while (i <= j) {
            while (xs[i] < pivot) i += 1;
            while (xs[j] > pivot) j -= 1;
            if (i <= j) {
                const t = xs[i];
                xs[i] = xs[j];
                xs[j] = t;
                i += 1;
                if (j == 0) break;
                j -= 1;
            }
        }
        if (k <= j) {
            hi = j;
        } else if (k >= i) {
            lo = i;
        } else break;
    }
    return xs[k];
}

pub const Matcher = struct {
    allocator: std.mem.Allocator,
    note_scores: std.ArrayList(f32) = .empty,
    order: std.ArrayList(u32) = .empty,
    row: std.ArrayList(f32) = .empty,
    diffs: std.ArrayList(f32) = .empty,
    results: std.ArrayList(Candidate) = .empty,

    pub fn deinit(self: *Matcher) void {
        const a = self.allocator;
        self.note_scores.deinit(a);
        self.order.deinit(a);
        self.row.deinit(a);
        self.diffs.deinit(a);
        self.results.deinit(a);
    }

    /// Ranks the index's tracks against a query; results sorted by cost.
    pub fn match(self: *Matcher, index: Index, q_notes: []const Note, q_contour: []const u8, opts: MatchOptions) ![]const Candidate {
        const a = self.allocator;
        const n = index.tracks;
        try self.note_scores.resize(a, n);
        try self.order.resize(a, n);
        try self.diffs.resize(a, q_contour.len + 1);
        var max_notes: usize = 0;
        for (0..n) |t| max_notes = @max(max_notes, index.note_off[t + 1] - index.note_off[t]);
        try self.row.resize(a, noteWorkLen(max_notes));
        for (0..n) |t| self.note_scores.items[t] = noteScore(q_notes, index.trackNotes(@intCast(t)), opts, self.row.items);
        // Keep the `shortlist` best note scores, best first.
        const k = @min(n, opts.shortlist);
        var kept: usize = 0;
        for (0..n) |t| {
            const s = self.note_scores.items[t];
            if (kept == k and s <= self.note_scores.items[self.order.items[k - 1]]) continue;
            var pos = if (kept < k) kept else k - 1;
            while (pos > 0 and self.note_scores.items[self.order.items[pos - 1]] < s) : (pos -= 1) {
                self.order.items[pos] = self.order.items[pos - 1];
            }
            self.order.items[pos] = @intCast(t);
            if (kept < k) kept += 1;
        }
        try self.results.resize(a, k);
        for (self.order.items[0..k], 0..) |t, i| {
            var c = Candidate{ .track = t, .cost = std.math.inf(f32), .note_score = self.note_scores.items[t], .start = 0, .scale = 1, .transpose = 0 };
            if (i < opts.rerank) contourCost(q_contour, index.trackContour(t), opts, self.diffs.items, &c);
            self.results.items[i] = c;
        }
        // Insertion sort of the re-ranked head by cost.
        const r = self.results.items[0..@min(k, opts.rerank)];
        for (1..@max(r.len, 1)) |i| {
            const c = r[i];
            var j = i;
            while (j > 0 and r[j - 1].cost > c.cost) : (j -= 1) r[j] = r[j - 1];
            r[j] = c;
        }
        return self.results.items;
    }
};

// ---- tests --------------------------------------------------------------

fn synthMelody(allocator: std.mem.Allocator, midis: []const f32, note_s: f32, sr: u32) ![]f32 {
    const per: usize = @intFromFloat(note_s * @as(f32, @floatFromInt(sr)));
    const out = try allocator.alloc(f32, per * midis.len);
    var phase: f64 = 0;
    for (midis, 0..) |m, ni| {
        const hz: f64 = 440.0 * std.math.pow(f64, 2, (m - 69) / 12.0);
        for (0..per) |i| {
            phase += 2 * std.math.pi * hz / @as(f64, @floatFromInt(sr));
            var v: f64 = 0;
            for (1..6) |h| v += @sin(phase * @as(f64, @floatFromInt(h))) / @as(f64, @floatFromInt(h));
            out[ni * per + i] = @floatCast(0.3 * v);
        }
    }
    return out;
}

test "tracks the pitch of a harmonic tone" {
    const a = std.testing.allocator;
    const tune = [_]f32{ 60, 62, 64, 65, 67, 65, 64, 62 };
    const x = try synthMelody(a, &tune, 0.5, 11025);
    defer a.free(x);
    var ex = try Extractor.init(a, .{});
    defer ex.deinit();
    try ex.run(x);
    // Most frames should be voiced and within a quarter tone of the note.
    const fr = ex.params.frameRate();
    var good: usize = 0;
    for (ex.track.items, 0..) |v, t| {
        const note = @min(tune.len - 1, @as(usize, @intFromFloat(@as(f32, @floatFromInt(t)) / fr / 0.5)));
        if (v > 0 and @abs(v - tune[note]) < 0.5) good += 1;
    }
    try std.testing.expect(good * 10 >= ex.track.items.len * 8);
    try std.testing.expect(ex.notes.items.len >= 6 and ex.notes.items.len <= 10);
}

test "a transposed, slower hum finds its song" {
    const a = std.testing.allocator;
    var ex = try Extractor.init(a, .{});
    defer ex.deinit();
    var b = Builder{ .allocator = a };
    defer b.deinit();
    var prng = std.Random.DefaultPrng.init(7);
    const rnd = prng.random();
    var target: [16]f32 = undefined;
    for (0..20) |song| {
        var tune: [16]f32 = undefined;
        for (&tune) |*m| m.* = 57 + @as(f32, @floatFromInt(rnd.intRangeAtMost(u8, 0, 14)));
        if (song == 13) target = tune;
        const x = try synthMelody(a, &tune, 0.4, 11025);
        defer a.free(x);
        try ex.run(x);
        try b.add(ex.notes.items, ex.contour.items);
    }
    var bytes: std.ArrayList(u8) = .empty;
    defer bytes.deinit(a);
    try b.encode(&bytes);
    const aligned = try a.alignedAlloc(u8, .@"4", bytes.items.len);
    defer a.free(aligned);
    @memcpy(aligned, bytes.items);
    const index = try Index.decode(aligned);
    try std.testing.expectEqual(@as(u32, 20), index.tracks);
    // Hum notes 4..12 of song 13, three semitones up and 20% slower.
    var hum: [8]f32 = undefined;
    for (&hum, 0..) |*m, i| m.* = target[4 + i] + 3;
    const q = try synthMelody(a, &hum, 0.48, 11025);
    defer a.free(q);
    try ex.run(q);
    var m = Matcher{ .allocator = a };
    defer m.deinit();
    const res = try m.match(index, ex.notes.items, ex.contour.items, .{});
    try std.testing.expectEqual(@as(u32, 13), res[0].track);
    try std.testing.expect(@abs(res[0].transpose - 3) < 0.5);
}
