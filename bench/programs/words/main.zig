// Strings: build a text, split it, count words in a map, write JSON by hand.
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

fn lessThan(_: void, a: []const u8, b: []const u8) bool {
    return std.mem.lessThan(u8, a, b);
}

pub fn main(init: std.process.Init) !void {
    const gpa = init.gpa;
    const syl = [_][]const u8{ "ka", "to", "ri", "ne", "su", "lo", "mi", "pa" };
    var seed = opaqueValue(i32, 42);
    var parts: std.ArrayList([]const u8) = .empty;
    for (0..1000000) |_| {
        seed = nextRand(seed);
        const r: usize = @intCast(@rem(seed, 512));
        try parts.append(gpa, try std.mem.concat(gpa, u8, &.{ syl[r % 8], syl[r / 8 % 8], syl[r / 64] }));
    }
    const text = try std.mem.join(gpa, " ", parts.items);

    var counts: std.StringHashMapUnmanaged(i32) = .empty;
    var it = std.mem.splitScalar(u8, text, ' ');
    while (it.next()) |word| {
        const e = try counts.getOrPut(gpa, word);
        if (!e.found_existing) e.value_ptr.* = 0;
        e.value_ptr.* += 1;
    }

    var keys: std.ArrayList([]const u8) = .empty;
    var kit = counts.keyIterator();
    while (kit.next()) |k| try keys.append(gpa, k.*);
    std.mem.sort([]const u8, keys.items, {}, lessThan);
    var fields: std.ArrayList([]const u8) = .empty;
    var best: []const u8 = "";
    var best_n: i32 = 0;
    for (keys.items) |k| {
        const n = counts.get(k).?;
        try fields.append(gpa, try std.fmt.allocPrint(gpa, "\"{s}\":{d}", .{ k, n }));
        if (n > best_n) {
            best = k;
            best_n = n;
        }
    }
    const body = try std.mem.join(gpa, ",", fields.items);
    const json = try std.fmt.allocPrint(gpa, "{{{s}}}", .{body});
    var buf: [256]u8 = undefined;
    var w = std.Io.File.stdout().writer(init.io, &buf);
    try w.interface.print("{d} chars, {d} distinct words, json {d} chars, top {s} x{d}\n", .{ text.len, counts.count(), json.len, best, best_n });
    try w.interface.flush();
}
