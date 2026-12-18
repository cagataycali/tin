// A device's reply as std/mesh hands it on: strands' arrays on the wire, {"__nd__": [dtype, shape, base64]}
// (strands_robots/mesh/wire.py), written as nested JSON arrays of numbers; everything else as JSON.stringify writes
// it. The reference is src/mesh-zenoh.ts decodeNd: an unknown dtype or a size that does not match its shape is an
// error, never a guessed value.
#pragma once
#include "mesh_json.h"

/** The value at node `at`, decoded, appended to `out`. 0, or -1 with why. */
int mn_decode(MjBuf* out, const MjDoc* d, int at, MjBuf* why);
