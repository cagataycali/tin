// Sieve of Eratosthenes: array writes in a tight loop.
const std = @import("std");

/// like Rust's black_box: the optimizer cannot see the value
fn opaqueValue(comptime T: type, v: T) T {
    var x = v;
    const p: *volatile T = &x;
    return p.*;
}

pub fn main(init: std.process.Init) !void {
    const limit = opaqueValue(usize, 10_000_000);
    const composite = try init.gpa.alloc(bool, limit);
    defer init.gpa.free(composite);
    @memset(composite, false);
    var count: usize = 0;
    var largest: usize = 0;
    for (2..limit) |n| {
        if (composite[n]) continue;
        count += 1;
        largest = n;
        var m = n * n;
        while (m < limit) : (m += n) composite[m] = true;
    }
    var buf: [256]u8 = undefined;
    var w = std.Io.File.stdout().writer(init.io, &buf);
    try w.interface.print("{d} primes below {d}, largest {d}\n", .{ count, limit, largest });
    try w.interface.flush();
}
