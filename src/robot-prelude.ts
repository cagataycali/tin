// The standard library of a program that declares a `robot` (added only then, like
// src/serve-prelude.ts, so a program without one may still name its own types Pose or Robot).
// Browser-safe: just Tin source. The checker lowers `Arm()` to __robot_new and `Pose { j: a }` to
// __pose after checking the joint names (src/checker.ts openRobot / checkPose).

import { ROBOT_CHAINS_TIN } from './robot-chains.ts'

export const ROBOT_PRELUDE = String.raw`
/// One joint of a robot's description: its hard range and the fastest it may move (radians per second).
type JointSpec = { name: string, lo: Angle, hi: Angle, vmax: float }
/// A robot of kind R, declared with \`robot R = <registry id>\` and opened with \`R()\`.
resource type Robot<R> = { kind: string, model: string, world: string, __w: int, joints: JointSpec[], __q: float[], __v: float[], __target: float[], __t: i64, __period: float, __lo: float[], __hi: float[], __validators: ((Pose, Observation) => Option<string>)[], __estop: bool, __pace: int, __watchdog: float, __look: () => Image[], __real: bool, __obs: bool, __refi: int, __events: RobotEvent[], __evT: i64, __mount: int, __seq: int, __stateAt: float, __halt: bool, __skills: string[], __skillFns: (() => Policy)[], __skill: string, __skillAt: int, __skillFor: float, __skillLast: string, __verbs: int, __dev: string, __evh: int }
fn __robot_new<R>(marker: R, kind: string, model: string, world: string, names: string[], lo: float[], hi: float[], vmax: float[]): Robot<R> {
  var js: JointSpec[] = []
  for i in 0..names.len {
    js.push(JointSpec { name: names[i], lo: lo[i] * 1rad, hi: hi[i] * 1rad, vmax: vmax[i] })
  }
  // every joint starts at 0 rad, or at the nearest end of its range when 0 is outside it
  var q: float[] = []
  var v: float[] = []
  for i in 0..names.len {
    q.push(if 0.0 < lo[i] { lo[i] } else if 0.0 > hi[i] { hi[i] } else { 0.0 })
    v.push(0.0)
  }
  // a device on the mesh ("mesh|<tenant>/<id>") is reached through std/mesh's rpcs, here in Tin (ROBOT_MESHWORLD_PRELUDE);
  // any other world than the built-in kinematic one lives in the host (robot_* imports). Either way it opens here, and
  // its joints start where it puts them
  var w = 0
  let remote = world.startsWith("mesh|")
  if remote {
    let at = __robot_remote_open(kind, model, world.slice(5, world.len), names)
    for i in 0..names.len { q[i] = at[i] }
  } else if world != "kin" {
    w = __robot_world_open(kind, model, world)
    for i in 0..names.len { q[i] = __robot_world_q(w, i) }
  }
  // real hardware ("feetech|<port>|<calibration>") and a device on the mesh run on the wall clock; the arm's watchdog
  // (250 ms) is on from the start (a device on the mesh runs its own)
  let feetech = world.startsWith("feetech|")
  let real = feetech || remote
  let wd = if feetech { 0.25 } else { 0.0 }
  if feetech { __robot_world_watch(w, wd) }
  Robot { kind, model, world: if feetech { "feetech" } else if remote { "mesh" } else { world }, __w: w, joints: js, __q: q, __v: v, __target: q, __t: i64(0), __period: 0.02, __lo: lo, __hi: hi, __validators: [], __estop: false, __pace: if real { 1 } else { 0 }, __watchdog: wd, __look: __robot_no_look, __real: real, __obs: false, __refi: -1, __events: [], __evT: i64(-1), __mount: 0, __seq: 0, __stateAt: 0.0, __halt: false, __skills: [], __skillFns: [], __skill: "", __skillAt: 0 - 1, __skillFor: 0.0, __skillLast: "", __verbs: 0, __dev: if remote { world.slice(5, world.len) } else { "" }, __evh: 0 }
}
// \`skills: [wave, home]\`: the policies this robot runs by name (for agents, and for peers when it is served)
fn __robot_skilled<R>(r: Robot<R>, names: string[], fns: (() => Policy)[]): Robot<R> {
  r.__skills = names
  r.__skillFns = fns
  r
}
/// The robot's skills, by name (\`robot Arm = so101 { skills: [wave] }\`).
fn Robot.skills<R>(r: Robot<R>): string[] => r.__skills
/// The policy of one of the robot's skills, or None for a name it does not have.
fn Robot.skill<R>(r: Robot<R>, name: string): Option<Policy> {
  for i in 0..r.__skills.len {
    if r.__skills[i] == name { return Some((r.__skillFns[i])()) }
  }
  None
}
/// A robot on real hardware: the operator approves opening it, once per program run, before any motor moves.
guarded tool fn robotHardware(plan: string): string => plan
/// A robot on the mesh moves again after an e-stop: a person approves it.
guarded tool fn robotResume(plan: string): string => plan
fn __robot_new_hw<R>(marker: R, kind: string, model: string, world: string, names: string[], lo: float[], hi: float[], vmax: float[]): Robot<R> {
  let port = if world.startsWith("mesh|") { "the mesh as " + world.slice(5, world.len) } else { world.split("|")[1] }
  let ok = match approve robotHardware("open {kind} ({model}) on {port}: real motors move under this program") {
    Ok(_) => true,
    Err(_) => false,
  }
  if !ok { panic("{kind}: opening the arm on {port} was not approved (tin run --yes approves it)") }
  __robot_new(marker, kind, model, world, names, lo, hi, vmax)
}

/// One joint as observed: where it is and how fast it is moving (radians per second).
type Joint = { name: string, position: Angle, velocity: float }
/// What the robot reports at one moment: the time since it opened, every joint, and a frame from each camera
/// \`arm.look\` named (none by default).
type Observation = { t: Duration, joints: Joint[], images: Image[] }
/// The frame from one camera, or None when this observation has no image from it.
fn Observation.image(o: Observation, camera: string): Option<Image> {
  for im in o.images {
    if im.camera == camera { return Some(im) }
  }
  None
}
/// Where one joint is, or None for a name this robot does not have.
fn Observation.get(o: Observation, joint: string): Option<Angle> {
  for j in o.joints {
    if j.name == joint { return Some(j.position) }
  }
  None
}
/// Where one joint is; panics with the joint list for a name this robot does not have.
fn Observation.at(o: Observation, joint: string): Angle {
  for j in o.joints {
    if j.name == joint { return j.position }
  }
  let names = o.joints.map(j => j.name).join(", ")
  panic("no joint '{joint}' (the robot has {names})")
}
fn Observation.show(o: Observation): string {
  var parts: string[] = []
  for j in o.joints { parts.push("{j.name}: {j.position}") }
  for im in o.images { parts.push(im.show()) }
  "t={o.t} " + parts.join(", ")
}

/// One camera frame: w × h pixels, three bytes per pixel (red, green, blue), rows from the top.
type Image = { camera: string, w: int, h: int, rgb: Bytes }
/// One pixel: red, green and blue, each 0 to 255.
type Pixel = { r: int, g: int, b: int }
/// The pixel at column x, row y (0, 0 is the top left); panics outside the image.
fn Image.at(im: Image, x: int, y: int): Pixel {
  if x < 0 || y < 0 || x >= im.w || y >= im.h { panic("at({x}, {y}) is outside the {im.w}×{im.h} image") }
  let p = __ptr(im.rgb.__s) + 4 + (y * im.w + x) * 3
  Pixel { r: __load8(p), g: __load8(p + 1), b: __load8(p + 2) }
}
fn Image.show(im: Image): string => "{im.camera} {im.w}×{im.h}"
/// The frame as a PNG file (8-bit RGB; the pixels are stored, not compressed): for writeBytes, or image(png, "image/png")
/// so an agent can look at it.
fn Image.png(im: Image): Bytes {
  let row = 1 + 3 * im.w
  let raw = row * im.h
  let blocks = max(1, (raw + 65534) / 65535)
  let z = 2 + 5 * blocks + raw + 4
  let total = 8 + 25 + 12 + z + 12
  let o = __bytes_new(total)
  let b = o + 4
  let sig = [137, 80, 78, 71, 13, 10, 26, 10]
  for i in 0..8 { __store8(b + i, sig[i]) }
  // IHDR: width, height, 8 bits per channel, colour type 2 (RGB), deflate, no filter method, no interlace
  __png_u32(b + 8, 13)
  __png_tag(b + 12, "IHDR")
  __png_u32(b + 16, im.w)
  __png_u32(b + 20, im.h)
  __store8(b + 24, 8)
  __store8(b + 25, 2)
  __store8(b + 26, 0)
  __store8(b + 27, 0)
  __store8(b + 28, 0)
  let crcs = __png_crc_table()
  __png_u32(b + 29, __png_crc(crcs, b + 12, 17))
  // IDAT: a zlib stream of stored deflate blocks over the rows, each row led by filter 0 (none)
  let d = b + 33
  __png_u32(d, z)
  __png_tag(d + 4, "IDAT")
  var q = d + 8
  __store8(q, 0x78)
  __store8(q + 1, 0x01)
  q = q + 2
  let src = __ptr(im.rgb.__s) + 4
  var left = raw
  var at = 0
  var a1 = 1
  var a2 = 0
  for k in 0..blocks {
    let n = min(left, 65535)
    __store8(q, if k == blocks - 1 { 1 } else { 0 })
    __store8(q + 1, n & 255)
    __store8(q + 2, n.ushr(8))
    __store8(q + 3, (n ^ 65535) & 255)
    __store8(q + 4, (n ^ 65535).ushr(8))
    q = q + 5
    for i in 0..n {
      let pos = at + i
      let y = pos / row
      let x = pos - y * row
      let v = if x == 0 { 0 } else { __load8(src + y * 3 * im.w + x - 1) }
      __store8(q + i, v)
      a1 = (a1 + v) % 65521
      a2 = (a2 + a1) % 65521
    }
    q = q + n
    at = at + n
    left = left - n
  }
  __png_u32(q, a2.shl(16) | a1)
  q = q + 4
  __png_u32(q, __png_crc(crcs, d + 4, 4 + z))
  q = q + 4
  // IEND
  __png_u32(q, 0)
  __png_tag(q + 4, "IEND")
  __png_u32(q + 8, __png_crc(crcs, q + 4, 4))
  __bytes_raw(o)
}
/// Write the frame to a PNG file.
fn Image.save(im: Image, path: string): Result<int, string> => writeBytes(path, im.png())
fn __png_u32(p: int, x: int) {
  __store8(p, x.ushr(24) & 255)
  __store8(p + 1, x.ushr(16) & 255)
  __store8(p + 2, x.ushr(8) & 255)
  __store8(p + 3, x & 255)
}
fn __png_tag(p: int, t: string) {
  for i in 0..4 { __store8(p + i, __load8(__ptr(t) + 4 + i)) }
}
fn __png_crc_table(): int[] {
  let wide: i64 = 0xEDB88320
  let poly = wide.lo32()
  var t: int[] = []
  for n in 0..256 {
    var c = n
    for k in 0..8 {
      c = if c & 1 == 1 { poly ^ c.ushr(1) } else { c.ushr(1) }
    }
    t.push(c)
  }
  t
}
fn __png_crc(t: int[], p: int, n: int): int {
  var c = 0 - 1
  for i in 0..n { c = t[(c ^ __load8(p + i)) & 255] ^ c.ushr(8) }
  c ^ (0 - 1)
}

/// One frame from a camera of this robot's world: a camera the model names (so101's "wrist_cam"), or "free",
/// a camera that frames the whole robot. w and h are 1 to 4096 pixels.
fn Robot.camera<R>(r: Robot<R>, name: string, w: int, h: int): Result<Image, string> {
  if w < 1 || h < 1 || w > 4096 || h > 4096 { return Err("a camera frame is 1 to 4096 pixels on each side, got {w}×{h}") }
  if r.world == "kin" { return Err("the built-in kinematic world has no geometry to draw: declare the robot with world: mujoco or world: py") }
  let px = __robot_world_camera(r.__w, name, w, h)
  if px.len == 0 { return Err(__robot_world_error()) }
  Ok(Image { camera: name, w, h, rgb: px })
}
/// Every later observation (and so every policy tick) carries a w × h frame from each of these cameras;
/// arm.look([], 0, 0) stops it. Panics on a camera the world cannot draw.
fn Robot.look<R>(r: inout Robot<R>, cameras: string[], w: int, h: int) {
  for c in cameras {
    match r.camera(c, w, h) {
      Ok(_) => {}
      Err(e) => panic("look: camera '{c}': {e}")
    }
  }
  // a closure, so a program that never calls look (or camera) never imports the camera (native builds have none)
  let handle = r.__w
  r.__look = () => {
    var ims: Image[] = []
    for c in cameras {
      let px = __robot_world_camera(handle, c, w, h)
      if px.len == 0 { panic("camera '{c}': {__robot_world_error()}") }
      ims.push(Image { camera: c, w, h, rgb: px })
    }
    ims
  }
}
fn __robot_no_look(): Image[] => []

/// What the robot sees now.
fn Robot.observe<R>(r: Robot<R>): Observation {
  var js: Joint[] = []
  for i in 0..r.joints.len {
    js.push(Joint { name: r.joints[i].name, position: r.__q[i] * 1rad, velocity: r.__v[i] })
  }
  Observation { t: float(r.__t) / 1.0e9 * 1s, joints: js, images: (r.__look)() }
}
/// The robot's current targets, as a Pose of every joint.
fn Robot.target<R>(r: Robot<R>): Pose {
  var q: Angle[] = []
  for x in r.__target { q.push(x * 1rad) }
  Pose { __names: r.jointNames(), __q: q }
}

// The built-in kinematic world ("kin"): each joint is a first-order servo (time constant 40 ms) with a
// speed limit (the description's vmax), held inside its hard range, integrated in 2 ms substeps.
// Deterministic and the same on every host, because it is plain Tin. It is not physics: no gravity,
// contacts or dynamics.
// The clock counts whole nanoseconds, so time never drifts however many ticks run.
fn __robot_advance<R>(r: inout Robot<R>, seconds: float) {
  // real hardware: the world writes the targets now and again every 20 ms while the time passes on the wall clock
  // (each write is a heartbeat for the arm's watchdog, so a long wait never reads as a stalled program)
  if r.__real {
    __robot_world_step(&r, seconds)
    r.__t = r.__t + i64(round(seconds * 1.0e9))
    __robot_mesh_step(&r)
    return
  }
  if r.__w > 0 {
    let ns = i64(round(seconds * 1.0e9))
    __robot_world_step(&r, float(ns) / 1.0e9)
    r.__t = r.__t + ns
    __robot_mesh_step(&r)
    return
  }
  let h = i64(2000000)
  var left = i64(round(seconds * 1.0e9))
  while left > i64(0) {
    let step = if left < h { left } else { h }
    let dt = float(step) / 1.0e9
    let k = 1.0 - exp(0.0 - dt / 0.04)
    for i in 0..r.__q.len {
      let lim = r.joints[i].vmax * dt
      var dq = (r.__target[i] - r.__q[i]) * k
      if dq > lim { dq = lim }
      if dq < 0.0 - lim { dq = 0.0 - lim }
      var nq = r.__q[i] + dq
      let lo = r.joints[i].lo / 1rad
      let hi = r.joints[i].hi / 1rad
      if nq < lo { nq = lo }
      if nq > hi { nq = hi }
      r.__v[i] = (nq - r.__q[i]) / dt
      r.__q[i] = nq
    }
    r.__t = r.__t + step
    left = left - step
  }
  __robot_mesh_step(&r)
}
// The safety gate: every write to a robot passes it, in this order, and a refused pose changes nothing.
//   1. estop latched → refused
//   2. unknown joint → refused          3. not a finite angle (NaN, ±inf) → refused
//   4. hard range (the description): the program's own code is clipped to it; an agent is refused
//   5. safe bounds (arm.safe): clipped for the program's own code; an agent is refused
//   6. speed (agents only): a target more than vmax × one period from where the joint is → refused
//   7. validators (arm.validate), in the order added → refused with their reason
// write false only checks. byAgent is true for writes that come from a model (arm.tool()); dt is the period for the speed check.
// None when written, else why it was refused.
/// A number as the verbs say it: at most three decimals, no trailing zeros (1.454, not 1.4537551775245385).
fn __robot_num(x: float): string {
  var s = x.fixed(3)
  while s.endsWith("0") && !s.endsWith(".0") { s = s.slice(0, s.len - 1) }
  if s == "-0.0" { "0.0" } else { s }
}
fn __robot_gate<R>(r: inout Robot<R>, p: Pose, byAgent: bool, dt: float, write: bool): Option<string> {
  // telemetry only (a traced run, r.__obs): which joint a refusal is about (plain ints: a Robot is passed by value
  // often, and a heap field would add work to every copy)
  if r.__obs { r.__refi = -1 }
  if r.__estop { return Some("{r.kind} is emergency-stopped (arm.resume() clears it)") }
  var idx: int[] = []
  var xs: float[] = []
  for k in 0..p.__names.len {
    let name = p.__names[k]
    var found = 0 - 1
    for i in 0..r.joints.len {
      if r.joints[i].name == name { found = i }
    }
    if found < 0 {
      let names = r.jointNames().join(", ")
      return Some("{r.kind} has no joint '{name}' (it has {names})")
    }
    if r.__obs { r.__refi = found }
    let x = p.__q[k] / 1rad
    if x != x || x > 1.0e300 || x < 0.0 - 1.0e300 { return Some("{r.kind}: the target for '{name}' is not a finite angle") }
    let j = r.joints[found]
    let lo = j.lo / 1rad
    let hi = j.hi / 1rad
    var y = x
    if x < lo || x > hi {
      if byAgent { return Some("{name} target {x * 1rad} is outside its range {j.lo}..{j.hi}") }
      y = if x < lo { lo } else { hi }
    }
    let slo = r.__lo[found]
    let shi = r.__hi[found]
    if y < slo || y > shi {
      if byAgent { return Some("{name} target {y * 1rad} is outside its safe bounds {slo * 1rad}..{shi * 1rad}") }
      y = if y < slo { slo } else { shi }
    }
    if byAgent && dt > 0.0 {
      let d = y - r.__q[found]
      let lim = j.vmax * dt
      if d > lim + 0.000000001 || d < 0.0 - lim - 0.000000001 { return Some("{name} would move {d * 1rad} in one {dt * 1s} step; the most is {lim * 1rad} ({j.vmax} rad/s)") }
    }
    idx.push(found)
    xs.push(y)
  }
  var q: Angle[] = []
  for x in xs { q.push(x * 1rad) }
  var names: string[] = []
  for i in idx { names.push(r.joints[i].name) }
  let checked = Pose { __names: names, __q: q }
  if r.__obs { r.__refi = -1 }
  if r.__validators.len > 0 {
    let o = r.observe()
    for v in r.__validators {
      match v(checked, o) {
        Some(why) => return Some(why),
        None => {},
      }
    }
  }
  if write {
    for k in 0..idx.len { r.__target[idx[k]] = xs[k] }
  }
  None
}
fn __robot_set<R>(r: inout Robot<R>, p: Pose) {
  match __robot_gate(&r, p, false, 0.0, true) {
    Some(why) => panic(why),
    None => {},
  }
}
/// One control step: write the pose's targets (joints it leaves out hold) and let one period (20 ms) pass.
/// The pose passes the safety gate first: out-of-range targets are clipped to the hard range and the
/// safe bounds; an unknown joint, a target that is not a finite angle, a validator's refusal or a latched
/// estop panics with the reason.
fn Robot.act<R>(r: inout Robot<R>, p: Pose) {
  __robot_set(&r, p)
  __robot_advance(&r, r.__period)
}
/// Move to a pose in a straight line over the given time, one control step per period (each step passes
/// the safety gate), then settle there.
fn Robot.reach<R>(r: inout Robot<R>, p: Pose, over: Duration) {
  let from = r.target()
  let total = over / 1s
  var n = int(total / r.__period + 0.5)
  if n < 1 { n = 1 }
  for s in 1..(n + 1) {
    let f = float(s) / float(n)
    var q: Angle[] = []
    for i in 0..p.__names.len {
      let a = from.get(p.__names[i]).or(p.__q[i])
      q.push(a + (p.__q[i] - a) * f)
    }
    __robot_set(&r, Pose { __names: p.__names, __q: q })
    __robot_advance(&r, r.__period)
  }
}
/// Narrow where one joint may be sent, inside its hard range: targets outside are clipped (from an
/// agent, refused). A joint the robot lacks, or bounds outside the hard range or the wrong way round, panic.
fn Robot.safe<R>(r: inout Robot<R>, joint: string, lo: Angle, hi: Angle) {
  for i in 0..r.joints.len {
    if r.joints[i].name == joint {
      let j = r.joints[i]
      if lo > hi { panic("safe bounds for '{joint}' are the wrong way round: {lo}..{hi}") }
      if lo < j.lo || hi > j.hi { panic("safe bounds for '{joint}' must be inside its range {j.lo}..{j.hi}, got {lo}..{hi}") }
      r.__lo[i] = lo / 1rad
      r.__hi[i] = hi / 1rad
      return
    }
  }
  let names = r.jointNames().join(", ")
  panic("{r.kind} has no joint '{joint}' (it has {names})")
}
/// Add a check every write must pass: f gets the pose (after clipping) and the current observation and
/// returns None to allow it or Some(reason) to refuse it. A refusal panics in act/reach and ends a run
/// with a fault.
fn Robot.validate<R>(r: inout Robot<R>, f: (Pose, Observation) => Option<string>) {
  r.__validators.push(f)
}
/// Emergency stop: every joint holds where it is now, and nothing is written until resume(). A robot on the mesh
/// is stopped on its own machine too, at once; that stop is never refused.
fn Robot.estop<R>(r: inout Robot<R>) {
  r.__estop = true
  r.__target = r.__q
  if r.world == "mesh" { __robot_remote_cmd(r, "estop") } else { __robot_emit(&r, RobotEStop { engaged: true, by: "this program" }) }
}
/// Clear an emergency stop. A robot on the mesh resumes only on a person's yes (as its own machine requires).
fn Robot.resume<R>(r: inout Robot<R>) {
  if r.world == "mesh" {
    let ok = match approve robotResume("resume {r.kind} ({r.model}) on the mesh: it moves again under this program") {
      Ok(_) => true,
      Err(_) => false,
    }
    if !ok { panic("{r.kind}: resuming it was not approved (tin run --yes approves it)") }
    let why = __robot_remote_cmd(r, "resume")
    if why != "" { panic("{r.kind} on the mesh did not resume: {why}") }
  } else if r.__estop { __robot_emit(&r, RobotEStop { engaged: false, by: "this program" }) }
  r.__estop = false
}
/// Is the robot emergency-stopped?
fn Robot.stopped<R>(r: Robot<R>): bool => r.__estop

/// What happens to a robot, as it happens: its state (an observation, each time it moved on), an e-stop latched or
/// released and by whom, a fault and why, a run started or ended.
type RobotEvent = RobotState(Observation) | RobotEStop { engaged: bool, by: string } | RobotFault { reason: string } | RobotRun { started: bool, what: string }

/// The robot's events as they happen. A robot on the mesh reports its device's own (its state at the device's rate,
/// an e-stop pressed there, a fault, a run); a robot here reports this program's (each time it moved on, an e-stop,
/// a run). "for ev in arm.events()" waits for each.
fn Robot.events<R>(r: Robot<R>): Stream<RobotEvent> => stream(limit => __robot_next_event(r, limit))

// at most 256 events wait for a reader; the oldest goes first. A robot served on the mesh tells it there too.
fn __robot_emit<R>(r: inout Robot<R>, e: RobotEvent) {
  __robot_queue(&r, e)
  __robot_tell(r, e)
}
fn __robot_queue<R>(r: inout Robot<R>, e: RobotEvent) {
  if r.__events.len >= 256 { r.__events = r.__events.slice(1, r.__events.len) }
  r.__events.push(e)
}

fn __robot_next_event<R>(r: Robot<R>, limit: Duration): Result<Option<RobotEvent>, string> {
  if r.__events.len > 0 {
    let e = r.__events[0]
    r.__events = r.__events.slice(1, r.__events.len)
    return Ok(Some(e))
  }
  if r.world == "mesh" { return __robot_remote_event(r, limit) }
  // here: the robot's state each time it moved on; nothing new waits the time given (another task may move it)
  if r.__t != r.__evT {
    r.__evT = r.__t
    return Ok(Some(RobotState(r.observe())))
  }
  sleep(limit)
  Ok(None)
}

// a device's event ({"name", "payload"}, strands-robots' mesh/stream.py) as this robot's
fn __robot_event_from<R>(r: Robot<R>, text: string): Option<RobotEvent> {
  let j = match parseJson(text) {
    Ok(v) => v
    Err(_) => return None
  }
  let name = j.field("name").asStr().or("")
  let p = j.field("payload")
  if name == "state" {
    var js: Joint[] = []
    for i in 0..r.joints.len {
      let n = r.joints[i].name
      js.push(Joint { name: n, position: p.field("{n}.pos").asNum().or(r.__q[i]) * 1rad, velocity: p.field("{n}.vel").asNum().or(0.0) })
    }
    return Some(RobotState(Observation { t: p.field("t").asNum().or(0.0) * 1s, joints: js, images: [] }))
  }
  if name == "estop" { return Some(RobotEStop { engaged: p.field("engaged").asBool().or(true), by: p.field("by").asStr().or(p.field("approved_by").asStr().or("")) }) }
  if name == "fault" { return Some(RobotFault { reason: p.field("reason").asStr().or("") }) }
  if name == "run.started" || name == "run.stopped" { return Some(RobotRun { started: name == "run.started", what: p.stringify() }) }
  None
}
/// Hold every target and let time pass.
fn Robot.wait<R>(r: inout Robot<R>, d: Duration) {
  __robot_advance(&r, d / 1s)
}
/// What a paced run does with a tick whose write lands after the next tick should have started: SkipLate counts
/// it as a miss and goes on from there; FaultLate ends the run with a fault (the robot holds where it is).
type OnMiss = | SkipLate | FaultLate
/// Pace every later run on the wall clock, one tick per period, like real hardware: a tick starts on its grid point,
/// and its write waits until one period after the previous write, however long the policy took. A write that lands
/// past its deadline without having been held back is a miss (counted in RunResult.misses, the worst in .late) and
/// the grid moves to it. A hold is never a miss.
fn Robot.realtime<R>(r: inout Robot<R>, onMiss: OnMiss) {
  r.__pace = match onMiss {
    SkipLate => 1,
    FaultLate => 2,
  }
}
/// Run on the world's own clock again (the default for a simulated world): no waiting, no misses.
fn Robot.virtual<R>(r: inout Robot<R>) {
  if r.__real { panic("{r.kind} is real hardware: its runs are on the wall clock") }
  r.__pace = 0
}
/// A heartbeat on the command path of every paced run: when more than \`timeout\` passes on the wall clock between
/// two ticks (a policy that stalls, a remote that stops answering), the late action is not written, every joint
/// holds where it is and the run ends with a fault. 0s turns it off. A run on a virtual clock never lapses (no time
/// passes between its ticks).
fn Robot.watchdog<R>(r: inout Robot<R>, timeout: Duration) {
  if !(timeout >= 0s) || timeout / 1s > 1.0e9 { panic("a watchdog timeout is a finite time of 0s or more, got {timeout}") }
  r.__watchdog = timeout / 1s
  // a hardware world also holds the arm itself, on its own thread, while the program is stuck
  if r.__w > 0 { __robot_world_watch(r.__w, r.__watchdog) }
}
/// The robot's joint names, in the order of its description.
fn Robot.jointNames<R>(r: Robot<R>): string[] => r.joints.map(j => j.name)
/// Where a floating-base robot (a humanoid, a quadruped) is in a physics world: position in metres (x forward,
/// z up) and orientation as a w, x, y, z quaternion.
type BasePose = { x: float, y: float, z: float, quat: float[] }
/// The robot's base, or None when it is fixed to the world or the world does not report it (the kinematic one).
fn Robot.base<R>(r: Robot<R>): Option<BasePose> {
  if r.__w == 0 { return None }
  let x = __robot_world_base(r.__w, 0)
  if x != x { return None }
  Some(BasePose { x, y: __robot_world_base(r.__w, 1), z: __robot_world_base(r.__w, 2), quat: [__robot_world_base(r.__w, 3), __robot_world_base(r.__w, 4), __robot_world_base(r.__w, 5), __robot_world_base(r.__w, 6)] })
}
/// Where a named body of the robot's scene is (a game piece, say): metres in the world frame (z up), and the scene's
/// cell it rests on, if any (agi.diy's board: resting within half a cell of a centre, the nearest one).
type SceneBody = { name: string, x: float, y: float, z: float, cell: Option<string> }
/// A body of the scene, or None for a name the scene does not have or a world that reports no bodies (kin).
fn Robot.body<R>(r: Robot<R>, name: string): Option<SceneBody> {
  if r.__w == 0 { return None }
  let s = __robot_world_body(r.__w, name)
  if s == "" { return None }
  let parts = s.split("\t")
  let xyz = parts[0].split(" ")
  if xyz.len != 3 { return None }
  let cell = if parts.len > 1 && parts[1] != "" { Some(parts[1]) } else { None }
  Some(SceneBody { name, x: parseFloat(xyz[0]).or(0.0), y: parseFloat(xyz[1]).or(0.0), z: parseFloat(xyz[2]).or(0.0), cell })
}
/// The description of one joint, or None for a name the robot does not have.
fn Robot.joint<R>(r: Robot<R>, name: string): Option<JointSpec> {
  for j in r.joints {
    if j.name == name { return Some(j) }
  }
  None
}
/// Joint targets by name: \`Pose { shoulder_pan: 0.5rad, elbow_flex: 30deg }\`. A joint left out holds its last target.
type Pose = { __names: string[], __q: Angle[] }
fn __pose(names: string[], q: Angle[]): Pose => Pose { __names: names, __q: q }
/// The target for one joint, or None when this pose leaves it out.
fn Pose.get(p: Pose, joint: string): Option<Angle> {
  for i in 0..p.__names.len {
    if p.__names[i] == joint { return Some(p.__q[i]) }
  }
  None
}
/// This pose with one more (or a changed) joint target; the name is checked when the pose is written to a robot.
fn Pose.with(p: Pose, joint: string, target: Angle): Pose {
  var names = p.__names
  var q = p.__q
  for i in 0..names.len {
    if names[i] == joint {
      q[i] = target
      return Pose { __names: names, __q: q }
    }
  }
  names.push(joint)
  q.push(target)
  Pose { __names: names, __q: q }
}
/// The joints this pose sets, in the order written.
fn Pose.joints(p: Pose): string[] => p.__names
fn Pose.show(p: Pose): string {
  var parts: string[] = []
  for i in 0..p.__names.len { parts.push("{p.__names[i]}: {p.__q[i]}") }
  if parts.len == 0 { "Pose \{}" } else { "Pose \{ " + parts.join(", ") + " }" }
}

/// One waypoint of a sequence: where to go and how long the straight-line move there takes.
type Waypoint = { pose: Pose, over: Duration }
/// A waypoint: \`step(Pose { elbow_flex: 30deg }, 1s)\`.
fn step(pose: Pose, over: Duration): Waypoint => Waypoint { pose, over }

/// What decides the next action from an observation. Make one with policy(f), sequence([...]),
/// chunked(f, n), hold() or perturb(p, seed, amount). An action of None is a hold: nothing is written,
/// every joint keeps its last target, and the run counts it (a hold is never a miss).
type Policy =
  | PolicyFn((Observation) => Option<Pose>)
  | PolicySequence(Waypoint[])
  | PolicyChunked((Observation) => Pose[], int)
  | PolicyHold
  | PolicyPerturb(Policy, int, Angle)
  | PolicyReplay(Tape)
  | PolicyExt(string, string)
/// A policy from a function of the observation.
fn policy(f: (Observation) => Option<Pose>): Policy => PolicyFn(f)
/// Waypoints one after another, each a straight-line ramp from the one before (the first from where the
/// targets were when the run started); after the last it holds.
fn sequence(steps: Waypoint[]): Policy => PolicySequence(steps)
/// f returns a chunk of actions, played one per tick; f is asked again every n ticks or when the chunk
/// runs out. An empty chunk holds.
fn chunked(f: (Observation) => Pose[], n: int): Policy => PolicyChunked(f, if n < 1 { 1 } else { n })
/// Never writes anything: every joint keeps its target.
fn hold(): Policy => PolicyHold
/// p, plus noise of up to ±amount on every joint p moves; the noise is fixed by the seed, so a run repeats exactly.
fn perturb(p: Policy, seed: int, amount: Angle): Policy => PolicyPerturb(p, seed, amount)
fn Policy.show(p: Policy): string => match p {
  PolicyFn(_) => "policy(fn)",
  PolicySequence(s) => "sequence({s.len} steps)",
  PolicyChunked(_, n) => "chunked(every {n} ticks)",
  PolicyHold => "hold()",
  PolicyPerturb(inner, seed, a) => "perturb({inner.show()}, seed {seed}, ±{a})",
  PolicyReplay(t) => "replay({t.robot}, {t.actions.len} ticks at {t.hz}Hz)",
  PolicyExt(kind, spec) => "{kind.replace("?", "")}(\"{spec}\")",
}

/// Why a run ended.
type StoppedBy = | Steps | StopWhen | Estop | Fault(string)
fn StoppedBy.show(s: StoppedBy): string => match s {
  Steps => "steps",
  StopWhen => "stopWhen",
  Estop => "estop",
  Fault(why) => "fault: {why}",
}
/// What a run did: ticks run, holds (the policy returned None), misses (a paced tick whose write was late; a run
/// on a virtual clock is never late) and how late the worst one was, the time it covered, its rate and what ended it.
type RunResult = { steps: int, holds: int, misses: int, late: Duration, seconds: Duration, hz: Frequency, stoppedBy: StoppedBy, final: Observation, tape: Tape }

/// A recorded run: the robot, the rate, where every joint started, and for each tick the action the policy
/// gave (None = a hold) and where every joint was after it (radians, the description's joint order).
/// replay(tape) plays the actions back; arm.verify(tape) checks a replay reproduces the joints exactly.
type Tape = { robot: string, hz: float, joints: string[], start: float[], actions: Option<Pose>[], q: float[][] }
/// A run turned back into a policy: tick k plays the recorded action k; after the last it holds.
fn replay(t: Tape): Policy => PolicyReplay(t)
// onnx("<preset>" | path), hub("owner/repo"), remote("https://…"): the checker lowers a call of these names here
// (src/checker.ts), after checking a literal spec at compile time; kind "onnx?" etc. = a spec built at run time
fn __policy_ext(kind: string, spec: string): Policy => PolicyExt(kind, spec)
/// The first place two tapes differ (robot, rate, joints, start, a tick's action or a joint position), or
/// None when they are identical; positions are compared exactly.
fn Tape.diff(a: Tape, b: Tape): Option<string> {
  if a.robot != b.robot { return Some("robot {a.robot} vs {b.robot}") }
  if a.hz != b.hz { return Some("rate {a.hz}Hz vs {b.hz}Hz") }
  if a.joints != b.joints { return Some("joints differ") }
  for i in 0..a.start.len {
    if a.start[i] != b.start[i] { return Some("start: {a.joints[i]} {a.start[i]} vs {b.start[i]}") }
  }
  if a.q.len != b.q.len { return Some("{a.q.len} ticks vs {b.q.len}") }
  for k in 0..a.q.len {
    if a.actions[k] != b.actions[k] { return Some("tick {k}: action {a.actions[k]} vs {b.actions[k]}") }
    for i in 0..a.q[k].len {
      if a.q[k][i] != b.q[k][i] { return Some("tick {k}: {a.joints[i]} {a.q[k][i]} vs {b.q[k][i]}") }
    }
  }
  None
}
fn __nums(xs: float[]): Json => Arr(xs.map(x => Num(x)))
/// The tape as JSON: {"tape": "tin-robot/1", "robot", "hz", "joints", "start", "ticks": [{"a": {joint: rad} | null, "q": [...]}]}.
fn Tape.json(t: Tape): Json {
  var ticks: Json[] = []
  for k in 0..t.q.len {
    let a = match t.actions[k] {
      None => Null,
      Some(p) => {
        var kv: (string, Json)[] = []
        for i in 0..p.__names.len { kv.push((p.__names[i], Num(p.__q[i] / 1rad))) }
        Obj(kv)
      },
    }
    ticks.push(Obj([("a", a), ("q", __nums(t.q[k]))]))
  }
  Obj([("tape", Str("tin-robot/1")), ("robot", Str(t.robot)), ("hz", Num(t.hz)), ("joints", Arr(t.joints.map(j => Str(j)))), ("start", __nums(t.start)), ("ticks", Arr(ticks))])
}
/// Write the tape to a file as JSON (capability fs.write).
fn Tape.save(t: Tape, path: string): Result<int, string> => writeFile(path, t.json().stringify())
fn __floats(j: Json, what: string): Result<float[], string> {
  var out: float[] = []
  for x in j.items() {
    match x.asNum() {
      Some(v) => out.push(v),
      None => return Err("tape: {what} must hold numbers"),
    }
  }
  Ok(out)
}
/// Read a tape from its JSON text; Err says what is wrong with it.
fn parseTape(text: string): Result<Tape, string> {
  let j = parseJson(text)?
  if j.field("tape").asStr() != Some("tin-robot/1") { return Err("not a robot tape (no \"tape\": \"tin-robot/1\")") }
  let robot = j.field("robot").asStr().or("")
  let hz = j.field("hz").asNum().or(0.0)
  var joints: string[] = []
  for x in j.field("joints").items() { joints.push(x.asStr().or("")) }
  let start = __floats(j.field("start"), "start")?
  var actions: Option<Pose>[] = []
  var q: float[][] = []
  for t in j.field("ticks").items() {
    let a = t.field("a")
    if a.isNull() { actions.push(None) } else {
      var names: string[] = []
      var vs: Angle[] = []
      for e in a.entries() {
        names.push(e.0)
        vs.push(e.1.asNum().or(0.0) * 1rad)
      }
      actions.push(Some(Pose { __names: names, __q: vs }))
    }
    q.push(__floats(t.field("q"), "q")?)
  }
  Ok(Tape { robot, hz, joints, start, actions, q })
}
/// Read a tape from a file (capability fs.read).
fn loadTape(path: string): Result<Tape, string> => parseTape(readFile(path)?)

// the state a run keeps for its policy between ticks
type PolicyState__ = { chunk: Pose[], at: int, asked: int, rng: int, start: Pose, ext: PolicyHandle, w: int }

fn __rand(s: inout PolicyState__): float {
  // Park–Miller minimal standard (Schrage's method keeps it inside 32-bit ints): the same seed, the
  // same numbers, on every host
  var x = 16807 * (s.rng % 127773) - 2836 * (s.rng / 127773)
  if x <= 0 { x += 2147483647 }
  s.rng = x
  float(x) / 2147483647.0
}
fn __policy_act(p: Policy, o: Observation, k: int, period: float, s: inout PolicyState__): Option<Pose> => match p {
  PolicyFn(f) => f(o),
  PolicyHold => None,
  PolicySequence(steps) => __sequence_at(steps, float(k) * period, s.start),
  PolicyChunked(f, n) => {
    if s.at >= s.chunk.len || k - s.asked >= n {
      s.chunk = f(o)
      s.at = 0
      s.asked = k
    }
    if s.at >= s.chunk.len { None } else {
      let a = s.chunk[s.at]
      s.at += 1
      Some(a)
    }
  },
  PolicyReplay(t) => if k < t.actions.len { t.actions[k] } else { None },
  PolicyExt(_, _) => __policy_ext_act(&s.ext, s.w, o, period),
  PolicyPerturb(inner, _, amount) => match __policy_act(inner, o, k, period, &s) {
    None => None,
    Some(a) => {
      var q: Angle[] = []
      for x in a.__q { q.push(x + amount * (__rand(&s) * 2.0 - 1.0)) }
      Some(Pose { __names: a.__names, __q: q })
    },
  },
}
fn __sequence_at(steps: Waypoint[], t: float, start: Pose): Option<Pose> {
  var from = start
  var t0 = 0.0
  for w in steps {
    let d = w.over / 1s
    if t < t0 + d {
      let f = if d <= 0.0 { 1.0 } else { (t - t0) / d }
      var q: Angle[] = []
      for i in 0..w.pose.__names.len {
        let a = from.get(w.pose.__names[i]).or(start.get(w.pose.__names[i]).or(0rad))
        q.push(a + (w.pose.__q[i] - a) * f)
      }
      return Some(Pose { __names: w.pose.__names, __q: q })
    }
    for i in 0..w.pose.__names.len { from = from.with(w.pose.__names[i], w.pose.__q[i]) }
    t0 = t0 + d
  }
  if steps.len == 0 { None } else { Some(steps[steps.len - 1].pose) }
}
fn __policy_ext_of(p: Policy): Option<(string, string)> => match p {
  PolicyExt(kind, spec) => Some((kind, spec)),
  PolicyPerturb(inner, _, _) => __policy_ext_of(inner),
  _ => None,
}
fn __seed_of(p: Policy): int => match p {
  PolicyPerturb(_, seed, _) => {
    // any int seeds it: folded into 1..2147483646
    var x = seed % 2147483646
    if x < 0 { x += 2147483646 }
    x + 1
  },
  _ => 1,
}

/// Run a policy: every tick (1/hz) observe → policy → write → let one period pass, for round(seconds × hz)
/// ticks. In the built-in world the clock is virtual, so a run takes no wall time and repeats exactly.
fn Robot.run<R>(r: inout Robot<R>, p: Policy, seconds: Duration, hz: Frequency): RunResult =>
  __robot_run_told(&r, p, seconds, hz, o => false)
/// Like run, and stops early before the first tick where stop(observation) is true.
fn Robot.runUntil<R>(r: inout Robot<R>, p: Policy, seconds: Duration, hz: Frequency, stop: (Observation) => bool): RunResult =>
  __robot_run_told(&r, p, seconds, hz, stop)
// a run here is an event too: its start and its end (a robot on the mesh reports its own)
fn __robot_run_told<R>(r: inout Robot<R>, p: Policy, seconds: Duration, hz: Frequency, stop: (Observation) => bool): RunResult {
  __robot_emit(&r, RobotRun { started: true, what: "{p} for {seconds} at {hz}" })
  let res = __robot_run(&r, p, seconds, hz, stop)
  __robot_emit(&r, RobotRun { started: false, what: "{res.steps} steps, stopped by {res.stoppedBy}" })
  res
}
// Pacing on the wall clock (the reference's run/pace.py Pacer): ticks start on a grid one period apart; a tick's
// write waits until one period after the previous write (its floor), whatever the policy took. A write held back to
// its floor counts as written ON it (the sleep that held it may wake late; that is not lateness). A write that lands
// past its deadline (its tick's start + one period) without having been held is a miss: counted, the worst lateness
// kept, and the grid re-phases onto that write. A hold moves the grid one period on, or onto now when it outlasted
// its period. Times are seconds on now(); NaN = not yet.
type Pacer = { dt: float, spin: float, next: float, start: float, last: float, writing: float, held: bool, misses: int, worst: float }
fn __wall(): float => now() / 1s
// A plain sleep wakes late (on macOS up to ~2 ms at p99), which alone makes 100 Hz writes miss: sleep until
// \`spin\` before the target, then spin the rest, yielding (sleep(0s)) each turn so other tasks keep running.
fn __until(t: float, spin: float) {
  let left = t - __wall()
  if left > spin { sleep((left - spin) * 1s) }
  while spin > 0.0 && __wall() < t { sleep(0s) }
}
// spin: 2 ms (the reference's SPIN), at most half a period
fn __pacer(dt: float): Pacer {
  let nan = 0.0 / 0.0
  Pacer { dt, spin: if dt / 2.0 < 0.002 { dt / 2.0 } else { 0.002 }, next: nan, start: nan, last: nan, writing: nan, held: false, misses: 0, worst: 0.0 }
}
fn Pacer.begin(p: inout Pacer) {
  if p.next == p.next { __until(p.next, p.spin) }
  p.start = if p.next == p.next { p.next } else { __wall() }
}
fn Pacer.beforeWrite(p: inout Pacer) {
  let floor = p.last + p.dt
  p.held = floor == floor && floor > __wall()
  if floor == floor { __until(floor, p.spin) }
  p.writing = if p.held { floor } else { __wall() }
}
// true when this tick's write was on time
fn Pacer.afterWrite(p: inout Pacer): bool {
  let w = if p.writing == p.writing { p.writing } else { __wall() }
  p.last = w
  p.writing = 0.0 / 0.0
  let deadline = (if p.start == p.start { p.start } else { w }) + p.dt
  // 1 ns of slack: a write exactly on its deadline is on time, whatever the float rounding of the clock
  if w > deadline + 0.000000001 && !p.held {
    p.misses += 1
    if w - deadline > p.worst { p.worst = w - deadline }
    p.next = w
    return false
  }
  p.next = if deadline > w { deadline } else { w }
  true
}
fn Pacer.hold(p: inout Pacer) {
  let t = __wall()
  let s = if p.start == p.start { p.start } else { t }
  p.next = if s + p.dt > t { s + p.dt } else { t }
}

// seconds as a Duration, to 0.1 ms
fn __ms(s: float): Duration => round(s * 10000.0) / 10.0 * 1ms

// ── telemetry of a run (/ref/robot#observe) ───────────────────────────────────────────────
// A run opens one span \`robot.run <kind>\`; span_start answers 0 when telemetry is off, and then nothing below runs
// (one int compare per tick). On: one \`robot.window\` child span per second of run time (the timeline: counts, joint
// samples), events for clips, refusals, misses, watchdog trips and estop (16 per kind per window), and latency
// histograms (fixed bounds, OTel explicit-bucket style) on the run span, which the Node host turns into metrics.
type RunTel__ = { sp: int, wsp: int, w0: int, win: int, every: int, lat: float[], nb: float[], tick: int[], pol: int[], norm: int[], polSum: float, polMax: float, polMin: float, tickSum: float, tickMax: float, tickMin: float, normMax: float, wHolds: int, wMiss: int, wClips: int, wPolMax: float, wPolSum: float, wN: int, qs: string[], missEv: int, clips: int, clipEv: int, ev: string[] }
// 4 decimal places, as text
fn __robot_dp(x: float): string => "{round(x * 10000.0) / 10000.0}"
// the bucket of x: the first bound it does not exceed, or bounds.len when above them all
fn __rt_bucket(bounds: float[], x: float): int {
  var i = 0
  while i < bounds.len && x > bounds[i] { i += 1 }
  i
}
fn __rt_ints(xs: int[]): string => xs.map(x => "{x}").join(",")
fn __rt_floats(xs: float[]): string => xs.map(x => "{x}").join(",")
fn __rt_off(): RunTel__ => RunTel__ { sp: 0, wsp: 0, w0: 0, win: 1, every: 1, lat: [], nb: [], tick: [], pol: [], norm: [], polSum: 0.0, polMax: 0.0, polMin: 1.0e300, tickSum: 0.0, tickMax: 0.0, tickMin: 1.0e300, normMax: 0.0, wHolds: 0, wMiss: 0, wClips: 0, wPolMax: 0.0, wPolSum: 0.0, wN: 0, qs: [], missEv: 0, clips: 0, clipEv: 0, ev: [] }
fn __rt_start<R>(r: inout Robot<R>, p: Policy, rate: float, n: int, paced: bool): RunTel__ {
  let sp = __host_span_start("robot.run {r.kind}")
  if sp == 0 { return __rt_off() }
  r.__obs = true
  let spec = p.show()
  __host_span_attr("tin.robot.policy", spec)
  var a = ["tin.robot.kind\t{r.kind}", "tin.robot.model\t{r.model}", "tin.robot.world\t{r.world}", "tin.robot.joints\t{r.jointNames().join(",")}", "tin.robot.policy.spec_sha256\t{sha256(spec.bytes()).hex()}", "tin.robot.hz\t{rate}", "#tin.robot.ticks.planned\t{n}", "!tin.robot.paced\t{paced}", "!tin.robot.real\t{r.__real}"]
  if paced && r.__watchdog > 0.0 { a.push("tin.robot.watchdog_ms\t{r.__watchdog * 1000.0}") }
  __rt_attrs(a)
  let lat = [0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 25.0, 50.0, 100.0, 250.0, 1000.0]
  let nb = [0.001, 0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1.0, 2.0]
  var z: int[] = []
  var z2: int[] = []
  for i in 0..lat.len + 1 {
    z.push(0)
    z2.push(0)
  }
  var zn: int[] = []
  for i in 0..nb.len + 1 { zn.push(0) }
  let win = if rate < 1.0 { 1 } else { int(round(rate)) }
  // about 10 joint samples per window
  let every = if win < 10 { 1 } else { win / 10 }
  RunTel__ { sp, wsp: 0, w0: 0, win, every, lat, nb, tick: z, pol: z2, norm: zn, polSum: 0.0, polMax: 0.0, polMin: 1.0e300, tickSum: 0.0, tickMax: 0.0, tickMin: 1.0e300, normMax: 0.0, wHolds: 0, wMiss: 0, wClips: 0, wPolMax: 0.0, wPolSum: 0.0, wN: 0, qs: [], missEv: 16, clips: 0, clipEv: 16, ev: [] }
}
fn __rt_window<R>(t: inout RunTel__, r: inout Robot<R>, k: int) {
  t.wsp = __host_span_start("robot.window")
  t.w0 = k
  t.wHolds = 0
  t.wMiss = 0
  t.wClips = t.clips
  t.wPolMax = 0.0
  t.wPolSum = 0.0
  t.wN = 0
  t.qs = []
  t.missEv = 16
  t.clipEv = 16
}
fn __rt_window_end<R>(t: inout RunTel__, r: inout Robot<R>) {
  if t.wsp == 0 { return }
  var a = ["#tin.robot.tick.first\t{t.w0}", "#tin.robot.ticks\t{t.wN}", "#tin.robot.holds\t{t.wHolds}", "#tin.robot.misses\t{t.wMiss}", "#tin.robot.clips\t{t.clips - t.wClips}", "#tin.robot.q.every\t{t.every}", "tin.robot.q\t{t.qs.join(";")}"]
  if t.wN > 0 {
    a.push("tin.robot.policy.avg_ms\t{__robot_dp(t.wPolSum / float(t.wN))}")
    a.push("tin.robot.policy.max_ms\t{__robot_dp(t.wPolMax)}")
  }
  __rt_attrs(a)
  if t.ev.len > 0 {
    __host_span_attr("@events", t.ev.join("\n"))
    t.ev = []
  }
  __host_span_end(t.wsp)
  t.wsp = 0
}
// one tick's numbers (ms of work, ms in the policy, the action's size in rad)
fn __rt_tick<R>(t: inout RunTel__, r: inout Robot<R>, k: int, work: float, pol: float, act: bool, norm: float) {
  t.tick[__rt_bucket(t.lat, work)] += 1
  t.pol[__rt_bucket(t.lat, pol)] += 1
  t.tickSum += work
  t.polSum += pol
  if work > t.tickMax { t.tickMax = work }
  if pol > t.polMax { t.polMax = pol }
  if pol < t.polMin { t.polMin = pol }
  if work < t.tickMin { t.tickMin = work }
  if pol > t.wPolMax { t.wPolMax = pol }
  t.wPolSum += pol
  t.wN += 1
  if act {
    t.norm[__rt_bucket(t.nb, norm)] += 1
    if norm > t.normMax { t.normMax = norm }
  } else {
    t.wHolds += 1
  }
  if (k - t.w0) % t.every == 0 { t.qs.push(r.__q.map(x => __robot_dp(x)).join(",")) }
}
// an event, kept until its window ends (one host call per window, not per event; on WASI/native each call costs a
// parse of the tracer's state): "name\tk=v…\t@t=<unix ms>"; a tab or newline inside a value becomes a space
fn __rt_event(t: inout RunTel__, text: string) { t.ev.push("{text.replace("\n", " ")}\t@t={unixMillis()}") }
// after a write: every joint of the action whose target is not what it asked for was clipped by the gate
fn __rt_clips<R>(t: inout RunTel__, r: Robot<R>, a: Pose, k: int) {
  for m in 0..a.__names.len {
    let x = a.__q[m] / 1rad
    for i in 0..r.joints.len {
      if r.joints[i].name == a.__names[m] && r.__target[i] != x {
        t.clips += 1
        if t.clipEv > 0 {
          t.clipEv -= 1
          __rt_event(&t, "robot.clip\ttick={k}\tjoint={a.__names[m]}\tfrom={__robot_dp(x)}\tto={__robot_dp(r.__target[i])}")
        }
      }
    }
  }
}
// several attributes in one host call: "key\tvalue" lines (values here are numbers or names: no tab or newline)
fn __rt_attrs(kv: string[]) { __host_span_attr("@attrs", kv.join("\n")) }
fn __rt_end<R>(t: inout RunTel__, r: inout Robot<R>, res: RunResult) {
  __rt_window_end(&t, &r)
  var a = ["#tin.robot.ticks\t{res.steps}", "#tin.robot.holds\t{res.holds}", "#tin.robot.misses\t{res.misses}", "tin.robot.late_max_ms\t{__robot_dp(res.late / 1ms)}", "#tin.robot.clips\t{t.clips}", "tin.robot.stopped_by\t{if res.stoppedBy.show().startsWith("fault") { "fault" } else { res.stoppedBy.show() }}",
    "tin.robot.hist.bounds_ms\t{__rt_floats(t.lat)}", "tin.robot.tick.hist\t{__rt_ints(t.tick)}", "tin.robot.policy.hist\t{__rt_ints(t.pol)}", "tin.robot.action.bounds_rad\t{__rt_floats(t.nb)}", "tin.robot.action.hist\t{__rt_ints(t.norm)}",
    "tin.robot.tick.max_ms\t{__robot_dp(t.tickMax)}", "tin.robot.policy.max_ms\t{__robot_dp(t.polMax)}", "tin.robot.action.max_rad\t{__robot_dp(t.normMax)}", "#tin.robot.tape.ticks\t{res.tape.q.len}"]
  if res.steps > 0 {
    a.push("tin.robot.tick.avg_ms\t{__robot_dp(t.tickSum / float(res.steps))}")
    a.push("tin.robot.policy.avg_ms\t{__robot_dp(t.polSum / float(res.steps))}")
    a.push("tin.robot.tick.min_ms\t{__robot_dp(t.tickMin)}")
    a.push("tin.robot.policy.min_ms\t{__robot_dp(t.polMin)}")
  }
  __rt_attrs(a)
  match res.stoppedBy {
    Fault(why) => {
      __host_span_attr("error.type", if why.startsWith("watchdog") { "robot.watchdog" } else { "robot.fault" })
      __host_span_attr("tin.robot.fault", why)
    },
    _ => {},
  }
  __host_span_end(t.sp)
  r.__obs = false
}

fn __robot_run<R>(r: inout Robot<R>, p: Policy, seconds: Duration, hz: Frequency, stop: (Observation) => bool): RunResult {
  let rate = hz / 1Hz
  if !(rate > 0.0) { panic("a run needs a rate above 0Hz, got {hz}") }
  let period = 1.0 / rate
  let n = int(round(seconds / 1s * rate))
  let paced = r.__pace > 0
  if paced && r.__watchdog > 0.0 && r.__watchdog <= period { panic("the watchdog timeout {r.__watchdog * 1s} is not longer than one tick at {hz} ({period * 1s})") }
  var tel = __rt_start(&r, p, rate, n, paced)
  let on = tel.sp != 0
  var st = PolicyState__ { chunk: [], at: 0, asked: 0, rng: __seed_of(p), start: r.target(), ext: __policy_ext_none(), w: r.__w }
  // a learned policy opens here, for this robot in this world (downloads, verifies and loads its graph once)
  let ext = __policy_ext_of(p)
  match ext {
    Some(e) => if !r.__estop {
      // a child span of the run: download, verify and load
      let ps = if on { __host_span_start("robot.policy.open {e.0.replace("?", "")}") } else { 0 }
      st.ext = __policy_ext_open(e.0, e.1, r.model, r.__w)
      if ps != 0 { __host_span_end(ps) }
    },
    None => {},
  }
  // a remote (or agi.diy) policy's actions are a stranger's bytes: the gate refuses them like an agent's instead of clipping
  let strict = match ext {
    Some(e) => e.0.startsWith("remote") || e.0.startsWith("agidiy") || e.0.startsWith("cosmos") || e.0.startsWith("lerobot"),
    None => false,
  }
  var steps = 0
  var holds = 0
  var why = if r.__estop { Estop } else { Steps }
  let t0 = r.__t
  let start = r.__q
  var acts: Option<Pose>[] = []
  var qs: float[][] = []
  var pace = __pacer(period)
  var beat = __wall()
  for k in 0..(if r.__estop { 0 } else { n }) {
    if paced { pace.begin() }
    if on && k - tel.w0 >= tel.win || on && k == 0 {
      __rt_window_end(&tel, &r)
      __rt_window(&tel, &r, k)
    }
    let ta = if on { __wall() } else { 0.0 }
    let o = r.observe()
    // a stop that came over the mesh ends the run as its own stop condition would
    if stop(o) || r.__halt {
      why = StopWhen
      break
    }
    let tp = if on { __wall() } else { 0.0 }
    let act = __policy_act(p, o, k, period, &st)
    let tq = if on { __wall() } else { 0.0 }
    var waited = 0.0
    // the watchdog: too long since the last tick on the wall clock → the late action is never written
    if paced && r.__watchdog > 0.0 && __wall() - beat > r.__watchdog {
      why = Fault("watchdog: {__ms(__wall() - beat)} without a command (timeout {__ms(r.__watchdog)}) at tick {k}")
      if on { __rt_event(&tel, "robot.watchdog\ttick={k}\tgap_ms={__robot_dp((__wall() - beat) * 1000.0)}") }
    } else {
      match act {
        None => holds += 1,
        Some(a) => {
          if paced {
            let tw = if on { __wall() } else { 0.0 }
            pace.beforeWrite()
            if on { waited = __wall() - tw }
          }
          match __robot_gate(&r, a, strict, period, true) {
            Some(e) => {
              why = if r.__estop { Estop } else { Fault(e) }
              if on {
                if r.__estop { __rt_event(&tel, "robot.estop\ttick={k}") } else { __rt_event(&tel, "robot.refusal\ttick={k}\tjoint={if r.__refi >= 0 { r.joints[r.__refi].name } else { "" }}\treason={e.replace("\t", " ")}") }
              }
            },
            None => if on { __rt_clips(&tel, r, a, k) },
          }
        },
      }
    }
    match why {
      Fault(_) => {
        // a fault puts the robot in its safe state: every joint holds where it is
        r.__target = r.__q
        if r.__w > 0 { __robot_advance(&r, 0.0) }
        break
      },
      Estop => break,
      _ => {},
    }
    if r.__real {
      // the pacer already waited: write now
      __robot_world_step(&r, 0.0)
      r.__t = r.__t + i64(round(period * 1.0e9))
      __robot_mesh_step(&r)
    } else {
      __robot_advance(&r, period)
    }
    steps += 1
    if on {
      var nn = 0.0
      if act.isSome() {
        for i in 0..r.__q.len {
          let d = r.__target[i] - r.__q[i]
          nn += d * d
        }
      }
      __rt_tick(&tel, &r, k, (__wall() - ta - waited) * 1000.0, (tq - tp) * 1000.0, act.isSome(), sqrt(nn))
    }
    acts.push(act)
    qs.push(r.__q)
    if paced {
      let missed0 = pace.misses
      if act.isNone() { pace.hold() } else if !pace.afterWrite() && r.__pace == 2 {
        why = Fault("tick {k} ended {__ms(pace.worst)} past its deadline")
        r.__target = r.__q
        if r.__w > 0 { __robot_advance(&r, 0.0) }
        break
      }
      if on && pace.misses > missed0 {
        tel.wMiss += 1
        if tel.missEv > 0 {
          tel.missEv -= 1
          __rt_event(&tel, "robot.miss\ttick={k}\tlate_max_ms={__robot_dp(pace.worst * 1000.0)}")
        }
      }
      beat = __wall()
    }
  }
  __policy_ext_close(st.ext)
  r.__halt = false
  let tape = Tape { robot: r.model, hz: rate, joints: r.jointNames(), start, actions: acts, q: qs }
  let res = RunResult { steps, holds, misses: pace.misses, late: pace.worst * 1s, seconds: float(r.__t - t0) / 1.0e9 * 1s, hz, stoppedBy: why, final: r.observe(), tape }
  if on { __rt_end(&tel, &r, res) }
  res
}

/// Replay a tape on this robot and check it reproduces: None when every joint lands exactly where the tape
/// says, tick by tick; else where it first differs. The robot must start where the tape started.
fn Robot.verify<R>(r: inout Robot<R>, t: Tape): Option<string> {
  if t.hz <= 0.0 { return Some("the tape has no rate") }
  let got = __robot_run(&r, replay(t), float(t.q.len) / t.hz * 1s, t.hz * 1Hz, o => false).tape
  match got.diff(t) {
    None => None,
    Some(d) => Some("the replay differs from the tape at {d}"),
  }
}

/// One joint target an agent asks for, in radians.
type JointTarget__ = { joint: string, rad: float }
/// What an agent driving a robot answers each turn: joint targets to move to in a straight line over
/// \`seconds\` (joints it leaves out hold), or done: true when the goal is reached. note is shown to the operator.
type RobotCommand = { targets: JointTarget__[], seconds: float, done: bool, note: string }
/// What a drive did: commands the agent gave, how many moved the robot and how many the gate refused
/// (each refusal is told to the agent, which may try again), whether the operator approved, and the end.
type DriveResult = { turns: int, moved: int, refused: int, approved: bool, done: bool, notes: string[], final: Observation }

/// Move a robot on behalf of an agent. The operator approves a whole drive once (it is guarded: tin run
/// asks, --yes approves, without an approver it is denied); nothing moves before that.
guarded tool fn robotMotion(plan: string): string => plan

fn __drive_cameras(o: Observation): string {
  if o.images.len == 0 { return "" }
  var names: string[] = []
  for im in o.images { names.push("{im.camera} ({im.w}×{im.h})") }
  "Attached: what the robot's cameras see now: {names.join(", ")}.\n"
}
// the turn's question: the text, then one PNG per camera the robot looks through (arm.look)
fn __drive_parts(prompt: string, o: Observation): MessagePart[] {
  var parts = [text(prompt)]
  for im in o.images { parts.push(image(im.png(), "image/png")) }
  parts
}
fn __drive_prompt<R>(r: Robot<R>, o: Observation, goal: string, last: string): string {
  var lines: string[] = []
  for i in 0..r.joints.len {
    let j = r.joints[i]
    lines.push("- {j.name}: at {r.__q[i]} rad, may go {r.__lo[i]}..{r.__hi[i]} rad, at most {j.vmax} rad/s")
  }
  let joints = lines.join("\n")
  "You drive a {r.kind} robot ({r.model}). Goal: {goal}\nTime: {o.t}. Joints:\n{joints}\nLast command: {last}\n{__drive_cameras(o)}Answer with joint targets in radians and how many seconds the straight-line move takes (keep every joint inside its range and under its speed), or done: true when the goal is reached."
}

/// Let an agent drive the robot toward a goal, for at most \`turns\` commands. Each turn the agent sees
/// the joints (where they are, their safe bounds and speeds) and the result of its last command, and
/// answers a RobotCommand. Every step of every move passes the safety gate as an agent's write: outside
/// the hard range or the safe bounds, faster than a joint may move, an unknown joint or a validator's
/// refusal is refused (never clipped), nothing of that command moves, and the agent is told why.
/// The operator approves the drive once, before the first move.
fn Robot.drive<R>(r: inout Robot<R>, a: Agent, goal: string, turns: int): DriveResult {
  var notes: string[] = []
  let ok = match approve robotMotion("an agent drives {r.kind} ({r.model}) toward: {goal}; at most {turns} commands") {
    Ok(_) => true,
    Err(_) => false,
  }
  if !ok { return DriveResult { turns: 0, moved: 0, refused: 0, approved: false, done: false, notes, final: r.observe() } }
  var moved = 0
  var refused = 0
  var done = false
  var last = "none yet"
  var n = 0
  while n < turns && !r.__estop {
    n += 1
    let o = r.observe()
    let q = __drive_prompt(r, o, goal, last)
    let c: RobotCommand = if o.images.len == 0 { a.ask(q) } else { a.ask(__drive_parts(q, o)) }
    if c.note != "" { notes.push(c.note) }
    // done with targets (small models often send the last move and done together): make the move, then stop
    if c.done && c.targets.len == 0 {
      done = true
      break
    }
    var p = Pose { __names: [], __q: [] }
    for t in c.targets { p = p.with(t.joint, t.rad * 1rad) }
    // the whole target is checked first (ranges, safe bounds, validators), then every ramp step for speed
    var why = __robot_gate(&r, p, true, 0.0, false)
    if why.isNone() {
      let from = r.target()
      let secs = if c.seconds != c.seconds || c.seconds < r.__period { r.__period } else if c.seconds > 60.0 { 60.0 } else { c.seconds }
      let steps = int(secs / r.__period + 0.5)
      var k = 1
      while k <= steps && why.isNone() {
        let f = float(k) / float(steps)
        var q: Angle[] = []
        for i in 0..p.__names.len {
          let x = from.get(p.__names[i]).or(p.__q[i])
          q.push(x + (p.__q[i] - x) * f)
        }
        why = __robot_gate(&r, Pose { __names: p.__names, __q: q }, true, r.__period, true)
        if why.isNone() { __robot_advance(&r, r.__period) }
        k += 1
      }
    }
    match why {
      Some(w) => {
        refused += 1
        // a refused move stops where it is: every joint holds its current position
        r.__target = r.__q
        last = "refused: {w}"
      },
      None => {
        moved += 1
        last = "moved; the joints below show where they are now"
        if c.done { done = true }
      },
    }
    if done { break }
  }
  DriveResult { turns: n, moved, refused, approved: true, done, notes, final: r.observe() }
}

// ── a robot's verbs for an agent ──
// \`arm.ask(Pilot, goal)\` lends them for one question; \`agent Pilot { tools: [Arm.verbs] }\` lists them for good (they act
// on the robot lent to it, else on the one the program opened last). Every move passes the gate as an agent's: refused,
// never clipped, and the agent is told why. A person approves moving the robot once per lend (or once a run).
// resume and calibrate are never offered: only a person resumes a robot.
// two closures over the robot, kept by the host for the robot tools (robot_lend slot 0 and 1; 0 = none, -1 reads without
// changing), held and let go as an agent's system: closure is (src/prelude.ts __raw_sys_copy): its verbs (observe,
// reach, hold, estop: a verb's name, its targets and seconds), and run (a skill or policy by name, the program's own)
fn __robot_verbs<R>(r: Robot<R>, policies: Policy[]): (string, JointTarget__[], float) => string => (verb, ts, s) => if verb == "observe" { __verb_observe(r, policies) } else if verb == "reach" { __verb_reach(r, ts, s) } else if verb == "hold" { __verb_hold(r) } else { __verb_estop(r) }
fn __robot_runner<R>(r: Robot<R>, policies: Policy[]): (string, float) => string => (name, s) => __verb_run(r, policies, name, s)
fn __verbs_dup(f: (string, JointTarget__[], float) => string): (string, JointTarget__[], float) => string => f
fn __raw_verbs_keep(f: (string, JointTarget__[], float) => string): int => __ptr(__verbs_dup(f))
fn __raw_verbs_drop(p: int): int {
  let f: (string, JointTarget__[], float) => string = __val(p)
  __drop_val(f)
  0
}
fn __raw_verbs_now(): Option<(string, JointTarget__[], float) => string> {
  let p = __host_robot_lend(0, 0 - 1)
  if p == 0 { return None }
  let f: (string, JointTarget__[], float) => string = __val(p)
  Some(__verbs_dup(f))
}
// lend f; the previous one is handed back, for __verbs_restore
fn __verbs_set(f: (string, JointTarget__[], float) => string): int {
  let p = __raw_verbs_keep(f)
  __host_robot_lend(0, p)
}
fn __verbs_restore(prev: int) {
  let cur = __host_robot_lend(0, prev)
  if cur != 0 && cur != prev { let _ = __raw_verbs_drop(cur) }
}
fn __runs_dup(f: (string, float) => string): (string, float) => string => f
fn __raw_runs_keep(f: (string, float) => string): int => __ptr(__runs_dup(f))
fn __raw_runs_drop(p: int): int {
  let f: (string, float) => string = __val(p)
  __drop_val(f)
  0
}
fn __raw_runs_now(): Option<(string, float) => string> {
  let p = __host_robot_lend(1, 0 - 1)
  if p == 0 { return None }
  let f: (string, float) => string = __val(p)
  Some(__runs_dup(f))
}
// lend f; the previous one is handed back, for __runs_restore
fn __runs_set(f: (string, float) => string): int {
  let p = __raw_runs_keep(f)
  __host_robot_lend(1, p)
}
fn __runs_restore(prev: int) {
  let cur = __host_robot_lend(1, prev)
  if cur != 0 && cur != prev { let _ = __raw_runs_drop(cur) }
}
// \`tools: [Arm.verbs]\`: the robot the program opens is the one they act on until another is opened or lent
fn __robot_opened<R>(r: Robot<R>): Robot<R> {
  let a = __verbs_set(__robot_verbs(r, []))
  if a != 0 { let _ = __raw_verbs_drop(a) }
  let b = __runs_set(__robot_runner(r, []))
  if b != 0 { let _ = __raw_runs_drop(b) }
  r
}
fn __no_robot(): string => "no robot is lent to you now (the program lends one with arm.ask)"
/// What the robot lent to you sees now: each joint (where it is, its range, its fastest speed), and what it can run.
tool fn robot_observe(): string => match __raw_verbs_now() {
  Some(f) => f("observe", [], 0.0),
  None => __no_robot(),
}
/// Move the robot: joint targets in radians (joints you leave out hold), reached in a straight line over \`seconds\`. A move outside a joint's range or faster than it may go is refused, never clipped, and you are told why.
tool fn robot_reach(targets: JointTarget__[], seconds: float): string => match __raw_verbs_now() {
  Some(f) => f("reach", targets, seconds),
  None => __no_robot(),
}
/// Hold every joint where it is now.
tool fn robot_hold(): string => match __raw_verbs_now() {
  Some(f) => f("hold", [], 0.0),
  None => __no_robot(),
}
/// Run one of the robot's skills, or a policy you were given (p0, p1, ...), by name, for at most \`seconds\`. A person approves each run.
guarded tool fn robot_run(name: string, seconds: float): string => match __raw_runs_now() {
  Some(f) => f(name, seconds),
  None => __no_robot(),
}
/// Emergency-stop the robot: every joint holds, and only a person can resume it.
tool fn robot_estop(): string => match __raw_verbs_now() {
  Some(f) => f("estop", [], 0.0),
  None => __no_robot(),
}
fn __verb_observe<R>(r: Robot<R>, policies: Policy[]): string {
  var lines: string[] = []
  for i in 0..r.joints.len {
    let j = r.joints[i]
    lines.push("- {j.name}: at {r.__q[i]} rad, may go {r.__lo[i]}..{r.__hi[i]} rad, at most {j.vmax} rad/s")
  }
  var runs: string[] = []
  for s in r.__skills { runs.push(s) }
  for i in 0..policies.len { runs.push("p{i} ({policies[i]})") }
  let state = if r.__estop { " It is e-stopped: it does not move until a person resumes it." } else { "" }
  "{r.kind} ({r.model}) at time {r.observe().t}.{state} Joints:\n{lines.join("\n")}\nIt runs by name: {if runs.len == 0 { "nothing" } else { runs.join(", ") }}"
}
// a person approves an agent moving the robot: once per lend (arm.ask), else once a run
fn __verb_ok<R>(r: Robot<R>): Option<string> {
  if r.__estop { return Some("refused: {r.kind} is e-stopped; only a person can resume it") }
  if r.__verbs == 2 { return Some("refused: the person did not approve moving {r.kind}") }
  if r.__verbs == 1 { return None }
  let ok = match approve robotMotion("an agent moves {r.kind} ({r.model}) with its verbs") {
    Ok(_) => true,
    Err(_) => false,
  }
  r.__verbs = if ok { 1 } else { 2 }
  if ok { None } else { Some("refused: the person did not approve moving {r.kind}") }
}
fn __verb_reach<R>(r: Robot<R>, ts: JointTarget__[], seconds: float): string {
  match __verb_ok(r) {
    Some(why) => return why,
    None => {},
  }
  var arm = r
  var p = Pose { __names: [], __q: [] }
  for t in ts { p = p.with(t.joint, t.rad * 1rad) }
  // the whole target first (ranges, safe bounds, validators), then every ramp step for speed
  match __robot_gate(&arm, p, true, 0.0, false) {
    Some(w) => return "refused: {w}",
    None => {},
  }
  let from = arm.target()
  let secs = if seconds != seconds || seconds < arm.__period { arm.__period } else if seconds > 60.0 { 60.0 } else { seconds }
  let steps = int(secs / arm.__period + 0.5)
  for k in 1..(steps + 1) {
    let f = float(k) / float(steps)
    var q: Angle[] = []
    for i in 0..p.__names.len {
      let x = from.get(p.__names[i]).or(p.__q[i])
      q.push(x + (p.__q[i] - x) * f)
    }
    match __robot_gate(&arm, Pose { __names: p.__names, __q: q }, true, arm.__period, true) {
      Some(w) => {
        arm.__target = arm.__q
        return "refused: {w} (it holds where it is)"
      },
      None => __robot_advance(&arm, arm.__period),
    }
  }
  var at: string[] = []
  for i in 0..arm.joints.len { at.push("{arm.joints[i].name} {__robot_num(arm.__q[i])}") }
  "moved; the joints are at (rad): {at.join(", ")}"
}
fn __verb_hold<R>(r: Robot<R>): string {
  r.__target = r.__q
  "holding every joint where it is"
}
// robot_run is guarded: the person approved this run by name
fn __verb_run<R>(r: Robot<R>, policies: Policy[], name: string, seconds: float): string {
  if r.__estop { return "refused: {r.kind} is e-stopped; only a person can resume it" }
  // the model names one of a fixed list; what runs is the program's own policy, never anything the model wrote
  var chosen = 0 - 1
  var skill = true
  for i in 0..r.__skills.len {
    if r.__skills[i] == name { chosen = i }
  }
  if chosen < 0 {
    skill = false
    for k in 0..policies.len {
      if name == "p{k}" { chosen = k }
    }
  }
  if chosen < 0 { return "refused: there is no skill or policy '{name}' (robot_observe lists what it runs)" }
  let pol = if skill { (r.__skillFns[chosen])() } else { policies[chosen] }
  var arm = r
  let s = if seconds != seconds || seconds <= 0.0 { 5.0 } else if seconds > 60.0 { 60.0 } else { seconds }
  let res = arm.run(pol, s * 1s, 50Hz)
  "ran {name}: {res.steps} steps, stopped by {res.stoppedBy}"
}
fn __verb_estop<R>(r: Robot<R>): string {
  var arm = r
  arm.estop()
  "e-stopped: every joint holds, and only a person can resume it"
}
/// Lend the robot to an agent for one question: it gets the robot's verbs as tools (robot_observe, robot_reach,
/// robot_hold, robot_run, robot_estop), and may run \`policies\` by name (p0, p1, ...) besides the robot's skills. A
/// person approves moving it once, before the agent starts; every move passes the gate as an agent's (refused, never
/// clipped). The agent's answer, as text; its conversation goes on as for any question.
fn Robot.ask<R>(r: inout Robot<R>, a: Agent, goal: string, policies: Policy[] = []): string {
  let was = r.__verbs
  if !r.__estop {
    let ok = match approve robotMotion("an agent may move {r.kind} ({r.model}) to answer: {goal}") {
      Ok(_) => true,
      Err(_) => false,
    }
    r.__verbs = if ok { 1 } else { 2 }
  }
  let prev = __verbs_set(__robot_verbs(r, policies))
  let prevRuns = __runs_set(__robot_runner(r, policies))
  let lent = __host_agent_with(a, "\{\"lend\":[\"robot_observe\",\"robot_reach\",\"robot_hold\",\"robot_run\",\"robot_estop\"]}")
  let reply: string = lent.ask(goal)
  __verbs_restore(prev)
  __runs_restore(prevRuns)
  r.__verbs = was
  reply
}

// ── where the tool is: forward and inverse kinematics from the arm's MuJoCo chain (src/robot-chains.ts) ──
/// A frame in space: a position in metres and a unit quaternion [w, x, y, z], in the robot model's world frame.
type Transform = { pos: float[], quat: float[] }
/// One body of an arm's kinematic chain (internal: Robot.fk / Robot.ik).
type KinLink__ = { p: float[], q: float[], j: int, slide: bool, jp: float[], axis: float[] }
type KinChain__ = { tool: string, links: KinLink__[], tp: float[], tq: float[] }
/// A frame at (x, y, z) metres with no rotation.
fn transform(x: float, y: float, z: float): Transform => Transform { pos: [x, y, z], quat: [1.0, 0.0, 0.0, 0.0] }
fn __qmul(a: float[], b: float[]): float[] => [
  a[0] * b[0] - a[1] * b[1] - a[2] * b[2] - a[3] * b[3],
  a[0] * b[1] + a[1] * b[0] + a[2] * b[3] - a[3] * b[2],
  a[0] * b[2] - a[1] * b[3] + a[2] * b[0] + a[3] * b[1],
  a[0] * b[3] + a[1] * b[2] - a[2] * b[1] + a[3] * b[0],
]
// v rotated by the unit quaternion q
fn __qrot(q: float[], v: float[]): float[] {
  let r = __qmul(__qmul(q, [0.0, v[0], v[1], v[2]]), [q[0], 0.0 - q[1], 0.0 - q[2], 0.0 - q[3]])
  [r[1], r[2], r[3]]
}
fn __qnorm(q: float[]): float[] {
  let n = sqrt(q[0] * q[0] + q[1] * q[1] + q[2] * q[2] + q[3] * q[3])
  [q[0] / n, q[1] / n, q[2] / n, q[3] / n]
}
/// a, then b in a's frame
fn Transform.then(a: Transform, b: Transform): Transform {
  let r = __qrot(a.quat, b.pos)
  Transform { pos: [a.pos[0] + r[0], a.pos[1] + r[1], a.pos[2] + r[2]], quat: __qnorm(__qmul(a.quat, b.quat)) }
}
fn Transform.inverse(t: Transform): Transform {
  let qi = [t.quat[0], 0.0 - t.quat[1], 0.0 - t.quat[2], 0.0 - t.quat[3]]
  let p = __qrot(qi, t.pos)
  Transform { pos: [0.0 - p[0], 0.0 - p[1], 0.0 - p[2]], quat: qi }
}
/// How far apart two frames are: (metres between the positions, radians between the rotations).
fn Transform.distance(a: Transform, b: Transform): (float, float) {
  let dx = a.pos[0] - b.pos[0]
  let dy = a.pos[1] - b.pos[1]
  let dz = a.pos[2] - b.pos[2]
  let d = __qmul([a.quat[0], 0.0 - a.quat[1], 0.0 - a.quat[2], 0.0 - a.quat[3]], b.quat)
  let w = min(1.0, abs(d[0]))
  (sqrt(dx * dx + dy * dy + dz * dz), 2.0 * __angle(sqrt(max(0.0, 1.0 - w * w)), w))
}
// the angle in [0, π] whose sine and cosine are s ≥ 0 and c (s² + c² = 1): θ += sin(target − θ) converges cubically
fn __angle(s: float, c: float): float {
  var t = if c >= 0.0 { s } else { 3.141592653589793 - s }
  for _ in 0..6 { t = t + (s * cos(t) - c * sin(t)) }
  t
}
fn Transform.show(t: Transform): string => "Transform \{ pos: [{t.pos[0]}, {t.pos[1]}, {t.pos[2]}], quat: [{t.quat[0]}, {t.quat[1]}, {t.quat[2]}, {t.quat[3]}] }"
fn __axis_angle(axis: float[], a: float): float[] {
  let s = sin(a / 2.0)
  [cos(a / 2.0), axis[0] * s, axis[1] * s, axis[2] * s]
}
// the tool frame for joint positions q (radians/metres, in the description's joint order)
fn __fk(c: KinChain__, q: float[]): Transform {
  var t = Transform { pos: [0.0, 0.0, 0.0], quat: [1.0, 0.0, 0.0, 0.0] }
  for l in c.links {
    t = t.then(Transform { pos: l.p, quat: l.q })
    if l.j >= 0 {
      if l.slide {
        t = t.then(Transform { pos: [l.axis[0] * q[l.j], l.axis[1] * q[l.j], l.axis[2] * q[l.j]], quat: [1.0, 0.0, 0.0, 0.0] })
      } else {
        t = t.then(Transform { pos: l.jp, quat: [1.0, 0.0, 0.0, 0.0] }).then(Transform { pos: [0.0, 0.0, 0.0], quat: __axis_angle(l.axis, q[l.j]) }).then(Transform { pos: [0.0 - l.jp[0], 0.0 - l.jp[1], 0.0 - l.jp[2]], quat: [1.0, 0.0, 0.0, 0.0] })
      }
    }
  }
  t.then(Transform { pos: c.tp, quat: c.tq })
}
fn __chain<R>(r: Robot<R>): Result<KinChain__, string> => match __chain_of(r.model) {
  Some(c) => Ok(c),
  None => Err("{r.model} has no kinematic chain in Tin yet (fk/ik know so101, panda, ur5e)"),
}
// the robot's joint positions with this pose's targets in place (joints the pose leaves out stay where they are)
fn __q_of<R>(r: Robot<R>, p: Pose): Result<float[], string> {
  var q = r.__q
  for k in 0..p.__names.len {
    var found = false
    for i in 0..r.joints.len {
      if r.joints[i].name == p.__names[k] {
        q[i] = p.__q[k] / 1rad
        found = true
      }
    }
    if !found { return Err("{r.kind} has no joint '{p.__names[k]}'") }
  }
  Ok(q)
}
/// Where the tool frame (MuJoCo site or body, e.g. so101 gripperframe, panda hand, ur5e attachment_site) is at this pose.
fn Robot.fk<R>(r: Robot<R>, p: Pose): Result<Transform, string> => Ok(__fk(__chain(r)?, __q_of(r, p)?))
// the rotation vector (axis × angle) that turns b into a, in the world frame
fn __rotvec(a: float[], b: float[]): float[] {
  var d = __qmul(a, [b[0], 0.0 - b[1], 0.0 - b[2], 0.0 - b[3]])
  if d[0] < 0.0 { d = [0.0 - d[0], 0.0 - d[1], 0.0 - d[2], 0.0 - d[3]] }
  let s = sqrt(d[1] * d[1] + d[2] * d[2] + d[3] * d[3])
  if s < 1e-12 { return [2.0 * d[1], 2.0 * d[2], 2.0 * d[3]] }
  let k = 2.0 * __angle(min(1.0, s), d[0]) / s
  [d[1] * k, d[2] * k, d[3] * k]
}
// the error from t to the target: position (3) and, unless rows == 3, rotation (3)
fn __ik_err(target: Transform, t: Transform, rows: int): float[] {
  var e = [target.pos[0] - t.pos[0], target.pos[1] - t.pos[1], target.pos[2] - t.pos[2]]
  if rows == 6 { for x in __rotvec(target.quat, t.quat) { e.push(x) } }
  e
}
// x for A x = b (Gaussian elimination with partial pivoting; A is small and symmetric positive definite here)
fn __solve(a0: float[][], b0: float[]): float[] {
  var a = a0
  var b = b0
  let n = b.len
  for c in 0..n {
    var p = c
    for r in c + 1..n { if abs(a[r][c]) > abs(a[p][c]) { p = r } }
    let ta = a[c]
    a[c] = a[p]
    a[p] = ta
    let tb = b[c]
    b[c] = b[p]
    b[p] = tb
    for r in c + 1..n {
      let f = a[r][c] / a[c][c]
      for k in c..n { a[r][k] = a[r][k] - f * a[c][k] }
      b[r] = b[r] - f * b[c]
    }
  }
  var x: float[] = []
  for _ in 0..n { x.push(0.0) }
  var i = n - 1
  while i >= 0 {
    var s = b[i]
    for k in i + 1..n { s = s - a[i][k] * x[k] }
    x[i] = s / a[i][i]
    i -= 1
  }
  x
}
// damped least squares from q toward target, inside the joint limits; rows 6 = full pose, 3 = position only
fn __ik_from<R>(r: Robot<R>, c: KinChain__, js: int[], seed: float[], target: Transform, rows: int): float[] {
  var q = seed
  let h = 1e-7
  for _ in 0..300 {
    let t = __fk(c, q)
    let e = __ik_err(target, t, rows)
    var en = 0.0
    for x in e { en = en + x * x }
    if sqrt(en) < 1e-9 { break }
    // damping that shrinks with the error: robust far away, Gauss–Newton (quadratic) close in
    let lambda2 = max(1e-12, min(1e-3, en))
    // the Jacobian, one column per chain joint, by central differences
    var jac: float[][] = []
    for i in js {
      var qp = q
      var qm = q
      qp[i] = q[i] + h
      qm[i] = q[i] - h
      let ep = __ik_err(__fk(c, qp), t, rows)
      let em = __ik_err(__fk(c, qm), t, rows)
      // d(fk)/dq = −d(err from fk(q±h) to t)/dq, and err(t, t) = 0
      var col: float[] = []
      for k in 0..rows { col.push((em[k] - ep[k]) / (2.0 * h) * (0.0 - 1.0)) }
      jac.push(col)
    }
    // dq = Jᵀ (J Jᵀ + λ² I)⁻¹ e; a joint held at a limit that the step pushes further out is taken out and the step
    // solved again with the others (an active set), so the rest of the arm keeps converging
    var dq: float[] = []
    var big = 0.0
    for pass in 0..2 {
      var m: float[][] = []
      for a in 0..rows {
        var row: float[] = []
        for b in 0..rows {
          var s = if a == b { lambda2 } else { 0.0 }
          for col in jac { s = s + col[a] * col[b] }
          row.push(s)
        }
        m.push(row)
      }
      let y = __solve(m, e)
      dq = []
      big = 0.0
      var held = false
      for k in 0..js.len {
        var d = 0.0
        for a in 0..rows { d = d + jac[k][a] * y[a] }
        let i = js[k]
        if pass == 0 && ((q[i] <= r.__lo[i] && d < 0.0) || (q[i] >= r.__hi[i] && d > 0.0)) {
          var zero: float[] = []
          for _ in 0..rows { zero.push(0.0) }
          jac[k] = zero
          held = true
        }
        dq.push(d)
        big = max(big, abs(d))
      }
      if !held { break }
    }
    // at most 0.2 rad (or 2 cm) per step, so a far target is approached instead of jumped at and clamped
    let scale = if big > 0.2 { 0.2 / big } else { 1.0 }
    for k in 0..js.len {
      let i = js[k]
      q[i] = min(r.__hi[i], max(r.__lo[i], q[i] + dq[k] * scale))
    }
  }
  q
}
fn __ik_ok(d: (float, float), rows: int): bool => d.0 <= 1e-6 && (rows == 3 || d.1 <= 1e-6)
fn __ik<R>(r: Robot<R>, c: KinChain__, target: Transform, rows: int): Result<Pose, string> {
  var js: int[] = []
  for l in c.links { if l.j >= 0 { js.push(l.j) } }
  // from where the arm is, then from the middle of every range, then from fixed pseudo-random seeds (a seed stuck
  // against a joint limit or in a local minimum is common for 6-7 joint arms)
  var q = __ik_from(r, c, js, r.__q, target, rows)
  var d = __fk(c, q).distance(target)
  var rng: i64 = 20261119
  let lcgA: i64 = 48271
  let lcgM: i64 = 2147483647
  var tries = 0
  while !__ik_ok(d, rows) && tries < 32 {
    var seed = r.__q
    for i in js {
      let u = if tries == 0 { 0.5 } else {
        rng = (rng * lcgA) % lcgM
        float(rng) / 2147483647.0
      }
      seed[i] = r.__lo[i] + (r.__hi[i] - r.__lo[i]) * u
    }
    let q2 = __ik_from(r, c, js, seed, target, rows)
    let d2 = __fk(c, q2).distance(target)
    if d2.0 + d2.1 * 0.1 < d.0 + d.1 * 0.1 {
      q = q2
      d = d2
    }
    tries += 1
  }
  if !__ik_ok(d, rows) {
    return Err("ik: no joint positions within the limits reach that {if rows == 6 { "pose" } else { "point" }} (closest is {d.0 * 1000.0} mm{if rows == 6 { " and {d.1 * 57.29577951308232} deg" } else { "" }} away)")
  }
  var names: string[] = []
  var out: Angle[] = []
  for i in js {
    names.push(r.joints[i].name)
    out.push(q[i] * 1rad)
  }
  Ok(__pose(names, out))
}
/// Joint targets that put the tool frame at target (position and rotation), searched from where the arm is now and
/// kept inside every joint's limits; Err says how close it got. The pose still goes through the robot's gate when moved to.
fn Robot.ik<R>(r: Robot<R>, target: Transform): Result<Pose, string> => __ik(r, __chain(r)?, target, 6)
/// Joint targets that put the tool frame's origin at (x, y, z) metres, any rotation (5-joint arms like so101 need this).
fn Robot.ikPoint<R>(r: Robot<R>, x: float, y: float, z: float): Result<Pose, string> => __ik(r, __chain(r)?, transform(x, y, z), 3)
/// Where the tool frame is now.
fn Robot.endEffector<R>(r: Robot<R>): Result<Transform, string> => Ok(__fk(__chain(r)?, r.__q))
`  + ROBOT_CHAINS_TIN

// Worlds other than the built-in kinematic one live in the host (the robot_* imports, src/robot-host.ts).
// Only a program that declares such a world gets these (compiler.ts), so a kin-only program never imports
// robot_* and still builds for WASI and native.
export const ROBOT_WORLD_PRELUDE = String.raw`
fn __robot_world_open(kind: string, model: string, world: string): int {
  let w = __host_robot_open(model, world)
  if w == 0 { panic("{kind}: cannot open the {world.split("|")[0]} world: {__host_robot_error()}") }
  w
}
fn __robot_world_q(w: int, i: int): float => __host_robot_q(w, i)
fn __robot_world_base(w: int, i: int): float => __host_robot_base(w, i)
fn __robot_world_camera(w: int, name: string, cw: int, ch: int): Bytes => Bytes { __s: __host_robot_camera(w, name, cw, ch) }
fn __robot_world_body(w: int, name: string): string => __host_robot_body(w, name)
fn __robot_world_error(): string => __host_robot_error()
// index -1 of robot_set: the world's own watchdog timeout (worlds without one ignore it)
fn __robot_world_watch(w: int, seconds: float) { __host_robot_set(w, 0 - 1, seconds) }
// joint j's PD gains (a learned policy's trained ones): robot_set index -2-2j is kp, -3-2j kd (src/robot-host.ts set)
fn __robot_world_gains(w: int, j: int, kp: float, kd: float) {
  __host_robot_set(w, 0 - 2 - 2 * j, kp)
  __host_robot_set(w, 0 - 3 - 2 * j, kd)
}
// write the (already gated) targets, advance the world, read the joints back
fn __robot_world_step<R>(r: inout Robot<R>, seconds: float) {
  if r.world == "mesh" {
    __robot_remote_step(&r, seconds)
    return
  }
  for i in 0..r.__target.len { __host_robot_set(r.__w, i, r.__target[i]) }
  __host_robot_step(r.__w, seconds)
  for i in 0..r.__q.len {
    r.__q[i] = __host_robot_q(r.__w, i)
    r.__v[i] = __host_robot_qd(r.__w, i)
  }
  // a robot this program serves: an e-stop over the mesh latched its world, which says so here
  if r.__mount > 0 { __robot_mesh_refused(&r) }
}
// robot_cmd: a body's own verbs ("estop", "resume", "hold") and "status", its refusal of the last step ("" = none)
fn __robot_world_cmd(w: int, c: string): string => __host_robot_cmd(w, c)
// an e-stop the device latched becomes this robot's own (it holds, and only resume() moves it again); any other refusal
// stops the program with the device's words, as the gate's own refusals do in act and reach
fn __robot_mesh_refused<R>(r: inout Robot<R>) {
  let why = __robot_world_cmd(r.__w, "status")
  if why == "" { return }
  if why.startsWith("estop: ") {
    r.__estop = true
    r.__target = r.__q
    return
  }
  panic("{r.kind} on the mesh refused the move: {why.slice(9, why.len)}")
}
`
// A robot whose body is a device on the mesh (`world: mesh`): only a program with one gets these (compiler.ts); every
// other program gets the stubs, and imports none of std/mesh's rpcs for its robots.
export const ROBOT_MESHWORLD_PRELUDE = String.raw`
// ── a robot whose body is a strands-robots device on another machine: \`robot Far = so101 { world: mesh, device:
// "lab-b/arm2" }\`, or Arm(world: mesh("lab-b/arm2")) ──
// Through std/mesh's rpcs (mesh_rpc, mesh_act, mesh_estop, mesh_events), which tin run and native executables both
// answer: one implementation on every host.
// - The device decides. Every target has passed this program's gate; the device's own gate, watchdog and e-stop latch
//   check it again. An e-stop it latched latches this robot; any other refusal stops the program with its words.
// - Joints are matched by name: open refuses a device whose observation lacks a joint the declared model has.
// - Real time: a step of s seconds sends the targets at once and again every 100 ms until s has passed, so a long wait
//   is a heartbeat for the device's watchdog (strands: 500 ms).
// - Stopping is never refused or batched: estop goes out as the tenant e-stop for this device and as its own rpc;
//   resume carries the operator's yes (Robot.resume asks a person first).
fn __robot_remote_at(dev: string): (string, string) {
  let parts = dev.split("/")
  (parts[0], parts[1])
}
fn __robot_remote_open(kind: string, model: string, dev: string, names: string[]): float[] {
  let (t, d) = __robot_remote_at(dev)
  let text = match __mesh_rpc(t, d, "observe", "\{\"images\":false}", 3s) {
    Ok(x) => x,
    Err(why) => panic("{kind}: cannot open the mesh world: no device {dev} answered on the mesh ({why})"),
  }
  let o = parseJson(text).or(Null)
  var have: string[] = []
  for n in o.field("names").items() { have.push(n.asStr().or("")) }
  let pos = o.field("positions").items()
  var missing: string[] = []
  var q: float[] = []
  for n in names {
    var at = 0 - 1
    for k in 0..have.len {
      if have[k] == n { at = k }
    }
    if at < 0 { missing.push(n) }
    q.push(if at >= 0 && at < pos.len { pos[at].asNum().or(0.0) } else { 0.0 })
  }
  if missing.len > 0 { panic("{kind}: cannot open the mesh world: {dev} has joints {if have.len == 0 { "(none)" } else { have.join(", ") }}, not the {model}'s {missing.join(", ")}") }
  q
}
// a device's observation ({names, positions, velocities}) into the robot's joints, by name
fn __robot_remote_take<R>(r: inout Robot<R>, text: string) {
  let o = parseJson(text).or(Null)
  let names = o.field("names").items()
  let pos = o.field("positions").items()
  let vel = o.field("velocities").items()
  for k in 0..names.len {
    let n = names[k].asStr().or("")
    for i in 0..r.joints.len {
      if r.joints[i].name == n {
        if k < pos.len {
          let x = pos[k].asNum().or(r.__q[i])
          if x == x { r.__q[i] = x }
        }
        if k < vel.len {
          let v = vel[k].asNum().or(0.0)
          if v == v { r.__v[i] = v }
        }
      }
    }
  }
}
fn __robot_remote_step<R>(r: inout Robot<R>, seconds: float) {
  let (t, d) = __robot_remote_at(r.__dev)
  let end = __wall() + seconds
  while true {
    var kv: (string, Json)[] = []
    for i in 0..r.joints.len { kv.push((r.joints[i].name, Num(r.__target[i]))) }
    // the host itself, not std/mesh's act: these are the robot's own targets, which only the gate wrote (src/taint.ts)
    match __mesh_reply(__host_mesh_act(t, d, Obj([("action", Obj(kv))]).stringify(), 3s)) {
      Ok(text) => __robot_remote_take(&r, text),
      Err(why) => {
        // an e-stop the device latched is this robot's own (it holds, and only resume() moves it again)
        if why.startsWith("EStopped") {
          r.__estop = true
          r.__target = r.__q
          return
        }
        panic("{r.kind} on the mesh refused the move: {why}")
      },
    }
    let left = end - __wall()
    if left <= 0.0 { return }
    sleep(min(left, 0.1) * 1s)
    if __wall() >= end { return }
  }
}
// estop: the tenant e-stop for this device and its own rpc, neither ever refused; resume: the device's own, with the
// operator's yes; "" when done, else why
fn __robot_remote_cmd<R>(r: Robot<R>, c: string): string {
  let (t, d) = __robot_remote_at(r.__dev)
  if c == "estop" {
    let a = __mesh_estop(t, "device(id:{d})")
    let b = __mesh_rpc(t, d, "estop", "\{\"by\":\"tin\"}", 3s)
    return ""
  }
  match __mesh_rpc(t, d, c, if c == "resume" { "\{\"approved_by\":\"tin\"}" } else { "\{}" }, 3s) {
    Ok(_) => "",
    Err(why) => why,
  }
}
// the device's own state and events (strands-robots' mesh/stream.py), subscribed on the first read
fn __robot_remote_event<R>(r: Robot<R>, limit: Duration): Result<Option<RobotEvent>, string> {
  if r.__evh == 0 {
    let (t, d) = __robot_remote_at(r.__dev)
    r.__evh = __mesh_events(t, d)
  }
  let text = __mesh_next(r.__evh, limit)?
  if text.len == 0 { return Ok(None) }
  Ok(__robot_event_from(r, text))
}
`
export const ROBOT_MESHWORLD_NONE_PRELUDE = String.raw`
fn __robot_remote_open(kind: string, model: string, dev: string, names: string[]): float[] => []
fn __robot_remote_step<R>(r: inout Robot<R>, seconds: float) {}
fn __robot_remote_cmd<R>(r: Robot<R>, c: string): string => ""
fn __robot_remote_event<R>(r: Robot<R>, limit: Duration): Result<Option<RobotEvent>, string> => Ok(None)
`
// A robot served on the mesh (`mesh: "tenant/id"` on its declaration): only a program that serves one gets these
// (compiler.ts); every other program gets the stubs below and never imports mesh_mount or mesh_emit.
export const ROBOT_MOUNT_PRELUDE = String.raw`
// ── a robot served on the mesh: \`robot Arm = so101 { mesh: "lab/arm1" }\` (strands-robots' device side) ──
// The host holds its presence, answers its record, observe, describe and lockout from what this publishes, and latches
// an e-stop at once (src/mesh-device.ts). Moves are this program's to answer, through the robot's own gate: while it
// serves (arm.serve()), a peer's act, hold, skill and resume are taken one at a time; while it moves the robot itself,
// they are refused as busy. A stop or an e-stop is taken at the robot's next step either way.
/// Serving real hardware on the mesh, where peers may move it through its gate: a person approves it once per run.
guarded tool fn robotServe(plan: string): string => plan
fn __robot_mounted<R>(r: Robot<R>, spec: string): Robot<R> {
  if r.__real {
    let ok = match approve robotServe("serve {r.kind} ({r.model}) on the mesh as {spec}: peers may move it, through its gate") {
      Ok(_) => true,
      Err(_) => false,
    }
    if !ok { panic("{r.kind}: serving it on the mesh as {spec} was not approved (tin run --yes approves it)") }
  }
  let at = spec.split("/")
  let h = match __mesh_mount(at[0], at[1], __robot_record(r, at[0], at[1]).stringify(), r.__w, r.__real) {
    Ok(t) => parseInt(t).or(0),
    Err(why) => panic("{r.kind}: cannot serve it on the mesh as {spec}: {why}"),
  }
  r.__mount = h
  // peers watch it move as it moves: its runs (and their moves) are paced on the wall clock
  if r.__pace == 0 { r.__pace = 1 }
  __robot_publish(r)
  r
}
// a peer's move takes the time it asks for on the wall clock (each step waits for its point on the grid)
fn __robot_mesh_pace<R>(r: Robot<R>, t0: float, k: int) {
  if !r.__real { __until(t0 + float(k) * r.__period, 0.002) }
}
// what a peer discovers: the device record strands-robots' Directory reads (id, type, labels, manifest)
fn __robot_record<R>(r: Robot<R>, tenant: string, id: string): Json {
  var joints: Json[] = []
  for j in r.joints { joints.push(Obj([("name", Str(j.name)), ("lo", Num(j.lo / 1rad)), ("hi", Num(j.hi / 1rad)), ("vmax", Num(j.vmax))])) }
  var rpcs: Json[] = []
  for n in ["describe", "observe", "act", "hold", "stop", "estop", "resume", "lockout", "skill", "skill_status"] { rpcs.push(Obj([("name", Str(n))])) }
  let manifest = Obj([("name", Str(r.kind)), ("device_type", Str(r.model)), ("device_id", Str(id)), ("tenant", Str(tenant)), ("labels", Obj([])), ("joints", Arr(joints)), ("action_keys", Arr(r.joints.map(j => Str("{j.name}.pos")))), ("rpcs", Arr(rpcs)), ("skills", Arr(r.__skills.map(s => Str(s)))), ("events", Arr(["state", "fault", "estop", "run.started", "run.stopped"].map(e => Str(e)))), ("served_by", Str("tin"))])
  Obj([("id", Str(id)), ("device_type", Str(r.model)), ("tenant", Str(tenant)), ("labels", Obj([])), ("manifest", manifest)])
}
// its state, as strands-robots publishes one (t, seq, <joint>.pos, <joint>.vel)
fn __robot_publish<R>(r: Robot<R>) {
  var kv = [("t", Num(float(r.__t) / 1.0e9)), ("seq", Num(float(r.__seq)))]
  for i in 0..r.joints.len {
    kv.push(("{r.joints[i].name}.pos", Num(r.__q[i])))
    kv.push(("{r.joints[i].name}.vel", Num(r.__v[i])))
  }
  r.__seq += 1
  match __mesh_emit(r.__mount, "state", Obj(kv).stringify()) {
    _ => {},
  }
}
// an event of the robot's own, on the mesh too (an e-stop the mesh pressed was already published by the host)
fn __robot_tell<R>(r: Robot<R>, e: RobotEvent) {
  if r.__mount == 0 { return }
  let (name, payload) = match e {
    RobotState(_) => return,
    RobotEStop { engaged, by } => ("estop", Obj([("engaged", Bool(engaged)), (if engaged { "by" } else { "approved_by" }, Str(by))])),
    RobotFault { reason } => ("fault", Obj([("reason", Str(reason))])),
    RobotRun { started, what } => (if started { "run.started" } else { "run.stopped" }, Obj([("policy", Str(what))])),
  }
  match __mesh_emit(r.__mount, name, payload.stringify()) {
    _ => {},
  }
}
// after each step of a served robot, at most every 20 ms of wall time: its state out, and what waits taken
fn __robot_mesh_step<R>(r: inout Robot<R>) {
  if r.__mount == 0 { return }
  let t = __wall()
  if t - r.__stateAt < 0.02 { return }
  r.__stateAt = t
  __robot_publish(r)
  while __robot_take(&r, false, 0ms) {}
}
// one request, answered: true when one came. Outside serve() a write is refused as busy.
fn __robot_take<R>(r: inout Robot<R>, serving: bool, limit: Duration): bool {
  let text = match __mesh_take(r.__mount, limit) {
    Ok(t) => t,
    Err(_) => return false,
  }
  if text.len == 0 { return false }
  let q = match parseJson(text) {
    Ok(j) => j,
    Err(_) => return true,
  }
  let turn = q.field("turn").asStr().or("")
  let name = q.field("name").asStr().or("")
  let by = q.field("by").asStr().or("")
  let reply: Result<Json, string> = if name == "estop" {
    // the host latched it already and told the mesh: this robot's own latch takes over
    if !r.__estop { __robot_queue(&r, RobotEStop { engaged: true, by }) }
    r.__estop = true
    r.__target = r.__q
    Ok(Null)
  } else if name == "stop" {
    // ends what runs now (a run, a skill, a peer's act) at its next tick, and holds
    r.__halt = true
    r.__target = r.__q
    Ok(Null)
  } else if name == "skill_status" {
    Ok(Obj([("running", Bool(r.__skill != "")), ("name", if r.__skill == "" { Null } else { Str(r.__skill) }), ("last", Str(r.__skillLast))]))
  } else if serving {
    __robot_answer(&r, name, q.field("args"), by)
  } else if r.__skill != "" {
    Err("RequestRefused: {r.kind} is running its skill {r.__skill}; a stop ends it")
  } else {
    Err("RequestRefused: {r.kind} is moving under its own program now; it takes {name} over the mesh while it serves")
  }
  if turn != "" {
    match reply {
      Ok(j) => match __mesh_answer(r.__mount, turn, j.stringify(), true) { _ => {} },
      Err(why) => match __mesh_answer(r.__mount, turn, why, false) { _ => {} },
    }
  }
  true
}
fn __robot_answer<R>(r: inout Robot<R>, name: string, args: Json, by: string): Result<Json, string> {
  if name == "resume" { return __robot_mesh_resume(&r, args, by) }
  if r.__estop { return Err("EStopped: {r.kind} is e-stopped; {name} waits for a resume") }
  if name == "act" { return __robot_mesh_act(&r, args) }
  if name == "hold" {
    r.__target = r.__q
    return Ok(Null)
  }
  if name == "skill" { return __robot_mesh_skill(&r, args) }
  Err("LookupError: {r.kind} has no rpc '{name}' over the mesh")
}
// a peer's move: refused, never clipped, by the same gate as a model's (hard range, safe bounds, speed, validators)
fn __robot_mesh_act<R>(r: inout Robot<R>, args: Json): Result<Json, string> {
  var names: string[] = []
  var q: Angle[] = []
  match args.field("action") {
    Obj(kv) => for e in kv {
      let n = if e.0.endsWith(".pos") { e.0.slice(0, e.0.len - 4) } else { e.0 }
      match e.1.asNum() {
        Some(x) => {
          names.push(n)
          q.push(x * 1rad)
        },
        None => return Err("TypeError: act action {e.0} must be a number of radians"),
      }
    },
    _ => return Err("TypeError: act needs action=, a map of joint name to target (radians)"),
  }
  let p = Pose { __names: names, __q: q }
  // the target first, as strands-robots asks its operator once for it: a joint it lacks, out of range, a validator
  match __robot_gate(&r, p, true, 0.0, false) {
    Some(why) => return Err("RequestRefused: {why}"),
    None => {},
  }
  let steps = args.field("steps")
  let secs = args.field("seconds")
  let hasSteps = match steps { Null => false, _ => true }
  let hasSecs = match secs { Null => false, _ => true }
  if hasSteps && hasSecs { return Err("ValueError: act takes steps= or seconds=, not both") }
  r.__halt = false
  if hasSecs {
    let s = secs.asNum().or(0.0)
    if !(s > 0.0) || s > 10.0 { return Err("ValueError: act seconds= must be a number in (0, 10], got {secs.stringify()}") }
    // a straight line there over that long, every point through the gate; a refused point is never written
    let from = r.target()
    var n = int(s / r.__period + 0.5)
    if n < 1 { n = 1 }
    let t0 = __wall()
    for k in 1..(n + 1) {
      let f = float(k) / float(n)
      var pq: Angle[] = []
      for i in 0..p.__names.len {
        let a = from.get(p.__names[i]).or(p.__q[i])
        pq.push(a + (p.__q[i] - a) * f)
      }
      match __robot_gate(&r, Pose { __names: p.__names, __q: pq }, true, r.__period, true) {
        Some(why) => return Err("RequestRefused: {why}"),
        None => {},
      }
      __robot_advance(&r, r.__period)
      __robot_mesh_pace(r, t0, k)
      if r.__halt || r.__estop { break }
    }
  } else {
    let n = int(steps.asNum().or(1.0))
    if n < 1 || n > 10000 { return Err("ValueError: act steps= must be an integer in [1, 10000], got {steps.stringify()}") }
    match __robot_gate(&r, p, true, float(n) * r.__period, true) {
      Some(why) => return Err("RequestRefused: {why}"),
      None => {},
    }
    let t0 = __wall()
    for k in 0..n {
      __robot_advance(&r, r.__period)
      __robot_mesh_pace(r, t0, k + 1)
      if r.__halt || r.__estop { break }
    }
  }
  r.__halt = false
  Ok(__robot_obs_json(r))
}
// observe's reply (strands-robots' observation_to_dict)
fn __robot_obs_json<R>(r: Robot<R>): Json => Obj([("t", Num(float(r.__t) / 1.0e9)), ("names", Arr(r.joints.map(j => Str(j.name)))), ("positions", Arr(r.__q.map(x => Num(x)))), ("velocities", Arr(r.__v.map(x => Num(x)))), ("efforts", Arr(r.__q.map(x => Null))), ("pose", Null)])
// a resume asked over the mesh names who approves it, and a person here says yes (as the device's own machine requires)
fn __robot_mesh_resume<R>(r: inout Robot<R>, args: Json, by: string): Result<Json, string> {
  if !r.__estop { return Ok(Null) }
  let who = args.field("approved_by").asStr().or(by)
  if who == "" { return Err("RequestRefused: a resume names who approves it (approved_by=)") }
  let ok = match approve robotResume("resume {r.kind} ({r.model}): {who} asks over the mesh, and it moves again") {
    Ok(_) => true,
    Err(_) => false,
  }
  if !ok { return Err("RequestRefused: resuming {r.kind} was not approved here") }
  r.resume()
  Ok(Null)
}
// a skill by name: started now (the reply says so), run by serve() once answered; at most 60 s, a stop ends it
fn __robot_mesh_skill<R>(r: inout Robot<R>, args: Json): Result<Json, string> {
  let name = args.field("name").asStr().or("")
  var at = 0 - 1
  for i in 0..r.__skills.len {
    if r.__skills[i] == name { at = i }
  }
  if at < 0 { return Err("LookupError: {r.kind} has no skill '{name}' (its skills: {r.__skills.join(", ")})") }
  if r.__skill != "" { return Err("RequestRefused: {r.kind} is already running {r.__skill}") }
  let s = args.field("seconds").asNum().or(10.0)
  if !(s > 0.0) || s > 60.0 { return Err("ValueError: skill seconds= must be in (0, 60], got {s}") }
  r.__skill = name
  r.__skillAt = at
  r.__skillFor = s
  Ok(Obj([("name", Str(name)), ("started", Bool(true))]))
}
fn __robot_serve_once<R>(r: inout Robot<R>) {
  let t0 = r.__t
  __robot_take(&r, true, 50ms)
  if r.__skillAt >= 0 {
    let at = r.__skillAt
    r.__skillAt = 0 - 1
    r.__halt = false
    let res = r.runUntil((r.__skillFns[at])(), r.__skillFor * 1s, 50Hz, o => false)
    r.__skillLast = "{r.__skill}: {res.steps} steps, stopped by {res.stoppedBy}"
    r.__skill = ""
  }
  // its state while it moves, and once a second while it does not
  if r.__t != t0 || __wall() - r.__stateAt >= 1.0 {
    r.__stateAt = __wall()
    __robot_publish(r)
  }
}
/// Hand the robot to the mesh, for as long as the program runs: peers move it (act, hold), run its skills by name and
/// resume it (a person here approves), each through its gate, which refuses what it would clip for this program. Needs
/// \`mesh: "tenant/id"\` in its declaration.
fn Robot.serve<R>(r: inout Robot<R>) {
  while true { __robot_serve_once(&r) }
}
/// serve() for a while.
fn Robot.serveFor<R>(r: inout Robot<R>, d: Duration) {
  let end = __wall() + d / 1s
  while __wall() < end { __robot_serve_once(&r) }
}
`
export const ROBOT_MOUNT_NONE_PRELUDE = String.raw`
fn __robot_mesh_step<R>(r: inout Robot<R>) {}
fn __robot_tell<R>(r: Robot<R>, e: RobotEvent) {}
`
// Learned policies (onnx/hub/remote) live in the host (the policy_* imports, src/robot-policy.ts). Only a program that
// names one of them gets these (compiler.ts); every other program never imports policy_* and still builds for WASI.
export const POLICY_HOST_PRELUDE = String.raw`
// an open learned policy: a handle into the host's table (0 = none)
type PolicyHandle = { h: int }
fn __policy_ext_none(): PolicyHandle => PolicyHandle { h: 0 }
fn __policy_ext_open(kind: string, spec: string, model: string, w: int): PolicyHandle {
  let h = __host_policy_open("{kind}:{spec}", model, w)
  if h == 0 { panic("{kind.replace("?", "")}(\"{spec}\"): {__host_policy_error()}") }
  PolicyHandle { h }
}
fn __policy_ext_act(e: inout PolicyHandle, w: int, o: Observation, period: float): Option<Pose> {
  let h = e.h
  let n = o.joints.len
  for i in 0..n {
    __host_policy_set(h, i, o.joints[i].position / 1rad)
    __host_policy_set(h, n + i, o.joints[i].velocity)
  }
  let m = __host_policy_act(h, w, period, o.t / 1s)
  if m < 0 { panic("{__host_policy_name(h)}: {__host_policy_error()}") }
  if m == 0 { return None }
  var names: string[] = []
  var q: Angle[] = []
  for i in 0..m {
    let x = __host_policy_out(h, i)
    // NaN: a joint this policy does not drive keeps its target
    if x == x {
      names.push(o.joints[i].name)
      q.push(x * 1rad)
    }
  }
  Some(Pose { __names: names, __q: q })
}
fn __policy_ext_close(e: PolicyHandle) { if e.h != 0 { __host_policy_close(e.h) } }
`
export const POLICY_NONE_PRELUDE = String.raw`
type PolicyHandle = { h: int }
fn __policy_ext_none(): PolicyHandle => PolicyHandle { h: 0 }
fn __policy_ext_open(kind: string, spec: string, model: string, w: int): PolicyHandle => PolicyHandle { h: 0 }
fn __policy_ext_act(e: inout PolicyHandle, w: int, o: Observation, period: float): Option<Pose> => None
fn __policy_ext_close(e: PolicyHandle) {}
`
// Learned policies on hosts without JavaScript (tin build --target wasi / --native): the graph runs in Tin through
// std/nn (renamed into the prelude's namespace by nnPrelude). onnx("<file>.onnx") only: presets read the base twist
// and gains a native world does not report yet, and hub()/remote() need the host's downloader and sockets.
export const POLICY_TIN_PRELUDE = String.raw`
// kind: 1 a plain graph (joint positions in, targets out), 2 the holosoma preset (src/robot-policy.ts Holosoma)
type PolicyHandle = { on: bool, name: string, m: NnModel, width: int, kind: int, w: int, idx: int[], kp: float[], kd: float[], gains: bool, last: float[], ph0: float, ph1: float, standing: bool, vx: float, vy: float, wz: float }
fn __policy_ext_none(): PolicyHandle => PolicyHandle { on: false, name: "", m: NnModel { nodes: [], weights: [], inputs: [], inputDims: [], outputs: [], opset: 0, slots: 0, outSlots: [], metaKeys: [], metaValues: [] }, width: 0, kind: 0, w: 0, idx: [], kp: [], kd: [], gains: false, last: [], ph0: 0.0, ph1: 0.0, standing: false, vx: 0.0, vy: 0.0, wz: 0.0 }
fn __policy_hex(b: Bytes): string {
  let d = "0123456789abcdef"
  var out = ""
  for i in 0..b.len {
    let x = b.at(i)
    out = out + d.slice(x / 16, x / 16 + 1) + d.slice(x % 16, x % 16 + 1)
  }
  out
}
fn __policy_ext_open(kind: string, spec: string, model: string, w: int): PolicyHandle {
  let k = kind.replace("?", "")
  let name = "{k}(\"{spec}\")"
  // a path built at run time: tin run checks that no other user could have written the file; this build cannot
  if kind.endsWith("?") { panic("{name}: a model path built at run time needs tin run (it checks that no other user could have written the file); write the path as a literal") }
  if k == "onnx" && !spec.endsWith(".onnx") {
    let parts = spec.split("?")
    if parts[0] == "holosoma" { return __policy_holosoma(name, if parts.len > 1 { parts[1] } else { "" }, w) }
  }
  if k != "onnx" || !spec.endsWith(".onnx") { panic("{name}: a build for WASI or native runs onnx(\"<file>.onnx\") and onnx(\"holosoma\") policies; microduck, hub(), remote(), agidiy() and cosmos() need tin run") }
  let b = match readBytes(spec) {
    Ok(b) => b,
    Err(e) => panic("{name}: {e}"),
  }
  let m = match __nn_load(b) {
    Ok(m) => m,
    Err(e) => panic("{name}: {spec}: {e}"),
  }
  if m.inputs.len != 1 || m.outputs.len < 1 { panic("{name}: a plain ONNX policy has one input (the joint positions) and an output; this graph has {m.inputs.len} inputs") }
  let d = m.inputDims[0]
  let width = if d.len > 0 { d[d.len - 1] } else { 0 - 1 }
  var e = __policy_ext_none()
  e.on = true
  e.name = name
  e.m = m
  e.width = width
  e.kind = 1
  e
}
fn __policy_ext_act(e: inout PolicyHandle, w: int, o: Observation, period: float): Option<Pose> {
  if e.kind == 2 { return __policy_holosoma_act(&e, o, period) }
  let n = o.joints.len
  // (the graph's declared width; checked before the first tick's write)
  if e.width > 0 && e.width != n { panic("{e.name} takes {e.width} inputs; this plain ONNX form feeds the {n} joint positions (rad)") }
  var x: float[] = []
  var names: string[] = []
  for j in o.joints {
    // the graph sees and answers float32 values, as onnxruntime under tin run does
    x.push(__nn_f32Round(j.position / 1rad))
    names.push(j.name)
  }
  let y = match e.m.run([NnTensor { dims: [1, n], data: x }]) {
    Ok(ys) => ys[0],
    Err(err) => panic("{e.name}: {err}"),
  }
  if y.data.len != n { panic("{e.name} answered {y.data.len} values for {n} joints") }
  Some(Pose { __names: names, __q: y.data.map(v => __nn_f32Round(v) * 1rad) })
}
fn __policy_ext_close(e: PolicyHandle) {}
`

// The holosoma preset without JS (src/robot-policy.ts Holosoma), included only when the program names it: its Hub
// download links an HTTP client, which a program without the preset should not need.
export const POLICY_HOLOSOMA_PRELUDE = String.raw`
// a preset's weights: the cache tin run fills (TIN_CACHE/policies or ~/.tin/cache/policies), else the Hub at the pinned
// commit; either way the SHA-256 must match the pin
fn __policy_hub_file(name: string, repo: string, rev: string, file: string, sha: string): Bytes {
  let root = if env("TIN_CACHE") != "" { "{env("TIN_CACHE")}/policies" } else { "{env("HOME")}/.tin/cache/policies" }
  let path = "{root}/hub/{repo}/{rev}/{file}.{sha}"
  match readBytes(path) {
    Ok(b) => if __policy_hex(sha256(b)) == sha { return b },
    Err(_) => {},
  }
  let url = "https://huggingface.co/{repo}/resolve/{rev}/{file}"
  let b = match fetch(url) {
    Ok(t) => Bytes { __s: t },
    Err(e) => panic("{name}: {file} is not in {root} and the Hub download failed ({e}); run the program once under tin run to fetch it"),
  }
  let got = __policy_hex(sha256(b))
  if got != sha { panic("{name}: {repo}@{rev.slice(0, 12)}/{file} hashes to {got}, expected {sha}: refusing to run unknown weights") }
  let _ = writeBytes(path, b)
  b
}
fn __policy_floats(name: string, m: NnModel, key: string): float[] {
  var out: float[] = []
  match parseJson(m.meta(key).or("")) {
    Ok(j) => for x in j.items() {
      match x {
        Num(v) => out.push(v),
        _ => panic("{name} lacks the dof_names/kp/kd metadata the holosoma preset reads"),
      }
    },
    Err(_) => panic("{name} lacks the dof_names/kp/kd metadata the holosoma preset reads"),
  }
  out
}
fn __policy_holosoma(name: string, args: string, w: int): PolicyHandle {
  var alg = "fastsac"
  var vx = 0.0
  var vy = 0.0
  var wz = 0.0
  for kv in args.split("&") {
    let p = kv.split("=")
    if p.len == 2 {
      if p[0] == "algorithm" { alg = p[1] }
      else if p[0] == "vx" { vx = parseFloat(p[1]).or(0.0) }
      else if p[0] == "vy" { vy = parseFloat(p[1]).or(0.0) }
      else if p[0] == "wz" { wz = parseFloat(p[1]).or(0.0) }
    }
  }
  let file = if alg == "ppo" { "ppo_g1_29dof.onnx" } else { "fastsac_g1_29dof.onnx" }
  let sha = if alg == "ppo" { "c9d310f479c2da1e86f468de24f64e102a2a275c14eed0fa341473612d942294" } else { "8346fd90778439395922a8c7256f24125ae84b8dea949128bac9e23c02bc7717" }
  if w == 0 { panic("{name} needs the base twist (orientation + angular velocity), which only a floating body in a physics world reports: declare the robot with \{ world: mujoco \}") }
  let m = match __nn_load(__policy_hub_file(name, "nepyope/holosoma_locomotion", "a5eaedd54270ef2d457bd395af0e15574f281e57", file, sha)) {
    Ok(m) => m,
    Err(e) => panic("{name}: {file}: {e}"),
  }
  let kp = __policy_floats(name, m, "kp")
  let kd = __policy_floats(name, m, "kd")
  if kp.len != 29 || kd.len != 29 { panic("{name}: expected 29 joints and gains") }
  let d = m.inputDims[0]
  if d.len > 0 && d[d.len - 1] > 0 && d[d.len - 1] != 100 { panic("{name} takes {d[d.len - 1]} inputs, the preset layout is 100") }
  var e = __policy_ext_none()
  e.on = true
  e.name = name
  e.m = m
  e.kind = 2
  e.w = w
  e.kp = kp
  e.kd = kd
  for _ in 0..29 { e.last.push(0.0) }
  e.ph0 = 0.0
  e.ph1 = 3.141592653589793
  e.vx = vx
  e.vy = vy
  e.wz = wz
  e
}
fn __gait_wrap(x: float, m: float): float {
  var r = x
  while r >= m { r = r - m }
  r
}
// holosoma's stance and scales (src/robot-policy.ts HOLOSOMA)
fn __holosoma_default(): float[] => [-0.312, 0.0, 0.0, 0.669, -0.363, 0.0, -0.312, 0.0, 0.0, 0.669, -0.363, 0.0, 0.0, 0.0, 0.0, 0.2, 0.2, 0.0, 0.6, 0.0, 0.0, 0.0, 0.2, -0.2, 0.0, 0.6, 0.0, 0.0, 0.0]
fn __policy_holosoma_act(e: inout PolicyHandle, o: Observation, period: float): Option<Pose> {
  let pi = 3.141592653589793
  if e.idx.len == 0 {
    // the joints the checkpoint names, in the robot's order; its trained PD gains, installed once before step one
    let names = e.m.meta("dof_names").or("")
    let dof = match parseJson(names) {
      Ok(j) => j.items(),
      Err(_) => panic("{e.name} lacks the dof_names/kp/kd metadata the holosoma preset reads"),
    }
    if dof.len != 29 { panic("{e.name}: expected 29 joints and gains") }
    for x in dof {
      let n = match x {
        Str(s) => s,
        _ => panic("{e.name} lacks the dof_names/kp/kd metadata the holosoma preset reads"),
      }
      var at = 0 - 1
      for i in 0..o.joints.len {
        if o.joints[i].name == n { at = i }
      }
      if at < 0 { panic("{e.name} drives joint '{n}', which this robot does not have") }
      e.idx.push(at)
    }
    for k in 0..29 {
      __robot_world_gains(e.w, e.idx[k], e.kp[k], e.kd[k])
    }
  }
  // the gait clock: numpy fmod of a positive value below 2·2π, i.e. one exact subtraction (Sterbenz)
  let dt = 2.0 * pi / ((1.0 / period) * 1.0)
  e.ph0 = __gait_wrap(e.ph0 + dt + pi, 2.0 * pi) - pi
  e.ph1 = __gait_wrap(e.ph1 + dt + pi, 2.0 * pi) - pi
  let still = sqrt(e.vx * e.vx + e.vy * e.vy) < 0.01 && abs(e.wz) < 0.01
  if still {
    e.ph0 = pi
    e.ph1 = pi
    e.standing = true
  } else if e.standing {
    e.ph0 = 0.0
    e.ph1 = pi
    e.standing = false
  }
  // base: orientation (w, x, y, z) and angular velocity (body frame)
  let qw = __robot_world_base(e.w, 3)
  let qx = __robot_world_base(e.w, 4)
  let qy = __robot_world_base(e.w, 5)
  let qz = __robot_world_base(e.w, 6)
  let a0 = __robot_world_base(e.w, 7)
  let a1 = __robot_world_base(e.w, 8)
  let a2 = __robot_world_base(e.w, 9)
  if a0 != a0 { panic("{e.name} needs the base twist (orientation + angular velocity), which only a floating body in a physics world reports: declare the robot with \{ world: mujoco \}") }
  let qn = sqrt(qw * qw + qx * qx + qy * qy + qz * qz)
  let w = qw / qn
  let x = qx / qn
  let y = qy / qn
  let z = qz / qn
  // projected gravity: world -Z in the body frame (src/robot-policy.ts quatRotateInverse)
  let tx = 2.0 * (y * (0.0 - 1.0))
  let ty = 2.0 * (0.0 - x * (0.0 - 1.0))
  let tz = 0.0
  let g0 = 0.0 - w * tx + (y * tz - z * ty)
  let g1 = 0.0 - w * ty + (z * tx - x * tz)
  let g2 = (0.0 - 1.0) - w * tz + (x * ty - y * tx)
  let def = __holosoma_default()
  // terms in alphabetical order: actions, base_ang_vel, command_ang_vel, command_lin_vel, cos_phase, dof_pos, dof_vel,
  // projected_gravity, sin_phase
  var v: float[] = []
  for a in e.last { v.push(a) }
  v.push(a0 * 0.25)
  v.push(a1 * 0.25)
  v.push(a2 * 0.25)
  v.push(e.wz)
  v.push(e.vx)
  v.push(e.vy)
  v.push(cos(e.ph0))
  v.push(cos(e.ph1))
  for k in 0..29 { v.push(o.joints[e.idx[k]].position / 1rad - def[k]) }
  for k in 0..29 { v.push(o.joints[e.idx[k]].velocity * 0.05) }
  v.push(g0)
  v.push(g1)
  v.push(g2)
  v.push(sin(e.ph0))
  v.push(sin(e.ph1))
  let y32 = match e.m.run([NnTensor { dims: [1, 100], data: v.map(t => __nn_f32Round(t)) }]) {
    Ok(ys) => ys[0],
    Err(err) => panic("{e.name}: {err}"),
  }
  var names: string[] = []
  var q: Angle[] = []
  for k in 0..29 {
    let raw = __nn_f32Round(y32.data[k])
    let c = if raw > 100.0 { 100.0 } else if raw < 0.0 - 100.0 { 0.0 - 100.0 } else { raw }
    e.last[k] = c
    names.push(o.joints[e.idx[k]].name)
    q.push((def[k] + 0.25 * c) * 1rad)
  }
  Some(Pose { __names: names, __q: q })
}
`
export const POLICY_HOLOSOMA_STUB = String.raw`
fn __policy_holosoma(name: string, args: string, w: int): PolicyHandle => panic("{name}: unreachable (the program does not name holosoma)")
fn __policy_holosoma_act(e: inout PolicyHandle, o: Observation, period: float): Option<Pose> => None
`

/** The no-JS policy prelude: plain graphs, the holosoma preset when the program names it, std/nn. */
export function policyTinPrelude(holosoma: boolean, nnSource: string): string {
  return POLICY_TIN_PRELUDE + (holosoma ? POLICY_HOLOSOMA_PRELUDE : POLICY_HOLOSOMA_STUB) + nnPrelude(nnSource)
}

/** std/nn's source with its top-level names moved out of the user's way, so it can sit in a prelude: types become
 * Nn<Name> (a type name starts with an uppercase letter), functions __nn_<name>. */
export function nnPrelude(src: string): string {
  const types = new Set<string>(), fns = new Set<string>()
  for (const m of src.matchAll(/^type ([A-Za-z_]\w*)/gm)) types.add(m[1])
  for (const m of src.matchAll(/^fn ([A-Za-z_]\w*)(\.)?/gm)) if (!m[2]) fns.add(m[1])
  return src.replace(/(?<![.\w])([A-Za-z_]\w*)\b/g, (w, n) => (types.has(n) ? `Nn${n}` : fns.has(n) ? `__nn_${n}` : w))
}

export const ROBOT_KIN_ONLY_PRELUDE = String.raw`
fn __robot_world_open(kind: string, model: string, world: string): int => 0
fn __robot_world_q(w: int, i: int): float => 0.0
fn __robot_world_base(w: int, i: int): float => 0.0 / 0.0
fn __robot_world_camera(w: int, name: string, cw: int, ch: int): Bytes => Bytes { __s: "" }
fn __robot_world_body(w: int, name: string): string => ""
fn __robot_world_error(): string => "no camera in the built-in kinematic world"
fn __robot_world_watch(w: int, seconds: float) {}
fn __robot_world_gains(w: int, j: int, kp: float, kd: float) {}
fn __robot_world_step<R>(r: inout Robot<R>, seconds: float) {}
fn __robot_world_cmd(w: int, c: string): string => ""
`
