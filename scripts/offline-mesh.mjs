// Tests and example runners never reach a real mesh: robots and agents on this network may be listening. Import this
// before anything that runs a Tin program: scouting off, and no endpoint of this shell is connected to or listened on.
// A test that needs a session names its own loopback endpoints (tests/mesh-native-helpers.ts).
for (const k of ['TIN_MESH_CONNECT', 'ZENOH_CONNECT', 'TIN_MESH_LISTEN', 'ZENOH_LISTEN', 'TIN_MESH_STRANDS_CONNECT', 'TIN_MESH_STRANDS_LISTEN']) delete process.env[k]
process.env.TIN_MESH_SCOUTING = 'off'
