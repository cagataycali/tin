// Fannkuch-redux: permutations and in-place array reversal (the benchmarks-game algorithm, n = 10).
const std = @import("std");

/// like Rust's black_box: the optimizer cannot see the value
fn opaqueValue(comptime T: type, v: T) T {
    var x = v;
    const p: *volatile T = &x;
    return p.*;
}

pub fn main(init: std.process.Init) !void {
    const n = opaqueValue(usize, 10);
    var perm1: [32]usize = undefined;
    var perm: [32]usize = undefined;
    var count: [32]usize = undefined;
    for (0..n) |i| perm1[i] = i;
    var max_flips: i32 = 0;
    var checksum: i32 = 0;
    var perm_count: i32 = 0;
    var r = n;
    outer: while (true) {
        while (r != 1) : (r -= 1) count[r - 1] = r;
        @memcpy(perm[0..n], perm1[0..n]);
        var flips: i32 = 0;
        var k = perm[0];
        while (k != 0) : (k = perm[0]) {
            std.mem.reverse(usize, perm[0 .. k + 1]);
            flips += 1;
        }
        max_flips = @max(max_flips, flips);
        checksum += if (@rem(perm_count, 2) == 0) flips else -flips;
        while (true) {
            if (r == n) break :outer;
            const perm0 = perm1[0];
            for (0..r) |i| perm1[i] = perm1[i + 1];
            perm1[r] = perm0;
            count[r] -= 1;
            if (count[r] > 0) break;
            r += 1;
        }
        perm_count += 1;
    }
    var buf: [256]u8 = undefined;
    var w = std.Io.File.stdout().writer(init.io, &buf);
    try w.interface.print("{d}\nPfannkuchen({d}) = {d}\n", .{ checksum, n, max_flips });
    try w.interface.flush();
}
