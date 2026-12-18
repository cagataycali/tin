// Binary trees: allocate and free many small trees (the benchmarks-game shape).
const std = @import("std");

/// like Rust's black_box: the optimizer cannot see the value
fn opaqueValue(comptime T: type, v: T) T {
    var x = v;
    const p: *volatile T = &x;
    return p.*;
}

const Tree = struct { left: ?*Tree, right: ?*Tree }; // null = Empty

fn make(a: std.mem.Allocator, depth: i32) !*Tree {
    const t = try a.create(Tree);
    t.* = if (depth == 0) .{ .left = null, .right = null } else .{ .left = try make(a, depth - 1), .right = try make(a, depth - 1) };
    return t;
}

fn check(t: ?*const Tree) i32 {
    const n = t orelse return 0;
    return 1 + check(n.left) + check(n.right);
}

fn drop(a: std.mem.Allocator, t: ?*Tree) void {
    const n = t orelse return;
    drop(a, n.left);
    drop(a, n.right);
    a.destroy(n);
}

pub fn main(init: std.process.Init) !void {
    const a = init.gpa;
    var buf: [1024]u8 = undefined;
    var w = std.Io.File.stdout().writer(init.io, &buf);
    const out = &w.interface;
    const max_depth = opaqueValue(i32, 16);
    const stretch = max_depth + 1;
    const st = try make(a, stretch);
    try out.print("stretch tree of depth {d} check: {d}\n", .{ stretch, check(st) });
    drop(a, st);
    const long_lived = try make(a, max_depth);
    var depth: i32 = 4;
    while (depth <= max_depth) : (depth += 2) {
        const iterations = @as(i32, 1) << @intCast(max_depth - depth + 4);
        var total: i32 = 0;
        for (0..@intCast(iterations)) |_| {
            const t = try make(a, depth);
            total += check(t);
            drop(a, t);
        }
        try out.print("{d} trees of depth {d} check: {d}\n", .{ iterations, depth, total });
    }
    try out.print("long lived tree of depth {d} check: {d}\n", .{ max_depth, check(long_lived) });
    drop(a, long_lived);
    try out.flush();
}
