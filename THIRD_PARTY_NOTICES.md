# Third-party notices

Tin is licensed under the Apache License 2.0 (`LICENSE`). This file lists the work of others that the repository
contains, that its builds contain, or that it downloads.

## In this repository

| Files | What | License |
|---|---|---|
| `src/*.wasm`, and the same bytes in base64 in `compiler/shims.tin` | Builds of `wasi-shim/`, which contain parts of the Rust standard library and of [libm](https://github.com/rust-lang/compiler-builtins) 0.2.16 | Rust: MIT or Apache-2.0. libm: MIT |
| `src/wasi-shim-sqlite.wasm`, `src/wasi-shim-p2-sqlite.wasm`, `src/wasi-p2-sqlite-template.wasm` and their copies in `compiler/shims.tin` | The above plus [SQLite](https://sqlite.org) 3.54.1, compiled with [wasi-sdk](https://github.com/WebAssembly/wasi-sdk) | SQLite: public domain. wasi-sdk runtime parts: Apache-2.0 with LLVM exception |
| `bootstrap/wasm-rt/` | The C runtime of `wasm2c` from [wabt](https://github.com/WebAssembly/wabt) 1.0.42, unchanged, copyright WebAssembly Community Group participants | Apache-2.0 |
| `bootstrap/seed.wasm.gz` | The compiler (`compiler/tinc.tin`) as a wasm module: it holds what `compiler/` embeds, the shim builds above included. [How to verify it](CONTRIBUTING.md#the-seed) | as the rows above |
| `wasi-shim/wit/deps/` | WASI 0.2.6 interface definitions from [WebAssembly/WASI](https://github.com/WebAssembly/WASI) | that repository's license |
| `editors/tree-sitter-tin/src/tree_sitter/`, and the generated `parser.c` | [tree-sitter](https://github.com/tree-sitter/tree-sitter) headers and generator output, copyright Max Brunsfeld and contributors | MIT |
| `docs/public/fonts/` (also embedded in the tin.ad Worker by `cloud/build.mjs`) | Two Latin instances of [Recursive](https://github.com/arrowtype/recursive), copyright 2019 The Recursive Project Authors (built by `docs/design/subset-fonts.py` from `@fontsource-variable/recursive` 5.3.1) | SIL OFL 1.1: [Recursive](docs/public/fonts/recursive-OFL.txt) |
| `compiler/unicode.tin` | Character tables derived from Unicode data, copyright Unicode, Inc. | [Unicode License v3](https://www.unicode.org/license.txt) |
| `src/robots.ts`, `src/robot-chains.ts` and their copies under `compiler/` | Joint names, ranges and kinematic chains read from [MuJoCo Menagerie](https://github.com/google-deepmind/mujoco_menagerie) models at a pinned commit | per model: SO-101, SO-100, Panda, Stretch 3 Apache-2.0; UR5e, Go2, G1 BSD-3-Clause |
| `src/robot-scenes.ts` and its copies under `compiler/` | The tic-tac-toe scene from agi.diy. Its token meshes are Hashtag Robotics' so101-tic-tac-toe, downloaded at run time | meshes: CERN-OHL-P-2.0 |
| `src/gemini-live.ts`, `src/nova-sonic.ts`, `src/openai-realtime.ts`, `src/bidi.ts` | Ported from, or modelled on, the bidirectional agent in [strands-agents/harness-sdk](https://github.com/strands-agents/harness-sdk) | Apache-2.0 |
| `src/robot-feetech-bus.ts`, `src/robot-feetech-driver.ts` | Ported from [strands-labs/robots](https://github.com/strands-labs/robots), copyright Amazon.com, Inc. or its affiliates | Apache-2.0 |
| `bench/bg/` | Programs for the tasks of [The Computer Language Benchmarks Game](https://benchmarksgame-team.pages.debian.net/benchmarksgame/) | task definitions are the Benchmarks Game's (BSD-3-Clause) |
| `tests/tapes/` | Recorded replies from model providers. Some quote web pages returned by a provider's search tool | the quoted text belongs to its authors |

## Downloaded when you ask for it, not stored here

`scripts/install-native.sh`, `npm` and `tin` fetch these, mostly pinned by checksum or version. Programs you build with
`tin build --native` or `--target wasi` contain some of them, so their licenses apply to those programs.

| What | Used for | License |
|---|---|---|
| [wabt](https://github.com/WebAssembly/wabt) (wasm2c and its C runtime) | `--native` | Apache-2.0 |
| [Mbed TLS](https://github.com/Mbed-TLS/mbedtls) | HTTPS and mesh signatures in native programs | Apache-2.0 or GPL-2.0-or-later |
| [SQLite](https://sqlite.org) | `std/sqlite` in native programs | public domain |
| [Bluetooth Messaging 0.2.0](https://github.com/cagataycali/bluetooth-messaging/tree/ada650054fe304f6c38c41190cc441c518764b25), including Monocypher | optional Bluetooth transport for native `std/mesh` | MIT, Monocypher BSD-2-Clause or CC0 |
| [zenoh-c](https://github.com/eclipse-zenoh/zenoh-c) 1.10.1, the release build (it contains [Zenoh](https://github.com/eclipse-zenoh/zenoh) and the Rust crates they depend on, under their own licenses) | `std/mesh` in native programs | EPL-2.0 or Apache-2.0 |
| [MuJoCo](https://github.com/google-deepmind/mujoco) and `@mujoco/mujoco` | robots | Apache-2.0 |
| MuJoCo Menagerie models and meshes | robots | per model, as above |
| Policy weights from Hugging Face | `onnx(…)`, `hub(…)` | set by each publisher |
| `onnxruntime-node`, `onnxruntime-web` | robot policies | MIT |
| `@anthropic-ai/sdk` | Claude models under `tin run` | Apache-2.0 |
| The Tin models (`tin model pull`) | the default model | see each model card on Hugging Face |
| `@diskette/dialtone` (you install it yourself) | `std/mesh` | declares no license |

The documentation site is built with [Astro](https://astro.build) (MIT) and ships
[WebLLM](https://github.com/mlc-ai/web-llm) (Apache-2.0).

## Binaries served by tin.ad

The static `wasm2c` for Linux is built from wabt's source (Apache-2.0) and linked with musl (MIT) and the LLVM C++
runtime (Apache-2.0 with LLVM exception). The native `tinc` contains wabt's C runtime and musl on Linux.

## MIT License

For the parts above marked MIT:

```
Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated
documentation files (the "Software"), to deal in the Software without restriction, including without limitation the
rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software, and to permit
persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies or substantial portions of the
Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE
WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```
