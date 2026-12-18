// JSON: write 100,000 records as text, parse them with the standard library, sum fields, serialize again.
// Parsed into untyped values (std.json.Value), like Tin's parseJson, JSON.parse and json.loads.
const std = @import("std");

/// like Rust's black_box: the optimizer cannot see the value
fn opaqueValue(comptime T: type, v: T) T {
    var x = v;
    const p: *volatile T = &x;
    return p.*;
}

pub fn main(init: std.process.Init) !void {
    var arena = std.heap.ArenaAllocator.init(init.gpa);
    defer arena.deinit();
    const a = arena.allocator();
    const n = opaqueValue(usize, 100000);
    var text: std.ArrayList(u8) = .empty;
    try text.append(a, '[');
    for (0..n) |i| {
        if (i > 0) try text.append(a, ',');
        try text.print(a, "{{\"id\":{d},\"name\":\"user{d}\",\"tags\":[\"t{d}\",\"t{d}\"],\"score\":{d},\"active\":{s}}}", .{ i, i, i % 7, i % 11, i * 7 % 1000, if (i % 3 == 0) "false" else "true" });
    }
    try text.append(a, ']');
    const doc = try std.json.parseFromSliceLeaky(std.json.Value, a, text.items, .{});
    var total: i64 = 0;
    var tags: usize = 0;
    var active: usize = 0;
    for (doc.array.items) |r| {
        if (r.object.get("active").?.bool) {
            active += 1;
            total += r.object.get("score").?.integer;
        }
        tags += r.object.get("tags").?.array.items.len;
    }
    const out = try std.json.Stringify.valueAlloc(a, doc, .{});
    var buf: [256]u8 = undefined;
    var w = std.Io.File.stdout().writer(init.io, &buf);
    try w.interface.print("{d} bytes in, {d} records, {d} active, score {d}, {d} tags, {d} bytes out\n", .{ text.items.len, doc.array.items.len, active, total, tags, out.len });
    try w.interface.flush();
}
