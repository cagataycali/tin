// N-body: the Jovian planets, a float-heavy simulation over arrays.
const std = @import("std");

/// like Rust's black_box: the optimizer cannot see the value
fn opaqueValue(comptime T: type, v: T) T {
    var x = v;
    const p: *volatile T = &x;
    return p.*;
}

const solar_mass: f64 = 39.47841760435743; // 4 * pi * pi
const days: f64 = 365.24;

const Bodies = struct { x: [5]f64, y: [5]f64, z: [5]f64, vx: [5]f64, vy: [5]f64, vz: [5]f64, m: [5]f64 };

fn bodies() Bodies {
    var b = Bodies{
        .x = .{ 0.0, 4.84143144246472090e+00, 8.34336671824457987e+00, 1.28943695621391310e+01, 1.53796971148509165e+01 },
        .y = .{ 0.0, -1.16032004402742839e+00, 4.12479856412430479e+00, -1.51111514016986312e+01, -2.59193146099879641e+01 },
        .z = .{ 0.0, -1.03622044471123109e-01, -4.03523417114321381e-01, -2.23307578892655734e-01, 1.79258772950371181e-01 },
        .vx = .{ 0.0, 1.66007664274403694e-03 * days, -2.76742510726862411e-03 * days, 2.96460137564761618e-03 * days, 2.68067772490389322e-03 * days },
        .vy = .{ 0.0, 7.69901118419740425e-03 * days, 4.99852801234917238e-03 * days, 2.37847173959480950e-03 * days, 1.62824170038242295e-03 * days },
        .vz = .{ 0.0, -6.90460016972063023e-05 * days, 2.30417297573763929e-05 * days, -2.96589568540237556e-05 * days, -9.51592254519715870e-05 * days },
        .m = .{ solar_mass, 9.54791938424326609e-04 * solar_mass, 2.85885980666130812e-04 * solar_mass, 4.36624404335156298e-05 * solar_mass, 5.15138902046611451e-05 * solar_mass },
    };
    var px: f64 = 0;
    var py: f64 = 0;
    var pz: f64 = 0;
    for (0..5) |i| {
        px += b.vx[i] * b.m[i];
        py += b.vy[i] * b.m[i];
        pz += b.vz[i] * b.m[i];
    }
    b.vx[0] = 0.0 - px / solar_mass;
    b.vy[0] = 0.0 - py / solar_mass;
    b.vz[0] = 0.0 - pz / solar_mass;
    return b;
}

fn energy(b: *const Bodies) f64 {
    var e: f64 = 0;
    for (0..5) |i| {
        e += 0.5 * b.m[i] * (b.vx[i] * b.vx[i] + b.vy[i] * b.vy[i] + b.vz[i] * b.vz[i]);
        for (i + 1..5) |j| {
            const dx = b.x[i] - b.x[j];
            const dy = b.y[i] - b.y[j];
            const dz = b.z[i] - b.z[j];
            e -= b.m[i] * b.m[j] / @sqrt(dx * dx + dy * dy + dz * dz);
        }
    }
    return e;
}

fn advance(b: *Bodies, dt: f64) void {
    for (0..5) |i| {
        for (i + 1..5) |j| {
            const dx = b.x[i] - b.x[j];
            const dy = b.y[i] - b.y[j];
            const dz = b.z[i] - b.z[j];
            const d2 = dx * dx + dy * dy + dz * dz;
            const mag = dt / (d2 * @sqrt(d2));
            const mi = b.m[i] * mag;
            const mj = b.m[j] * mag;
            b.vx[i] -= dx * mj;
            b.vy[i] -= dy * mj;
            b.vz[i] -= dz * mj;
            b.vx[j] += dx * mi;
            b.vy[j] += dy * mi;
            b.vz[j] += dz * mi;
        }
    }
    for (0..5) |i| {
        b.x[i] += dt * b.vx[i];
        b.y[i] += dt * b.vy[i];
        b.z[i] += dt * b.vz[i];
    }
}

pub fn main(init: std.process.Init) !void {
    var buf: [256]u8 = undefined;
    var w = std.Io.File.stdout().writer(init.io, &buf);
    var b = bodies();
    try w.interface.print("{d:.9}\n", .{energy(&b)});
    for (0..opaqueValue(usize, 500000)) |_| advance(&b, 0.01);
    try w.interface.print("{d:.9}\n", .{energy(&b)});
    try w.interface.flush();
}
