// The strands-robots fabric of std/mesh natively, a part of mesh.c (which includes it): e-stop, devices and rpc on
// strands/{tenant}/… in a session of its own (group 7447), the v1 envelope, signed when this machine has an identity.
// The reference is src/mesh-zenoh.ts (devices, rpcRaw, rpc, estop). With an identity, a reply counts only when it is
// signed by a certificate of the mesh CA that serves the device.

#define DEVICES_MAX 256

/** The queries behind one devices / observe / describe / act call. */
struct Query {
  char tenant[ID_MAX + 1], device[ID_MAX + 1], name[ID_MAX + 1];  // name "manifest" for a manifest get
  uint32_t serial;  // of the get in flight: replies of an earlier one are ignored
  double seq, timeout_ms;
  int running;
  MjBuf failed;  // the first error reply that is not a timeout
  // devices
  int listed, found, next;
  char id[DEVICES_MAX][ID_MAX + 1];
  MjBuf kind[DEVICES_MAX];
};

/** What a get's callbacks know: which operation, and which of its gets. */
typedef struct {
  int ticket;
  uint32_t serial;
  int listing;
} Get;

static uint32_t gets_sent;
static double rpc_seq;

static void free_query(struct Query* q) {
  if (!q) return;
  mj_drop(&q->failed);
  for (int i = 0; i < q->found; i++) mj_drop(&q->kind[i]);
  free(q);
}

/** The operation a callback belongs to, if it still waits for that get. Lock held. */
static Op* waiting(const Get* g) {
  Op* o = g->ticket > 0 ? ops[g->ticket % OPS_MAX] : NULL;
  return o && o->ticket == g->ticket && !o->done && o->q && o->q->serial == g->serial && o->q->running ? o : NULL;
}

/** A parsed value as JavaScript's String() has it; `or` when it is missing or null. */
static void js_string(MjBuf* out, const MjDoc* d, int v, const char* or) {
  const MjNode* x = v < 0 ? NULL : &d->nodes[v];
  if (!x || x->kind == MJ_NULL) mj_text(out, or);
  else if (x->kind == MJ_STRING) mj_put(out, x->str, x->str_len);
  else if (x->kind == MJ_NUMBER) mj_number(out, mg_number(x->str, x->str_len));
  else if (x->kind == MJ_TRUE) mj_text(out, "true");
  else if (x->kind == MJ_FALSE) mj_text(out, "false");
  else mj_text(out, "[object Object]");
}

static int is_number(const MjDoc* d, int v, double want) {
  return v >= 0 && d->nodes[v].kind == MJ_NUMBER && mg_number(d->nodes[v].str, d->nodes[v].str_len) == want;
}

/** An accepted reply: the answer of an rpc, or a device's kind from its manifest. Lock held. */
static void accept_reply(Op* o, const MjDoc* d) {
  struct Query* q = o->q;
  q->running = 0;
  if (o->kind == OP_DEVICES) {
    MjBuf k = {0};
    int result = mj_get(d, 0, "result");
    js_string(&k, d, mj_get(d, result, "device_type"), "");
    mj_quote(&q->kind[q->next], k.p ? k.p : "", k.n);
    mj_drop(&k);
    q->next++;
    return;
  }
  MjBuf out = {0}, why = {0};
  mj_put(&out, "", 0);
  if (is_text(d, mj_get(d, 0, "kind"), "error")) {
    int e = mj_get(d, 0, "error");
    js_string(&why, d, mj_get(d, e, "type"), "Error");
    mj_text(&why, ": ");
    js_string(&why, d, mj_get(d, e, "message"), "");
    finish(o, 1, why.p ? why.p : "", why.n);
  } else {
    int result = mj_get(d, 0, "result");
    if (result < 0) mj_text(&out, "null");
    else if (mn_decode(&out, d, result, &why)) { finish(o, 1, why.p ? why.p : "", why.n); mj_drop(&why); mj_drop(&out); return; }
    if (out.bad) fail_with(o, "mesh: out of memory");
    else finish(o, 0, out.p, out.n);
  }
  mj_drop(&why);
  mj_drop(&out);
}

/** One reply of a get, on a zenoh thread. */
static void on_reply(z_loaned_reply_t* reply, void* context) {
  const Get* g = context;
  MjBuf text = {0};
  int ok = z_reply_is_ok(reply);
  const z_loaned_sample_t* sample = ok ? z_reply_ok(reply) : NULL;
  char key[3 * ID_MAX + 40] = {0};
  if (ok) {
    z_view_string_t ks;
    z_keyexpr_as_view_string(z_sample_keyexpr(sample), &ks);
    size_t n = z_string_len(z_loan(ks));
    if (n < sizeof key) memcpy(key, z_string_data(z_loan(ks)), n);
  }
  if (!payload_text(ok ? z_sample_payload(sample) : z_reply_err_payload(z_reply_err(reply)), &text)) { mj_drop(&text); return; }
  const char* p = text.p ? text.p : "";
  pthread_mutex_lock(&lock);
  Op* o = waiting(g);
  if (o && g->listing) {
    // strands/{tenant}/@presence/{device}: the fourth segment names a device
    const char* at = ok ? key : "";
    for (int i = 0; i < 3 && at; i++) at = strchr(at, '/') ? strchr(at, '/') + 1 : NULL;
    size_t n = at ? strcspn(at, "/") : 0;
    struct Query* q = o->q;
    if (at && mesh_id(at, n) && q->found < DEVICES_MAX) {
      int seen = 0;
      for (int i = 0; i < q->found; i++)
        if (strlen(q->id[i]) == n && !memcmp(q->id[i], at, n)) seen = 1;
      if (!seen) memcpy(q->id[q->found], at, n), q->id[q->found++][n] = 0;
    }
  } else if (o && !ok) {
    if (!o->q->failed.n && !(text.n >= 7 && !memcmp(p, "Timeout", 7))) mj_put(&o->q->failed, p, text.n);
  } else if (o) {
    MjDoc d;
    struct Query* q = o->q;
    if (mj_parse_json(&d, p, text.n)) {
      char why[3 * ID_MAX];
      snprintf(why, sizeof why, "mesh: %s.%s: a reply that is not JSON", q->device, q->name);
      if (o->kind != OP_DEVICES) q->running = 0, fail_with(o, why);
    } else {
      int manifest = !strcmp(q->name, "manifest");
      int good = is_number(&d, mj_get(&d, 0, "v"), 1) && is_text(&d, mj_get(&d, 0, "device_id"), q->device) && (manifest || is_number(&d, mj_get(&d, 0, "seq"), q->seq));
      // with an identity, an answer counts only signed by a certificate that serves this device (strands' rule)
      if (good && identity) {
        MiSigner signer;
        MjBuf why = {0};
        good = mi_verify(identity, &d, &signer, &why) == 0;
        if (good) good = mi_serves(&signer, q->device), mi_signer_free(&signer);
        mj_drop(&why);
      }
      if (good) accept_reply(o, &d);
      mj_free(&d);
    }
  }
  pthread_mutex_unlock(&lock);
  mj_drop(&text);
  wake();
}

/** A get has had all its replies (or its time). */
static void on_get_done(void* context) {
  Get* g = context;
  pthread_mutex_lock(&lock);
  Op* o = waiting(g);
  if (o) {
    struct Query* q = o->q;
    q->running = 0;
    if (g->listing) q->listed = 1;
    else if (o->kind == OP_DEVICES) q->next++;  // no manifest: a device of no kind
    else if (q->failed.n) finish(o, 1, q->failed.p, q->failed.n);
    else {
      MjBuf why = {0};
      mj_text(&why, "mesh: ");
      mj_text(&why, q->device);
      mj_text(&why, ".");
      mj_text(&why, q->name);
      mj_text(&why, ": no reply within ");
      mj_number(&why, q->timeout_ms);
      mj_text(&why, " ms");
      finish(o, 1, why.p ? why.p : "", why.n);
      mj_drop(&why);
    }
  }
  pthread_mutex_unlock(&lock);
  free(g);
  wake();
}

// One peer on both fabrics (src/mesh-zenoh.ts strandsPeer): without an identity a program's strands peer id is its
// id on the agents' fabric, as it is when used; with one, <cert>.<16 hex>.
static const char* strands_peer(void) { return identity ? strands_peer_id : my_id; }

// strands-robots' liveliness for this peer, once per tenant it talks to (src/mesh-zenoh.ts asPeer): a device's watchdog
// sees the program leave as it sees a strands Mesh close. Tokens live as long as the program.
#define PEER_TENANTS 16
static char peer_tenants[PEER_TENANTS][130];
static z_owned_liveliness_token_t peer_tokens[PEER_TENANTS];
static int npeer_tenants;
static pthread_mutex_t peer_lock = PTHREAD_MUTEX_INITIALIZER;
static void as_peer(const char* tenant) {
  pthread_mutex_lock(&peer_lock);
  int known = 0;
  for (int i = 0; i < npeer_tenants; i++) known |= !strcmp(peer_tenants[i], tenant);
  if (!known && npeer_tenants < PEER_TENANTS && strlen(tenant) < sizeof peer_tenants[0]) {
    char key[400];
    snprintf(key, sizeof key, "strands/%s/@peer/%s", tenant, strands_peer());
    z_view_keyexpr_t ke;
    if (z_view_keyexpr_from_str(&ke, key) >= 0 && z_liveliness_declare_token(z_loan(strands), &peer_tokens[npeer_tenants], z_loan(ke), NULL) >= 0)
      snprintf(peer_tenants[npeer_tenants++], sizeof peer_tenants[0], "%s", tenant);
  }
  pthread_mutex_unlock(&peer_lock);
}

/** Send the get the operation waits for next: the device list, or {tenant, device, name}. Lock held; it is let go while sending. */
static void send_get(Op* o, int listing, const char* args) {
  struct Query* q = o->q;
  Get* g = malloc(sizeof *g);
  if (!g) { fail_with(o, "mesh: out of memory"); return; }
  g->ticket = o->ticket;
  g->serial = q->serial = ++gets_sent;
  g->listing = listing;
  q->running = 1;
  q->failed.n = 0;
  int manifest = !strcmp(q->name, "manifest");
  double ms = o->kind == OP_DEVICES && !listing && q->timeout_ms > 1500 ? 1500 : q->timeout_ms;
  // zenoh keeps the time; this is only so that the operation cannot wait forever
  o->deadline = after(now_ns(), (ms > 0 ? ms : 1) + 2000);
  o->woke = 0;
  MjBuf key = {0}, env = {0}, sealed = {0};
  mj_text(&key, "strands/");
  mj_text(&key, q->tenant);
  if (listing) mj_text(&key, "/@presence/*");
  else {
    mj_text(&key, "/");
    mj_text(&key, q->device);
    mj_text(&key, manifest ? "/manifest" : "/rpc/");
    if (!manifest) mj_text(&key, q->name);
  }
  if (!listing) q->seq = ++rpc_seq;
  if (!listing && !manifest) {
    char num[96];
    mj_text(&env, "{\"v\":1,\"tenant\":");
    mj_quote(&env, q->tenant, strlen(q->tenant));
    mj_text(&env, ",\"device_id\":");
    mj_quote(&env, q->device, strlen(q->device));
    snprintf(num, sizeof num, ",\"seq\":%.0f,\"t\":%.3f,\"kind\":\"rpc\",\"name\":", q->seq, wall_s());
    mj_text(&env, num);
    mj_quote(&env, q->name, strlen(q->name));
    mj_text(&env, ",\"peer\":");
    mj_quote(&env, strands_peer(), strlen(strands_peer()));
    mj_text(&env, ",\"args\":");
    mj_text(&env, args);
    mj_text(&env, "}");
  }
  pthread_mutex_unlock(&lock);
  as_peer(q->tenant);
  int r = -1;
  if (!key.bad && !env.bad && (!env.n || !identity || mi_seal(identity, env.p, env.n, &sealed) == 0)) {
    const MjBuf* body = sealed.n ? &sealed : &env;
    z_view_keyexpr_t ke;
    r = z_view_keyexpr_from_str(&ke, key.p);
    z_owned_bytes_t payload;
    if (r >= 0 && body->n) r = z_bytes_copy_from_buf(&payload, (const uint8_t*)body->p, body->n);
    if (r >= 0) {
      z_owned_closure_reply_t cb;
      z_closure_reply(&cb, on_reply, on_get_done, g);
      if (listing) {
        z_liveliness_get_options_t how;
        z_liveliness_get_options_default(&how);
        how.timeout_ms = ms >= 1 ? (uint64_t)ms : 1;
        r = z_liveliness_get(z_loan(strands), z_loan(ke), z_move(cb), &how);
      } else {
        z_get_options_t how;
        z_get_options_default(&how);
        how.timeout_ms = ms >= 1 ? (uint64_t)ms : 1;
        how.consolidation = z_query_consolidation_none();
        if (body->n) how.payload = z_move(payload);
        r = z_get(z_loan(strands), z_loan(ke), "", z_move(cb), &how);
      }
      g = NULL;  // the closure's now: on_get_done frees it, also after a failed get
    }
  }
  free(g);
  mj_drop(&key);
  mj_drop(&env);
  mj_drop(&sealed);
  pthread_mutex_lock(&lock);
  if (r < 0 && !o->done) {
    char why[80];
    snprintf(why, sizeof why, "mesh: the query did not go out (zenoh error %d)", r);
    fail_with(o, why);
  }
}

static int by_device(const void* x, const void* y) { return strcmp(*(char* const*)x, *(char* const*)y); }

/** devices(): list who is there, then ask each for its manifest, one at a time. Lock held. */
static void devices_step(Op* o, int64_t now) {
  struct Query* q = o->q;
  if (q->running) {
    if (now < o->deadline) return;
    q->running = 0;
    if (!q->listed) q->listed = 1; else q->next++;
  }
  if (!q->listed) return;
  if (q->next < q->found) {
    strcpy(q->device, q->id[q->next]);
    strcpy(q->name, "manifest");
    send_get(o, 0, "{}");
    return;
  }
  char* sorted[DEVICES_MAX];
  for (int i = 0; i < q->found; i++) sorted[i] = q->id[i];
  qsort(sorted, (size_t)q->found, sizeof *sorted, by_device);
  MjBuf m = {0};
  mj_text(&m, "[");
  for (int i = 0; i < q->found; i++) {
    int k = (int)((sorted[i] - q->id[0]) / (ID_MAX + 1));
    mj_text(&m, i ? ",{\"id\":" : "{\"id\":");
    mj_quote(&m, sorted[i], strlen(sorted[i]));
    mj_text(&m, ",\"kind\":");
    if (q->kind[k].n) mj_put(&m, q->kind[k].p, q->kind[k].n); else mj_text(&m, "\"\"");
    mj_text(&m, "}");
  }
  mj_text(&m, "]");
  if (m.bad) fail_with(o, "mesh: out of memory");
  else finish(o, 0, m.p, m.n);
  mj_drop(&m);
}

/** "mesh: <what> <value> must be letters, …" when it is not one key segment. */
static int not_segment(Op* o, const char* what, const char* p, size_t n) {
  if (mesh_id(p, n)) return 0;
  MjBuf m = {0};
  mj_text(&m, "mesh: ");
  mj_text(&m, what);
  mj_text(&m, " ");
  mj_quote(&m, p, n);
  mj_text(&m, " must be letters, digits or _ . : -");
  finish(o, 1, m.p ? m.p : "", m.n);
  mj_drop(&m);
  return 1;
}

typedef struct {
  const char* p;
  size_t n;
} Str;

/** Join the strands fabric for a call that has been checked. Lock held; 0, or the operation is failed. */
static int join_strands(Op* o) {
  pthread_mutex_unlock(&lock);
  int opened = ensure_strands();
  pthread_mutex_lock(&lock);
  if (opened) fail_with(o, strands_error);
  return opened;
}

/** devices(tenant) (name NULL), or one rpc to a device: observe and describe read, act (OP_ACT) moves. Lock held. */
static void query_start(Op* o, Str tenant, Str device, Str name, Str args) {
  if (not_segment(o, "tenant", tenant.p, tenant.n)) return;
  if (o->kind != OP_DEVICES) {
    if (not_segment(o, "device", device.p, device.n) || not_segment(o, "rpc", name.p, name.n)) return;
    // a move goes only through mesh.act (capability robot.move, a taint sink): observe / describe may not be one. A stop
    // (estop, stop, hold) never moves, and resume is the prelude's, after a person's yes (src/runtime.ts mesh_rpc)
    int reads = (name.n == 7 && !memcmp(name.p, "observe", 7)) || (name.n == 8 && !memcmp(name.p, "describe", 8)) || (name.n == 5 && !memcmp(name.p, "estop", 5)) || (name.n == 4 && !memcmp(name.p, "stop", 4)) || (name.n == 4 && !memcmp(name.p, "hold", 4)) || (name.n == 6 && !memcmp(name.p, "resume", 6));
    if (o->kind == OP_RPC && !reads) {
      MjBuf m = {0};
      mj_text(&m, "mesh: ");
      mj_put(&m, name.p, name.n);
      mj_text(&m, " is not a read; moves go through mesh.act");
      finish(o, 1, m.p ? m.p : "", m.n);
      mj_drop(&m);
      return;
    }
  }
  MjBuf json = {0};
  if (o->kind != OP_DEVICES) {
    MjBuf clean = {0};
    mj_utf8(&clean, (const unsigned char*)args.p, args.n);
    MjDoc d;
    if (mj_parse_json(&d, clean.p ? clean.p : "", clean.n)) { fail_with(o, "mesh: the arguments are not JSON"); mj_drop(&clean); return; }
    if (d.nodes[0].kind == MJ_NULL) mj_text(&json, "{}");
    else mj_stringify(&json, &d, 0);
    mj_free(&d);
    mj_drop(&clean);
    if (json.bad) { fail_with(o, "mesh: out of memory"); return; }
  }
  o->q = calloc(1, sizeof *o->q);
  if (!o->q) { fail_with(o, "mesh: out of memory"); mj_drop(&json); return; }
  memcpy(o->q->tenant, tenant.p, tenant.n);
  if (o->kind != OP_DEVICES) {
    memcpy(o->q->device, device.p, device.n);
    memcpy(o->q->name, name.p, name.n);
  }
  o->q->timeout_ms = o->ms;
  if (!join_strands(o)) send_get(o, o->kind == OP_DEVICES, json.p ? json.p : "{}");
  mj_drop(&json);
}

/** The tenant a stop without one goes to (TIN_MESH_TENANT, STRANDS_TENANT, else the login name as one segment). */
static void default_tenant(MjBuf* out) {
  const char* t = getenv("TIN_MESH_TENANT");
  if (!t) t = getenv("STRANDS_TENANT");
  if (t) { mj_text(out, t); return; }
  const char* user = getenv("USER");
  if (!user || !*user) user = "tin";
  for (const unsigned char* p = (const unsigned char*)user; *p;) {
    if (*p < 0x80) {
      char c = mesh_id((const char*)p, 1) ? (char)*p : '-';
      mj_put(out, &c, 1);
      p++;
    } else {
      mj_text(out, *p >= 0xf0 ? "--" : "-");
      for (p++; (*p & 0xc0) == 0x80; p++) {}
    }
  }
}

/** estop(tenant, selector): never refused for trust, never rate limited. Lock held. */
static void estop(Op* o, Str tenant, Str selector) {
  // a tenant that is not one key segment would publish where no device listens, silently
  if (tenant.n && not_segment(o, "tenant", tenant.p, tenant.n)) return;
  if (join_strands(o)) return;
  pthread_mutex_unlock(&lock);
  MjBuf t = {0}, m = {0}, key = {0}, by = {0}, sel = {0};
  if (tenant.n) mj_put(&t, tenant.p, tenant.n); else default_tenant(&t);
  unsigned char rnd[16] = {0};
  int r = th_random_fill(rnd, sizeof rnd);
  const char* user = getenv("USER");
  MjBuf who = {0};
  mj_text(&who, user ? user : "tin");
  mj_text(&who, "@");
  mj_text(&who, host_name);
  mj_utf8(&by, (const unsigned char*)(who.p ? who.p : ""), who.n);
  mj_utf8(&sel, (const unsigned char*)selector.p, selector.n);
  char device[ID_MAX + 1];
  snprintf(device, sizeof device, "%s", my_id);
  mj_text(&m, "{\"v\":1,\"tenant\":");
  mj_quote(&m, t.p ? t.p : "", t.n);
  mj_text(&m, ",\"device_id\":");
  mj_quote(&m, device, strlen(device));
  char num[96];
  snprintf(num, sizeof num, ",\"seq\":0,\"t\":%.3f,\"kind\":\"event\",\"name\":\"estop\",\"args\":{\"by\":", wall_s());
  mj_text(&m, num);
  mj_quote(&m, by.p ? by.p : "", by.n);
  mj_text(&m, ",\"epoch\":\"");
  for (int i = 0; i < 16; i++) {
    snprintf(num, sizeof num, "%02x", rnd[i]);
    mj_text(&m, num);
  }
  mj_text(&m, "\",\"selector\":");
  mj_quote(&m, sel.p ? sel.p : "", sel.n);
  mj_text(&m, "}}");
  mj_text(&key, "strands/");
  mj_put(&key, t.p ? t.p : "", t.n);
  mj_text(&key, "/@estop");
  if (r == 0 && !m.bad && !key.bad && !t.bad) {
    z_view_keyexpr_t ke;
    z_owned_bytes_t payload;
    r = z_view_keyexpr_from_str(&ke, key.p);
    if (r >= 0) r = z_bytes_copy_from_buf(&payload, (const uint8_t*)m.p, m.n);
    if (r >= 0) {
      // a stop goes out at the top priority, unbatched, and blocks rather than drops under congestion
      z_put_options_t how;
      z_put_options_default(&how);
      how.priority = Z_PRIORITY_REAL_TIME;
      how.is_express = true;
      how.congestion_control = Z_CONGESTION_CONTROL_BLOCK;
      r = z_put(z_loan(strands), z_loan(ke), z_move(payload), &how);
    }
  } else r = -1;
  mj_drop(&t);
  mj_drop(&m);
  mj_drop(&key);
  mj_drop(&who);
  mj_drop(&by);
  mj_drop(&sel);
  pthread_mutex_lock(&lock);
  // a stop that might not have gone out is the one result never to report as Ok
  if (r < 0) {
    char why[80];
    snprintf(why, sizeof why, "mesh: the stop did not go out (zenoh error %d)", r);
    fail_with(o, why);
  } else finish(o, 0, "null", 4);
}

// ── a device's state and events (std/mesh events, a robot's events() in world: mesh) ─────────────────────────────────
// strands-robots' mesh/stream.py publishes them on strands/<tenant>/<device>/state and .../event/<name>. Each is
// checked as src/mesh-zenoh.ts events checks it (version, tenant, device, kind; with an identity, signed by a
// certificate that serves the device), then queued for mesh_next as {"name": ..., "payload": ...}, arrays decoded.

typedef struct {
  char tenant[ID_MAX + 1], device[ID_MAX + 1];
} EventSub;
static EventSub* event_subs[SUBS_MAX];  // by the index of its queue in subs[]

static void on_device_event(z_loaned_sample_t* s, void* context) {
  intptr_t c = (intptr_t)context;
  MjBuf text = {0};
  if (!payload_text(z_sample_payload(s), &text)) { mj_drop(&text); return; }
  MjDoc d;
  if (mj_parse_json(&d, text.p ? text.p : "", text.n)) { mj_drop(&text); return; }
  MjBuf out = {0}, why = {0};
  pthread_mutex_lock(&lock);
  int i = sub_of(c);
  Sub* q = i >= 0 ? subs[i] : NULL;
  EventSub* e = i >= 0 ? event_subs[i] : NULL;
  int kind = mj_get(&d, 0, "kind"), name = mj_get(&d, 0, "name");
  int state = is_text(&d, kind, "state");
  int good = q && e && is_number(&d, mj_get(&d, 0, "v"), 1) && is_text(&d, mj_get(&d, 0, "device_id"), e->device) && is_text(&d, mj_get(&d, 0, "tenant"), e->tenant) && (state || is_text(&d, kind, "event")) && name >= 0 && d.nodes[name].kind == MJ_STRING;
  if (good && identity) {
    MiSigner signer;
    MjBuf w = {0};
    good = mi_verify(identity, &d, &signer, &w) == 0;
    if (good) good = mi_serves(&signer, e->device), mi_signer_free(&signer);
    mj_drop(&w);
  }
  if (good) {
    mj_text(&out, "{\"name\":");
    if (state) mj_text(&out, "\"state\"");
    else mj_quote(&out, d.nodes[name].str, d.nodes[name].str_len);
    mj_text(&out, ",\"payload\":");
    int r = mj_get(&d, 0, "result");
    if (r < 0) mj_text(&out, "null");
    else if (mn_decode(&out, &d, r, &why)) good = 0;
    mj_text(&out, "}");
  }
  if (good && !out.bad) {
    // oldest first out when the program does not keep up
    while (q->count && (q->count == QUEUE_MAX || q->bytes + out.n > QUEUE_BYTES)) {
      if (!q->warned) q->warned = 1, fprintf(stderr, "mesh: a subscription is full; dropping its oldest samples\n");
      q->bytes -= q->q[q->head].n;
      free(q->q[q->head].p);
      q->head = (q->head + 1) % QUEUE_MAX;
      q->count--;
    }
    Sample* x = &q->q[(q->head + q->count) % QUEUE_MAX];
    x->p = out.p;
    x->n = out.n;
    q->count++;
    q->bytes += out.n;
    out.p = NULL;
  }
  pthread_mutex_unlock(&lock);
  mj_drop(&out);
  mj_drop(&why);
  mj_free(&d);
  mj_drop(&text);
  wake();
}

int th_mesh_events(const char* t, size_t tn, const char* dev, size_t dn) {
  MjBuf why = {0};
  int handle = 0;
  if (!mesh_id(t, tn)) mj_text(&why, "mesh: tenant must be letters, digits or _ . : -");
  else if (!mesh_id(dev, dn)) mj_text(&why, "mesh: device must be letters, digits or _ . : -");
  else if (ensure_strands()) mj_text(&why, strands_error);
  else {
    pthread_mutex_lock(&lock);
    int i = sub_slot();
    Sub* q = i < SUBS_MAX ? calloc(1, sizeof(Sub)) : NULL;
    EventSub* e = q ? calloc(1, sizeof(EventSub)) : NULL;
    if (q && e) {
      memcpy(e->tenant, t, tn), memcpy(e->device, dev, dn);
      subs[i] = q, sub_freed[i] = 0, nsubs = i == nsubs ? nsubs + 1 : nsubs;
      event_subs[i] = e;
    }
    pthread_mutex_unlock(&lock);
    if (!q || !e) {
      free(q), free(e);
      mj_text(&why, q ? "mesh: out of memory" : "mesh: too many subscriptions (256)");
    } else {
      char key[2 * ID_MAX + 32];
      snprintf(key, sizeof key, "strands/%s/%s/**", e->tenant, e->device);
      z_view_keyexpr_t ke;
      int r = z_view_keyexpr_from_str_autocanonize(&ke, key);
      if (r >= 0) {
        z_owned_closure_sample_t cb;
        z_closure_sample(&cb, on_device_event, NULL, (void*)sub_context(i));
        r = z_declare_subscriber(z_loan(strands), &q->sub, z_loan(ke), z_move(cb), NULL);
      }
      if (r < 0) {
        char num[80];
        snprintf(num, sizeof num, "mesh: could not subscribe (zenoh error %d)", r);
        mj_text(&why, num);
      } else handle = i + 1;
    }
  }
  if (!handle) {
    pthread_mutex_lock(&lock);
    mj_drop(&sub_error);
    sub_error = why;
    pthread_mutex_unlock(&lock);
  } else mj_drop(&why);
  return handle;
}

// ── a robot of the program served as a strands-robots device (`mesh: "tenant/id"`): src/mesh-device.ts in C ──
// The host answers what needs no program, at once: the record (manifest), describe, observe (from the last state the
// program published), lockout and estop, which latches the robot's world here (th_robot_latch) before the program hears
// of it. Every other rpc waits for the program (mesh_take / mesh_answer on the mount's handle), each query kept until
// it is answered. A real body on a mesh that cannot prove who asks is served observe-only. Errors go out as strands'
// {type, message}. Operations 12 (mount: tenant, device, record; handle = the robot's world; ms = real) and 13 (emit:
// name, JSON; handle = the mount).

#define MOUNTS 4
#define MOUNT_BASE 10000
#define PENDS 32
#define DEVICE_RPCS 10
static const char* DEVICE_RPC[DEVICE_RPCS] = {"describe", "observe", "act", "hold", "stop", "estop", "resume", "lockout", "skill", "skill_status"};
// the arguments each takes (src/mesh-device.ts DEVICE_ARGS), space-separated
static const char* DEVICE_ARG[DEVICE_RPCS] = {"", "images", "action steps seconds by", "by", "by", "by epoch", "approved_by assertion", "", "name seconds instruction by", ""};

typedef struct {
  int used, queued, has_query;
  uint64_t order;
  char turn[17], name[24], peer[ID_MAX + 1];
  double seq;
  MjBuf json;  // {turn, name, args, by, peer} for mesh_take
  z_owned_query_t query;
  int64_t due;
} Pend;

typedef struct {
  int used, world, real, observe_only, engaged;
  char tenant[ID_MAX + 1], device[ID_MAX + 1], type[ID_MAX + 1];
  MjBuf record, manifest, state, lock_by, joints;  // joints: names, each ended by a NUL
  int njoints;
  double lock_at;
  z_owned_queryable_t qs[DEVICE_RPCS + 1];
  int nqs;
  z_owned_liveliness_token_t presence, holder;
  int tokens;
  z_owned_subscriber_t estop_sub;
  int has_estop_sub;
  Pend pend[PENDS];
  uint64_t orders, turns, pub_seq;
} Mount;
static Mount mounts[MOUNTS];

/** The robot's world holds (on) or may move again: here, or in the process of the server's request that serves it. */
static void mesh_latch(Mount* m, int on) {
#ifdef TIN_SERVE
  if (ipc_keeper) { ipc_latch((int)(m - mounts), m->world, on); return; }
#endif
  if (on) th_robot_latch(m->world);
  else th_robot_unlatch(m->world);
}

static Mount* mount_of(int handle) {
  int i = handle - MOUNT_BASE;
  return i >= 0 && i < MOUNTS && mounts[i].used ? &mounts[i] : NULL;
}

/** One envelope of this device (kind result | error | state | event | manifest), sealed when this machine has an
 *  identity. `body` is the members after kind and name: ,"result":… or ,"error":{…}. */
static void device_envelope(MjBuf* out, Mount* m, const char* kind, const char* name, double seq, const char* peer, const char* body) {
  MjBuf env = {0};
  char num[96];
  mj_text(&env, "{\"v\":1,\"tenant\":");
  mj_quote(&env, m->tenant, strlen(m->tenant));
  mj_text(&env, ",\"device_id\":");
  mj_quote(&env, m->device, strlen(m->device));
  snprintf(num, sizeof num, ",\"seq\":%.0f,\"t\":%.3f,\"kind\":", seq, wall_s());
  mj_text(&env, num);
  mj_quote(&env, kind, strlen(kind));
  mj_text(&env, ",\"name\":");
  mj_quote(&env, name, strlen(name));
  if (peer && *peer && mesh_id(peer, strlen(peer))) {
    mj_text(&env, ",\"peer\":");
    mj_quote(&env, peer, strlen(peer));
  }
  mj_text(&env, body);
  mj_text(&env, "}");
  if (identity && !env.bad) {
    if (mi_seal(identity, env.p, env.n, out) != 0) mj_put(out, env.p, env.n);
  } else mj_put(out, env.p ? env.p : "", env.n);
  mj_drop(&env);
}

static void error_body(MjBuf* b, const char* type, const char* msg, size_t n) {
  mj_text(b, ",\"error\":{\"type\":");
  mj_quote(b, type, strlen(type));
  mj_text(b, ",\"message\":");
  mj_quote(b, msg, n);
  mj_text(b, "}");
}

/** Reply to a query on its rpc's key, and end it (strands' client gathers every reply until the query ends). */
static void device_reply(const z_loaned_query_t* q, Mount* m, const char* name, MjBuf* env) {
  char key[400];
  snprintf(key, sizeof key, "strands/%s/%s/rpc/%s", m->tenant, m->device, name);
  z_view_keyexpr_t ke;
  z_owned_bytes_t b;
  if (!env->bad && z_view_keyexpr_from_str(&ke, key) >= 0 && z_bytes_copy_from_buf(&b, (const uint8_t*)env->p, env->n) >= 0) z_query_reply(q, z_loan(ke), z_move(b), NULL);
}

/** Publish a state sample ("state") or an event of the device. Lock not held. */
static void device_publish(Mount* m, const char* name, const char* json, size_t n) {
  int state = !strcmp(name, "state");
  char key[400];
  snprintf(key, sizeof key, state ? "strands/%s/%s/state" : "strands/%s/%s/event/%s", m->tenant, m->device, name);
  MjBuf body = {0}, env = {0};
  mj_text(&body, ",\"result\":");
  mj_put(&body, n ? json : "null", n ? n : 4);
  device_envelope(&env, m, state ? "state" : "event", name, (double)++m->pub_seq, NULL, body.p ? body.p : "");
  z_view_keyexpr_t ke;
  z_owned_bytes_t b;
  if (!env.bad && z_view_keyexpr_from_str(&ke, key) >= 0 && z_bytes_copy_from_buf(&b, (const uint8_t*)env.p, env.n) >= 0) {
    z_put_options_t how;
    z_put_options_default(&how);
    // a stop goes out at the top priority, unbatched, and blocks rather than drops (src/mesh-zenoh.ts)
    if (!strcmp(name, "estop")) {
      how.priority = Z_PRIORITY_REAL_TIME;
      how.congestion_control = Z_CONGESTION_CONTROL_BLOCK;
      how.is_express = true;
    }
    z_put(z_loan(strands), z_loan(ke), z_move(b), &how);
  }
  mj_drop(&body);
  mj_drop(&env);
}

/** Queue a request for the program (lock held). `q` NULL: nothing to answer (an e-stop told to the program). */
static Pend* device_queue(Mount* m, const z_loaned_query_t* q, const char* name, const char* args, size_t an, const char* by, size_t bn, const char* peer, double seq, int front) {
  Pend* p = NULL;
  for (int i = 0; i < PENDS && !p; i++)
    if (!m->pend[i].used) p = &m->pend[i];
  if (!p) return NULL;
  memset(p, 0, sizeof *p);
  p->used = 1;
  p->queued = 1;
  p->order = front ? 0 : ++m->orders;
  p->seq = seq;
  snprintf(p->name, sizeof p->name, "%s", name);
  snprintf(p->peer, sizeof p->peer, "%s", peer ? peer : "");
  if (q) {
    snprintf(p->turn, sizeof p->turn, "%08llx", (unsigned long long)++m->turns);
    z_query_clone(&p->query, q);
    p->has_query = 1;
    p->due = after(now_ns(), mg_answer_ms());
  }
  mj_text(&p->json, "{\"turn\":");
  mj_quote(&p->json, p->turn, strlen(p->turn));
  mj_text(&p->json, ",\"name\":");
  mj_quote(&p->json, name, strlen(name));
  mj_text(&p->json, ",\"args\":");
  mj_put(&p->json, an ? args : "{}", an ? an : 2);
  mj_text(&p->json, ",\"by\":");
  mj_quote(&p->json, by, bn);
  mj_text(&p->json, ",\"peer\":");
  mj_quote(&p->json, p->peer, strlen(p->peer));
  mj_text(&p->json, "}");
  wake();
  return p;
}

static void pend_free(Pend* p) {
  if (p->has_query) z_drop(z_move(p->query));
  mj_drop(&p->json);
  memset(p, 0, sizeof *p);
}

/** An e-stop (the rpc or the tenant's): latch here and the world, say so on the mesh, tell the program. Never refused. */
static void device_estop(Mount* m, const char* by, size_t bn) {
  pthread_mutex_lock(&lock);
  int first = !m->engaged;
  if (first) {
    m->engaged = 1;
    m->lock_by.n = 0;
    mj_put(&m->lock_by, by, bn);
    m->lock_at = wall_s();
  }
  MjBuf args = {0};
  mj_text(&args, "{\"by\":");
  mj_quote(&args, by, bn);
  mj_text(&args, "}");
  device_queue(m, NULL, "estop", args.p ? args.p : "{}", args.n, by, bn, "", 0, 1);
  mj_drop(&args);
  pthread_mutex_unlock(&lock);
  mesh_latch(m, 1);
  if (first) {
    MjBuf ev = {0};
    mj_text(&ev, "{\"device_id\":");
    mj_quote(&ev, m->device, strlen(m->device));
    mj_text(&ev, ",\"engaged\":true,\"by\":");
    if (bn) mj_quote(&ev, by, bn); else mj_text(&ev, "null");
    mj_text(&ev, "}");
    device_publish(m, "estop", ev.p ? ev.p : "{}", ev.n);
    mj_drop(&ev);
  }
}

/** The text of string member `key` of object `at`, or "" (n = 0). */
static const char* str_member(const MjDoc* d, int at, const char* key, size_t* n) {
  int v = at >= 0 ? mj_get(d, at, key) : -1;
  if (v < 0 || d->nodes[v].kind != MJ_STRING) { *n = 0; return ""; }
  *n = d->nodes[v].str_len;
  return d->nodes[v].str;
}

/** observe's reply (strands' observation_to_dict), from the last state sample. Lock held. */
static void device_observation(Mount* m, MjBuf* out) {
  MjDoc d = {0};
  int ok = m->state.n && mj_parse_json(&d, m->state.p, m->state.n) == 0;
  MjBuf names = {0}, pos = {0}, vel = {0}, eff = {0};
  double t = 0;
  if (ok) {
    int tv = mj_get(&d, 0, "t");
    if (tv >= 0 && d.nodes[tv].kind == MJ_NUMBER) t = strtod(d.nodes[tv].str, NULL);
  }
  const char* j = m->joints.p;
  for (int i = 0; i < m->njoints; i++) {
    size_t jn = strlen(j);
    char k[200];
    if (i) { mj_text(&names, ","); mj_text(&pos, ","); mj_text(&vel, ","); mj_text(&eff, ","); }
    mj_quote(&names, j, jn);
    for (int which = 0; which < 2; which++) {
      snprintf(k, sizeof k, which ? "%s.vel" : "%s.pos", j);
      int v = ok ? mj_get(&d, 0, k) : -1;
      double x = v >= 0 && d.nodes[v].kind == MJ_NUMBER ? strtod(d.nodes[v].str, NULL) : 0;
      mj_number(which ? &vel : &pos, isfinite(x) ? x : 0);
    }
    mj_text(&eff, "null");
    j += jn + 1;
  }
  if (ok) mj_free(&d);
  mj_text(out, "{\"t\":");
  mj_number(out, t);
  mj_text(out, ",\"names\":[");
  mj_put(out, names.p ? names.p : "", names.n);
  mj_text(out, "],\"positions\":[");
  mj_put(out, pos.p ? pos.p : "", pos.n);
  mj_text(out, "],\"velocities\":[");
  mj_put(out, vel.p ? vel.p : "", vel.n);
  mj_text(out, "],\"efforts\":[");
  mj_put(out, eff.p ? eff.p : "", eff.n);
  mj_text(out, "],\"pose\":null}");
  mj_drop(&names); mj_drop(&pos); mj_drop(&vel); mj_drop(&eff);
}

/** Does strands selector `sel` ("device(*)", "device(k:v,…)" or a bare id) pick this device? */
static int device_selects(Mount* m, const char* sel, size_t n) {
  while (n && (*sel == ' ' || *sel == '\t')) { sel++; n--; }
  while (n && (sel[n - 1] == ' ' || sel[n - 1] == '\t')) n--;
  if (n < 7 || memcmp(sel, "device(", 7)) return mesh_id(sel, n) && strlen(m->device) == n && !memcmp(sel, m->device, n);
  if (sel[n - 1] != ')') return 0;
  const char* p = sel + 7;
  size_t len = n - 8;
  while (len && *p == ' ') { p++; len--; }
  while (len && p[len - 1] == ' ') len--;
  if (len == 1 && *p == '*') return 1;
  while (len) {
    const char* comma = memchr(p, ',', len);
    size_t part = comma ? (size_t)(comma - p) : len;
    const char* colon = memchr(p, ':', part);
    if (!colon) return 0;
    size_t kn = (size_t)(colon - p), vn = part - kn - 1;
    while (kn && p[kn - 1] == ' ') kn--;
    const char* k = p;
    while (kn && *k == ' ') { k++; kn--; }
    const char* v = colon + 1;
    while (vn && *v == ' ') { v++; vn--; }
    while (vn && v[vn - 1] == ' ') vn--;
    const char* have = kn == 2 && !memcmp(k, "id", 2) ? m->device : kn == 4 && !memcmp(k, "type", 4) ? m->type : kn == 6 && !memcmp(k, "tenant", 6) ? m->tenant : NULL;
    if (!have || strlen(have) != vn || memcmp(have, v, vn)) return 0;
    if (!comma) break;
    len -= part + 1;
    p = comma + 1;
  }
  return 1;
}

static void on_device_estop(z_loaned_sample_t* s, void* context) {
  Mount* m = &mounts[(intptr_t)context];
  MjBuf text = {0};
  if (!m->used || !payload_text(z_sample_payload(s), &text)) { mj_drop(&text); return; }
  MjDoc d = {0};
  if (mj_parse_json(&d, text.p, text.n) == 0) {
    int v = mj_get(&d, 0, "v"), args = mj_get(&d, 0, "args");
    size_t sn = 0, bn = 0;
    const char* sel = str_member(&d, args, "selector", &sn);
    const char* by = str_member(&d, args, "by", &bn);
    if (v >= 0 && d.nodes[v].kind == MJ_NUMBER && d.nodes[v].str_len == 1 && d.nodes[v].str[0] == '1' && device_selects(m, sn ? sel : "device(*)", sn ? sn : 9)) device_estop(m, bn ? by : "the mesh", bn ? bn : 8);
    mj_free(&d);
  }
  mj_drop(&text);
}

/** One rpc of a mounted device: answered here, or queued for the program. */
static void on_device_query(z_loaned_query_t* q, void* context) {
  intptr_t c = (intptr_t)context;
  Mount* m = &mounts[c / 16];
  const char* name = DEVICE_RPC[c % 16];
  MjBuf text = {0}, body = {0}, env = {0}, why = {0};
  const z_loaned_bytes_t* pl = z_query_payload(q);
  MjDoc d = {0};
  int parsed = 0;
  double seq = 0;
  char peer[ID_MAX + 1] = "";
  const char* type = NULL;
  if (!m->used) return;
  if (!pl || !payload_text(pl, &text) || mj_parse_json(&d, text.p, text.n)) { type = "ValueError"; mj_text(&why, "the request is not a mesh envelope"); goto reply; }
  parsed = 1;
  {
    int v = mj_get(&d, 0, "v"), sq = mj_get(&d, 0, "seq"), args = mj_get(&d, 0, "args");
    size_t tn = 0, dn = 0, nn = 0, pn = 0;
    const char* t = str_member(&d, 0, "tenant", &tn);
    const char* dev = str_member(&d, 0, "device_id", &dn);
    const char* nm = str_member(&d, 0, "name", &nn);
    const char* pr = str_member(&d, 0, "peer", &pn);
    if (pn && pn <= ID_MAX && mesh_id(pr, pn)) { memcpy(peer, pr, pn); peer[pn] = 0; }
    if (sq >= 0 && d.nodes[sq].kind == MJ_NUMBER) seq = strtod(d.nodes[sq].str, NULL);
    if (v < 0 || d.nodes[v].kind != MJ_NUMBER || d.nodes[v].str_len != 1 || d.nodes[v].str[0] != '1') { type = "ValueError"; mj_text(&why, "mesh envelope version is not supported (this peer speaks version 1)"); goto reply; }
    int estop = !strcmp(name, "estop");
    if (!estop && (tn != strlen(m->tenant) || memcmp(t, m->tenant, tn) || dn != strlen(m->device) || memcmp(dev, m->device, dn) || nn != strlen(name) || memcmp(nm, name, nn))) {
      type = "RequestRefused";
      mj_text(&why, "a request for another key arrived here: answered only on the key it names");
      goto reply;
    }
    // with an identity, a request proves its peer: signed by a certificate that owns it, and fresh (estop exempt)
    if (identity && !estop) {
      MiSigner sg = {0};
      MjBuf vw = {0};
      int ok = mi_verify(identity, &d, &sg, &vw) == 0;
      if (ok && !(!strcmp(peer, sg.name) || (strncmp(peer, sg.name, strlen(sg.name)) == 0 && peer[strlen(sg.name)] == '.') || owns(sg.name, peer))) { ok = 0; mj_text(&vw, "a request signed for a peer that is not the signer's own"); }
      if (ok) {
        char key[ID_MAX * 2 + 40];
        snprintf(key, sizeof key, "%s|%.0f", peer, seq);
        pthread_mutex_lock(&lock);
        if (!gate) gate = mg_new(wall_s());
        if (mg_fresh(gate, key, &d, mj_get(&d, 0, "t"), wall_s(), &vw) != 0) ok = 0;
        pthread_mutex_unlock(&lock);
      }
      mi_signer_free(&sg);
      if (!ok) { type = "Unverified"; mj_put(&why, vw.p ? vw.p : "unverified", vw.p ? vw.n : 10); mj_drop(&vw); goto reply; }
      mj_drop(&vw);
    }
    // the arguments: a map of the names this rpc takes
    if (args >= 0 && d.nodes[args].kind != MJ_OBJECT) { type = "TypeError"; mj_text(&why, m->device); mj_text(&why, "."); mj_text(&why, name); mj_text(&why, " takes its arguments as a map"); goto reply; }
    const char* allowed = DEVICE_ARG[c % 16];
    if (args >= 0) {
      for (int i = args + 1; i < d.nodes[args].next; i = d.nodes[i].next) {
        const MjNode* k = &d.nodes[i];
        int found = 0;
        for (const char* a = allowed; *a;) {
          const char* e = strchr(a, ' ');
          size_t an = e ? (size_t)(e - a) : strlen(a);
          if (an == k->key_len && !memcmp(a, k->key, an)) found = 1;
          a += an + (e ? 1 : 0);
        }
        if (!found) {
          type = "TypeError";
          mj_text(&why, m->device); mj_text(&why, "."); mj_text(&why, name); mj_text(&why, " takes ");
          mj_text(&why, *allowed ? allowed : "no arguments");
          mj_text(&why, ", not ");
          mj_put(&why, k->key, k->key_len);
          goto reply;
        }
      }
    }
    size_t bn = 0;
    const char* by = str_member(&d, args, "by", &bn);
    if (!bn) by = str_member(&d, args, "approved_by", &bn);
    pthread_mutex_lock(&lock);
    if (!strcmp(name, "describe")) {
      // the record's manifest, and whether it is e-stopped now
      MjBuf mf = {0};
      mj_put(&mf, m->manifest.p ? m->manifest.p : "{}", m->manifest.p ? m->manifest.n : 2);
      if (mf.n >= 2 && mf.p[mf.n - 1] == '}') mf.n--;
      mj_text(&mf, mf.n > 1 ? ",\"estop\":" : "\"estop\":");
      mj_text(&mf, m->engaged ? "true}" : "false}");
      mj_text(&body, ",\"result\":");
      mj_put(&body, mf.p, mf.n);
      mj_drop(&mf);
    } else if (!strcmp(name, "observe")) {
      mj_text(&body, ",\"result\":");
      device_observation(m, &body);
    } else if (!strcmp(name, "lockout")) {
      mj_text(&body, ",\"result\":{\"engaged\":");
      mj_text(&body, m->engaged ? "true" : "false");
      mj_text(&body, ",\"by\":");
      if (m->engaged && m->lock_by.n) mj_quote(&body, m->lock_by.p, m->lock_by.n); else mj_text(&body, "null");
      mj_text(&body, ",\"at\":");
      if (m->engaged) mj_number(&body, m->lock_at); else mj_text(&body, "null");
      mj_text(&body, "}");
    }
    pthread_mutex_unlock(&lock);
    if (body.n) goto reply;
    if (estop) {
      device_estop(m, bn ? by : "the mesh", bn ? bn : 8);
      mj_text(&body, ",\"result\":null");
      goto reply;
    }
    int write = !strcmp(name, "act") || !strcmp(name, "hold") || !strcmp(name, "skill") || !strcmp(name, "resume");
    if (m->observe_only && write) {
      type = "RequestRefused";
      mj_text(&why, m->device);
      mj_text(&why, " is served observe-only (a real robot on a mesh any peer may join: give this machine a mesh identity (tin mesh cert) or vouch for the network with TIN_MESH_TRUSTED=1); ");
      mj_text(&why, name);
      mj_text(&why, " is refused");
      goto reply;
    }
    // the program's: kept until it answers
    MjBuf a = {0};
    if (args >= 0) mj_stringify(&a, &d, args);
    pthread_mutex_lock(&lock);
    Pend* p = device_queue(m, q, name, a.p ? a.p : "{}", a.p ? a.n : 2, by, bn, peer, seq, 0);
    pthread_mutex_unlock(&lock);
    mj_drop(&a);
    if (!p) { type = "RequestRefused"; mj_text(&why, "busy: too many requests wait for this device's program"); goto reply; }
    mj_free(&d);
    mj_drop(&text);
    return;
  }
reply:
  if (type) error_body(&body, type, why.p ? why.p : "", why.n);
  device_envelope(&env, m, type ? "error" : "result", name, seq, peer, body.p ? body.p : "");
  device_reply(q, m, name, &env);
  if (parsed) mj_free(&d);
  mj_drop(&text); mj_drop(&body); mj_drop(&env); mj_drop(&why);
}

static void on_device_manifest(z_loaned_query_t* q, void* context) {
  Mount* m = &mounts[(intptr_t)context];
  if (!m->used) return;
  MjBuf body = {0}, env = {0};
  char key[400];
  mj_text(&body, ",\"result\":");
  mj_put(&body, m->record.p ? m->record.p : "{}", m->record.p ? m->record.n : 2);
  device_envelope(&env, m, "manifest", "manifest", 0, NULL, body.p ? body.p : "");
  snprintf(key, sizeof key, "strands/%s/%s/manifest", m->tenant, m->device);
  z_view_keyexpr_t ke;
  z_owned_bytes_t b;
  if (!env.bad && z_view_keyexpr_from_str(&ke, key) >= 0 && z_bytes_copy_from_buf(&b, (const uint8_t*)env.p, env.n) >= 0) z_query_reply(q, z_loan(ke), z_move(b), NULL);
  mj_drop(&body); mj_drop(&env);
}

static int declare_query(Mount* m, const char* key, void (*on)(z_loaned_query_t*, void*), intptr_t ctx) {
  z_view_keyexpr_t ke;
  if (z_view_keyexpr_from_str(&ke, key) < 0) return -1;
  z_owned_closure_query_t cb;
  z_closure_query(&cb, on, NULL, (void*)ctx);
  if (z_declare_queryable(z_loan(strands), &m->qs[m->nqs], z_loan(ke), z_move(cb), NULL) < 0) return -1;
  m->nqs++;
  return 0;
}

/** mount(tenant, device, record; world, real): the device's handle, or why not. Lock held. */
static void mount_start(Op* o, int world, Str tenant, Str device, Str record, int real) {
  if (not_segment(o, "tenant", tenant.p, tenant.n) || not_segment(o, "device", device.p, device.n)) return;
  int slot = -1;
  for (int i = 0; i < MOUNTS && slot < 0; i++)
    if (!mounts[i].used) slot = i;
  if (slot < 0) { fail_with(o, "mesh: too many robots served from one program"); return; }
  for (int i = 0; i < MOUNTS; i++)
    if (mounts[i].used && strlen(mounts[i].tenant) == tenant.n && !memcmp(mounts[i].tenant, tenant.p, tenant.n) && strlen(mounts[i].device) == device.n && !memcmp(mounts[i].device, device.p, device.n)) {
      fail_with(o, "mesh: this program already serves that device");
      return;
    }
  if (join_strands(o)) return;
  Mount* m = &mounts[slot];
  memset(m, 0, sizeof *m);
  memcpy(m->tenant, tenant.p, tenant.n);
  memcpy(m->device, device.p, device.n);
  m->world = world;
  m->real = real;
  m->observe_only = real && !identity && !(getenv("TIN_MESH_TRUSTED") && !strcmp(getenv("TIN_MESH_TRUSTED"), "1"));
  MjDoc d = {0};
  if (mj_parse_json(&d, record.p, record.n) != 0 || d.nodes[0].kind != MJ_OBJECT) { fail_with(o, "mesh: the device's record is not JSON"); return; }
  mj_put(&m->record, record.p, record.n);
  size_t tn = 0;
  const char* ty = str_member(&d, 0, "device_type", &tn);
  if (tn > ID_MAX) tn = ID_MAX;
  memcpy(m->type, ty, tn);
  int mf = mj_get(&d, 0, "manifest");
  if (mf >= 0) mj_stringify(&m->manifest, &d, mf);
  int js = mf >= 0 ? mj_get(&d, mf, "joints") : -1;
  if (js >= 0 && d.nodes[js].kind == MJ_ARRAY)
    for (int i = js + 1; i < d.nodes[js].next; i = d.nodes[i].next) {
      size_t jn = 0;
      const char* j = str_member(&d, i, "name", &jn);
      mj_put(&m->joints, j, jn);
      mj_put(&m->joints, "", 1);
      m->njoints++;
    }
  mj_free(&d);
  m->used = 1;
  pthread_mutex_unlock(&lock);
  char key[400];
  int r = 0;
  snprintf(key, sizeof key, "strands/%s/%s/manifest", m->tenant, m->device);
  r |= declare_query(m, key, on_device_manifest, slot);
  for (int i = 0; i < DEVICE_RPCS; i++) {
    snprintf(key, sizeof key, "strands/%s/%s/rpc/%s", m->tenant, m->device, DEVICE_RPC[i]);
    r |= declare_query(m, key, on_device_query, slot * 16 + i);
  }
  // the tenant e-stop, for every device its selector picks
  snprintf(key, sizeof key, "strands/%s/@estop", m->tenant);
  z_view_keyexpr_t ke;
  if (!r && z_view_keyexpr_from_str(&ke, key) >= 0) {
    z_owned_closure_sample_t cb;
    z_closure_sample(&cb, on_device_estop, NULL, (void*)(intptr_t)slot);
    r |= z_declare_subscriber(z_loan(strands), &m->estop_sub, z_loan(ke), z_move(cb), NULL) < 0;
    m->has_estop_sub = !r;
  }
  // presence last: a peer that sees the token finds everything above answering
  as_peer(m->tenant);
  snprintf(key, sizeof key, "strands/%s/@presence/%s", m->tenant, m->device);
  if (!r && z_view_keyexpr_from_str(&ke, key) >= 0) r |= z_liveliness_declare_token(z_loan(strands), &m->presence, z_loan(ke), NULL) < 0;
  snprintf(key, sizeof key, "strands/%s/@holder/%s/%s", m->tenant, m->device, strands_peer());
  if (!r && z_view_keyexpr_from_str(&ke, key) >= 0) r |= z_liveliness_declare_token(z_loan(strands), &m->holder, z_loan(ke), NULL) < 0;
  m->tokens = !r;
  pthread_mutex_lock(&lock);
  if (r) { fail_with(o, "mesh: the device could not be declared on the mesh"); return; }
  fprintf(stderr, "mesh: serving %s in tenant %s as a strands-robots device\n", m->device, m->tenant);
  char h[32];
  snprintf(h, sizeof h, "%d", MOUNT_BASE + slot);
  finish(o, 0, h, strlen(h));
}

/** The program's state or event, out on the mesh; an e-stop it pressed or released moves the latch here too. Lock held. */
static void emit_start(Op* o, int handle, Str name, Str json) {
  Mount* m = mount_of(handle);
  if (!m) { fail_with(o, "mesh: not a mounted device"); return; }
  if (name.n == 0 || name.n >= 24) { fail_with(o, "mesh: an event's name"); return; }
  char nm[24];
  memcpy(nm, name.p, name.n);
  nm[name.n] = 0;
  int release = 0, press = 0;
  if (!strcmp(nm, "state")) { m->state.n = 0; mj_put(&m->state, json.p, json.n); }
  if (!strcmp(nm, "estop")) {
    MjDoc d = {0};
    if (mj_parse_json(&d, json.p, json.n) == 0) {
      int e = mj_get(&d, 0, "engaged");
      if (e >= 0 && d.nodes[e].kind == MJ_FALSE) { release = 1; m->engaged = 0; }
      else if (!m->engaged) {
        size_t bn = 0;
        const char* by = str_member(&d, 0, "by", &bn);
        press = 1;
        m->engaged = 1;
        m->lock_by.n = 0;
        mj_put(&m->lock_by, by, bn);
        m->lock_at = wall_s();
      }
      mj_free(&d);
    }
  }
  pthread_mutex_unlock(&lock);
  if (release) mesh_latch(m, 0);
  if (press) mesh_latch(m, 1);
  device_publish(m, nm, json.p, json.n);
  pthread_mutex_lock(&lock);
  finish(o, 0, "null", 4);
}

/** The program's next request for a mounted device, or "" once the wait is over; requests nobody answered in time are
 *  refused for the program. Lock held. */
static void mount_take_step(Op* o, Mount* m, int64_t now) {
  for (int i = 0; i < PENDS; i++) {
    Pend* p = &m->pend[i];
    if (!p->used || !p->has_query || p->due > now) continue;
    MjBuf why = {0}, body = {0}, env = {0};
    mj_text(&why, m->device);
    mj_text(&why, "'s program did not answer ");
    mj_text(&why, p->name);
    mj_text(&why, " within ");
    mj_number(&why, mg_answer_ms());
    mj_text(&why, " ms (it answers moves while it serves: arm.serve())");
    error_body(&body, "TimeoutError", why.p ? why.p : "", why.n);
    device_envelope(&env, m, "error", p->name, p->seq, p->peer, body.p ? body.p : "");
    device_reply(z_loan(p->query), m, p->name, &env);
    pend_free(p);
    mj_drop(&why); mj_drop(&body); mj_drop(&env);
  }
  Pend* p = NULL;
  for (int i = 0; i < PENDS; i++)
    if (m->pend[i].used && m->pend[i].queued && (!p || m->pend[i].order < p->order)) p = &m->pend[i];
  if (!p) {
    if (now >= o->deadline) finish(o, 0, "", 0);
    return;
  }
  p->queued = 0;
  finish(o, 0, p->json.p ? p->json.p : "", p->json.n);
  // an e-stop told to the program needs no answer
  if (!p->has_query) pend_free(p);
}

/** The program's answer to a request: the result's JSON (ok), or "Type: message" (refused). Lock held. */
static void mount_answer(Op* o, Mount* m, const char* turn, size_t tn, const char* text, size_t n, int ok) {
  if (tn == 0) { finish(o, 0, "null", 4); return; }
  Pend* p = NULL;
  for (int i = 0; i < PENDS && !p; i++)
    if (m->pend[i].used && m->pend[i].has_query && strlen(m->pend[i].turn) == tn && !memcmp(m->pend[i].turn, turn, tn)) p = &m->pend[i];
  if (!p) {
    MjBuf why = {0};
    mj_text(&why, "mesh: no open request ");
    mj_put(&why, turn, tn);
    finish(o, 1, why.p ? why.p : "", why.n);
    mj_drop(&why);
    return;
  }
  MjBuf body = {0}, env = {0};
  if (ok) {
    mj_text(&body, ",\"result\":");
    mj_put(&body, n ? text : "null", n ? n : 4);
  } else {
    // "Type: message", or the whole text as a refusal
    size_t k = 0;
    while (k < n && (isalnum((unsigned char)text[k]) || text[k] == '_')) k++;
    char type[64] = "RequestRefused";
    const char* msg = text;
    size_t mn = n;
    if (k > 0 && k < sizeof type && k + 1 < n && text[k] == ':' && text[k + 1] == ' ') {
      memcpy(type, text, k);
      type[k] = 0;
      msg = text + k + 2;
      mn = n - k - 2;
    }
    error_body(&body, type, msg, mn);
  }
  device_envelope(&env, m, ok ? "result" : "error", p->name, p->seq, p->peer, body.p ? body.p : "");
  device_reply(z_loan(p->query), m, p->name, &env);
  pend_free(p);
  mj_drop(&body); mj_drop(&env);
  finish(o, 0, "null", 4);
}
