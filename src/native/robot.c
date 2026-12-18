// Robot worlds for `tin build --native` (Tin Host ABI v1, additive: tinhost.robot_*): the MuJoCo world in C,
// the same rules as src/robot-mujoco.ts so a native executable moves a robot exactly like `tin run`:
//   targets by joint name onto the robot's own actuators — a position servo gets ctrl = target, a velocity
//   actuator ctrl = 5·(target − q), a torque motor a PD loop (kp, kd) each physics step, both clamped to
//   ctrlrange; start at 0 or the nearest end of each joint's range, or at a keyframe; a step is
//   round(seconds / timestep) mj_step calls on an integer count, time = count · timestep.
// MuJoCo is linked statically only when the module uses robot_* (src/native.ts defines TIN_MUJOCO then);
// otherwise every robot_* says "this executable was built without MuJoCo".
// A robot's files are the ones `tin build` verified by hash and wrote to $TIN_ROBOTS or ~/.tin/robots/<id>/,
// with tin-robot.txt: "scene <file>", "keyframe <name>", "gains <kp> <kd>", then "joint <name>" per joint.

#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "tinhost.h"

#ifdef TIN_MUJOCO
#include <mujoco/mujoco.h>

#define MAXJ 64
#define MAXW 8
typedef struct {
  mjModel* m;
  mjData* d;
  int n;
  int act[MAXJ], qadr[MAXJ], dadr[MAXJ];
  char kind[MAXJ];  // 's' servo, 'v' velocity, 'm' motor
  double lo[MAXJ], hi[MAXJ], target[MAXJ];
  double kp, kd, jkp[MAXJ], jkd[MAXJ], pkp;
  long long steps;
  int free_adr, free_dof;
  int latched;  // an e-stop over the mesh for a robot the program serves: the body holds where it is
} world;
static world* worlds[MAXW + 1];

static int fail(const char* fmt, const char* a) {
  char m[700];
  int n = snprintf(m, sizeof m, fmt, a);
  th_set_result(m, n > 0 ? (size_t)n : 0);
  return 0;
}

static void apply(world* w) {
  for (int i = 0; i < w->n; i++) {
    double u;
    double e = w->target[i] - w->d->qpos[w->qadr[i]];
    if (w->kind[i] == 's') u = w->target[i];
    else {
      double p = isnan(w->jkp[i]) ? w->kp : w->jkp[i], v = isnan(w->jkd[i]) ? w->kd : w->jkd[i];
      u = w->kind[i] == 'v' ? 5 * e : p * e - v * w->d->qvel[w->dadr[i]];
      if (u < w->lo[i]) u = w->lo[i];
      if (u > w->hi[i]) u = w->hi[i];
    }
    w->d->ctrl[w->act[i]] = u;
  }
}

int th_robot_open(const char* k, size_t kn, const char* wn, size_t wl) {
  char kind[128], dir[1024], path[1200], line[512], scene[256] = "scene.xml", key[128] = "", jn[MAXJ][128];
  double kp = 0, kd = 0;
  int nj = 0;
  if (kn >= sizeof kind) return fail("robot id too long%s", "");
  memcpy(kind, k, kn); kind[kn] = 0;
  if (wl != 6 || memcmp(wn, "mujoco", 6) != 0) return fail("unknown robot world (this executable has: mujoco)%s", "");
  const char* root = getenv("TIN_ROBOTS");
  if (root) snprintf(dir, sizeof dir, "%s/%s", root, kind);
  else snprintf(dir, sizeof dir, "%s/.tin/robots/%s", getenv("HOME") ? getenv("HOME") : ".", kind);
  snprintf(path, sizeof path, "%s/tin-robot.txt", dir);
  FILE* f = fopen(path, "r");
  if (!f) return fail("%s is missing: rebuild with `tin build --native` (it writes the robot's verified files there), or set TIN_ROBOTS", path);
  while (fgets(line, sizeof line, f)) {
    line[strcspn(line, "\r\n")] = 0;
    if (!strncmp(line, "scene ", 6)) snprintf(scene, sizeof scene, "%s", line + 6);
    else if (!strncmp(line, "keyframe ", 9)) snprintf(key, sizeof key, "%s", line + 9);
    else if (!strncmp(line, "gains ", 6)) sscanf(line + 6, "%lf %lf", &kp, &kd);
    else if (!strncmp(line, "joint ", 6) && nj < MAXJ) snprintf(jn[nj++], 128, "%s", line + 6);
  }
  fclose(f);
  snprintf(path, sizeof path, "%s/%s", dir, scene);
  char err[1000] = "";
  mjModel* m = mj_loadXML(path, NULL, err, sizeof err);
  if (!m) return fail("MuJoCo could not load the robot: %s", err);
  world* w = calloc(1, sizeof *w);
  w->m = m; w->d = mj_makeData(m); w->n = nj; w->kp = kp; w->kd = kd; w->free_adr = -1; w->free_dof = -1; w->pkp = NAN;
  for (int i = 0; i < MAXJ; i++) w->jkp[i] = w->jkd[i] = NAN;
  for (int i = 0; i < nj; i++) {
    int jid = mj_name2id(m, mjOBJ_JOINT, jn[i]);
    if (jid < 0) { mj_deleteData(w->d); mj_deleteModel(m); free(w); return fail("the MuJoCo model has no joint '%s'", jn[i]); }
    int a = -1;
    for (int u = 0; u < m->nu; u++)
      if ((m->actuator_trntype[u] == mjTRN_JOINT || m->actuator_trntype[u] == mjTRN_JOINTINPARENT) && m->actuator_trnid[2 * u] == jid) a = u;
    if (a < 0) { mj_deleteData(w->d); mj_deleteModel(m); free(w); return fail("joint '%s' has no actuator", jn[i]); }
    int affine = m->actuator_biastype[a] == mjBIAS_AFFINE;
    double bkp = -m->actuator_biasprm[mjNBIAS * a + 1];
    w->act[i] = a; w->qadr[i] = m->jnt_qposadr[jid]; w->dadr[i] = m->jnt_dofadr[jid];
    w->kind[i] = affine && bkp != 0 ? 's' : affine ? 'v' : 'm';
    int limited = m->actuator_ctrllimited[a];
    w->lo[i] = limited ? m->actuator_ctrlrange[2 * a] : -INFINITY;
    w->hi[i] = limited ? m->actuator_ctrlrange[2 * a + 1] : INFINITY;
  }
  for (int j = 0; j < m->njnt; j++) if (m->jnt_type[j] == mjJNT_FREE) { w->free_adr = m->jnt_qposadr[j]; w->free_dof = m->jnt_dofadr[j]; break; }
  if (key[0]) {
    int kid = mj_name2id(m, mjOBJ_KEY, key);
    if (kid >= 0) mj_resetDataKeyframe(m, w->d, kid);
  } else {
    for (int i = 0; i < nj; i++) {
      int jid = mj_name2id(m, mjOBJ_JOINT, jn[i]);
      double lo = m->jnt_range[2 * jid], hi = m->jnt_range[2 * jid + 1], q = 0;
      if (m->jnt_limited[jid]) q = 0 < lo ? lo : 0 > hi ? hi : 0;
      w->d->qpos[w->qadr[i]] = q;
    }
  }
  for (int i = 0; i < nj; i++) w->target[i] = w->d->qpos[w->qadr[i]];
  apply(w);
  mj_forward(m, w->d);
  for (int h = 1; h <= MAXW; h++) if (!worlds[h]) { worlds[h] = w; return h; }
  return fail("too many robot worlds open%s", "");
}

static world* get(int h) { return h >= 1 && h <= MAXW ? worlds[h] : NULL; }
// i >= 0: joint i's target; -2-2j / -3-2j: joint j's PD gains kp / kd, installed as a pair (src/robot-host.ts set, the
// MuJoCo world's setGains: a position actuator gets them as its own gain/bias parameters)
void th_robot_set(int h, int i, double x) {
  world* w = get(h);
  if (!w) return;
  if (i >= 0 && i < w->n) { w->target[i] = x; return; }
  if (i > -2) return;
  int j = (-2 - i) / 2;
  if (j >= w->n) return;
  if ((-2 - i) % 2 == 0) { w->pkp = x; return; }
  w->jkp[j] = w->pkp; w->jkd[j] = x;
  if (w->kind[j] == 's') {
    int a = w->act[j];
    w->m->actuator_gainprm[mjNGAIN * a] = w->pkp;
    w->m->actuator_biasprm[mjNBIAS * a] = 0;
    w->m->actuator_biasprm[mjNBIAS * a + 1] = -w->pkp;
    w->m->actuator_biasprm[mjNBIAS * a + 2] = -x;
  }
}
void th_robot_step(int h, double s) {
  world* w = get(h);
  if (!w) return;
  if (w->latched) for (int i = 0; i < w->n; i++) w->target[i] = w->d->qpos[w->qadr[i]];
  long long n = llround(s / w->m->opt.timestep);
  for (long long k = 0; k < n; k++) { apply(w); mj_step(w->m, w->d); }
  w->steps += n;
}
double th_robot_q(int h, int i) { world* w = get(h); return w && i >= 0 && i < w->n ? w->d->qpos[w->qadr[i]] : NAN; }
double th_robot_qd(int h, int i) { world* w = get(h); return w && i >= 0 && i < w->n ? w->d->qvel[w->dadr[i]] : NAN; }
double th_robot_time(int h) { world* w = get(h); return w ? (double)w->steps * w->m->opt.timestep : NAN; }
// 0..6 the free joint's qpos (position, quaternion w x y z), 7..9 its angular velocity (qvel[3..6], body frame)
double th_robot_base(int h, int i) {
  world* w = get(h);
  if (!w || w->free_adr < 0 || i < 0) return NAN;
  if (i < 7) return w->d->qpos[w->free_adr + i];
  return i < 10 ? w->d->qvel[w->free_dof + 3 + (i - 7)] : NAN;
}
void th_robot_close(int h) {
  world* w = get(h);
  if (!w) return;
  mj_deleteData(w->d); mj_deleteModel(w->m); free(w); worlds[h] = NULL;
}
// a server worker between two requests: what the request left open goes, as when its process exited
void th_robot_reset(void) { for (int h = 1; h <= MAXW; h++) th_robot_close(h); }
// an e-stop over the mesh for a robot this program serves (mesh_strands.c): from its next step the body holds and
// robot_cmd("status") says so, before the program has heard of it; the program's resume releases it (src/robot-host.ts)
void th_robot_latch(int h) { world* w = get(h); if (w) w->latched = 1; }
void th_robot_unlatch(int h) { world* w = get(h); if (w) w->latched = 0; }
static int latched(int h) { world* w = get(h); return w && w->latched; }
#else
int th_robot_open(const char* k, size_t kn, const char* w, size_t wl) {
  (void)k; (void)kn; (void)w; (void)wl;
  const char* m = "this executable was built without MuJoCo";
  th_set_result(m, strlen(m));
  return 0;
}
void th_robot_set(int h, int i, double x) { (void)h; (void)i; (void)x; }
void th_robot_step(int h, double s) { (void)h; (void)s; }
double th_robot_q(int h, int i) { (void)h; (void)i; return NAN; }
double th_robot_qd(int h, int i) { (void)h; (void)i; return NAN; }
double th_robot_time(int h) { (void)h; return NAN; }
double th_robot_base(int h, int i) { (void)h; (void)i; return NAN; }
void th_robot_close(int h) { (void)h; }
void th_robot_reset(void) {}
void th_robot_latch(int h) { (void)h; }
void th_robot_unlatch(int h) { (void)h; }
static int latched(int h) { (void)h; return 0; }
#endif

// robot_cmd: a body's own verbs and state. Every world here is local, so the prelude's own latch does the work and the
// answer is "" (src/robot-host.ts cmd; a device on the mesh is reached by the prelude through std/mesh, not a world here).
void th_robot_cmd(int h, const char* c, size_t n) {
  static const char held[] = "estop: the mesh";
  if (n == 6 && !memcmp(c, "status", 6) && latched(h)) th_set_result(held, sizeof held - 1);
  else th_set_result("", 0);
}
