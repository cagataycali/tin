// Spectral norm: the largest eigenvalue of an infinite matrix, by power iteration (n = 800).
const std = @import("std");

/// like Rust's black_box: the optimizer cannot see the value
fn opaqueValue(comptime T: type, v: T) T {
    var x = v;
    const p: *volatile T = &x;
    return p.*;
}

fn a(i: usize, j: usize) f64 {
    return 1.0 / @as(f64, @floatFromInt((i + j) * (i + j + 1) / 2 + i + 1));
}

fn mulAv(v: []const f64, out: []f64) void {
    for (0..v.len) |i| {
        var s: f64 = 0;
        for (0..v.len) |j| s += a(i, j) * v[j];
        out[i] = s;
    }
}

fn mulAtv(v: []const f64, out: []f64) void {
    for (0..v.len) |i| {
        var s: f64 = 0;
        for (0..v.len) |j| s += a(j, i) * v[j];
        out[i] = s;
    }
}

fn mulAtAv(v: []const f64, out: []f64, tmp: []f64) void {
    mulAv(v, tmp);
    mulAtv(tmp, out);
}

pub fn main(init: std.process.Init) !void {
    const gpa = init.gpa;
    const n = opaqueValue(usize, 800);
    const u = try gpa.alloc(f64, n);
    const v = try gpa.alloc(f64, n);
    const tmp = try gpa.alloc(f64, n);
    @memset(u, 1.0);
    @memset(v, 0.0);
    @memset(tmp, 0.0);
    for (0..10) |_| {
        mulAtAv(u, v, tmp);
        mulAtAv(v, u, tmp);
    }
    var vbv: f64 = 0;
    var vv: f64 = 0;
    for (0..n) |i| {
        vbv += u[i] * v[i];
        vv += v[i] * v[i];
    }
    var buf: [256]u8 = undefined;
    var w = std.Io.File.stdout().writer(init.io, &buf);
    try w.interface.print("{d:.9}\n", .{@sqrt(vbv / vv)});
    try w.interface.flush();
}
