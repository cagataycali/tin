// Sorting two million random integers with a comparison function passed to the sort.
const std = @import("std");

/// like Rust's black_box: the optimizer cannot see the value
fn opaqueValue(comptime T: type, v: T) T {
    var x = v;
    const p: *volatile T = &x;
    return p.*;
}

/// Park-Miller "minimal standard" random numbers (Schrage's method: never overflows 32 bits).
fn nextRand(s: i32) i32 {
    const t = 16807 * @rem(s, 127773) - 2836 * @divTrunc(s, 127773);
    return if (t <= 0) t + 2147483647 else t;
}

pub fn main(init: std.process.Init) !void {
    const gpa = init.gpa;
    var seed = opaqueValue(i32, 7);
    var xs: std.ArrayList(i32) = .empty;
    defer xs.deinit(gpa);
    for (0..2000000) |_| {
        seed = nextRand(seed);
        try xs.append(gpa, seed);
    }
    const s = try gpa.dupe(i32, xs.items);
    defer gpa.free(s);
    std.mem.sort(i32, s, {}, std.sort.asc(i32));
    for (1..s.len) |i| if (s[i - 1] > s[i]) std.debug.panic("not sorted at {d}", .{i});
    var check: i32 = 0;
    var i: usize = 0;
    while (i < s.len) : (i += 1000) check = @rem(check + @rem(s[i], 1000), 1000000);
    var buf: [256]u8 = undefined;
    var w = std.Io.File.stdout().writer(init.io, &buf);
    try w.interface.print("{d} sorted: first {d}, median {d}, last {d}, check {d}\n", .{ s.len, s[0], s[s.len / 2], s[s.len - 1], check });
    try w.interface.flush();
}
