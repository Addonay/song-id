//! Song recognition core: everything except the WebAssembly bindings.

pub const fft = @import("fft.zig");
pub const spectrogram = @import("spectrogram.zig");
pub const resample = @import("resample.zig");
pub const fingerprint = @import("fingerprint.zig");
pub const index = @import("index.zig");
pub const pipeline = @import("pipeline.zig");
pub const melody = @import("melody.zig");

test {
    @import("std").testing.refAllDecls(@This());
}
