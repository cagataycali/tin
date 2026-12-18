// Mandelbrot set: floating-point arithmetic in nested loops.
const std = @import("std");

/// like Rust's black_box: the optimizer cannot see the value
fn opaqueValue(comptime T: type, v: T) T {
    var x = v;
    const p: *volatile T = &x;
    return p.*;
}

fn escape(cr: f64, ci: f64, limit: i32) i32 {
    var zr: f64 = 0;
    var zi: f64 = 0;
    var i: i32 = 0;
    while (i < limit and zr * zr + zi * zi <= 4.0) : (i += 1) {
        const next = zr * zr - zi * zi + cr;
        zi = 2.0 * zr * zi + ci;
        zr = next;
    }
    return i;
}

pub fn main(init: std.process.Init) !void {
    const size = opaqueValue(i32, 800);
    var total: i32 = 0;
    var inside: i32 = 0;
    var row: i32 = 0;
    while (row < size) : (row += 1) {
        var col: i32 = 0;
        while (col < size) : (col += 1) {
            const fs: f64 = @floatFromInt(size);
            const x = @as(f64, @floatFromInt(col)) / fs * 3.0 - 2.0;
            const y = @as(f64, @floatFromInt(row)) / fs * 3.0 - 1.5;
            const n = escape(x, y, 200);
            total += n;
            if (n == 200) inside += 1;
        }
    }
    var buf: [256]u8 = undefined;
    var w = std.Io.File.stdout().writer(init.io, &buf);
    try w.interface.print("{d}x{d}: {d} points inside, {d} iterations\n", .{ size, size, inside, total });
    try w.interface.flush();
}
