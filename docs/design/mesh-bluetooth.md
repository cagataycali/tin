# Bluetooth Messaging in std/mesh

## Design

A native program can join Bluetooth Messaging and Zenoh at the same time. Calling
`mesh.bluetooth(name)` starts one Bluetooth node. Its handle exposes its own address, nearby
and relayed peers, private text, JSON topics and an agent inbox. It can be used without
opening a LAN session. After joining, `mesh.peers()` lists both fabrics and
`mesh.askWithin("btm:…", text, limit)` goes only to that Bluetooth ID.
The prefix is the one on a Bluetooth Messaging QR code. Display names never select a recipient.

Zenoh stays the default for existing programs, including strands device operations and e-stop.
A Bluetooth publication uses `btm://topic` in Tin and just `topic` on the wire. The two transports
never forward into each other. A missing radio, invalid address or failed delivery is an error.
There is no retry on the LAN. A device receipt confirms a private text. Only an agent answer
from the requested ID with the active turn ID completes an ask.

Use [Bluetooth Messaging 0.2.0](https://github.com/cagataycali/bluetooth-messaging/tree/84aec96ceb80a1866ba26dee2be985416c3610b8)
for the C99 wire protocol, discovery, routing, signing, encrypted sessions and retransmission.
The radio driver is its Swift CoreBluetooth transport on macOS, and on Linux
`src/native/mesh_radio_bluez.c`, which talks to BlueZ over D-Bus. Keep the core and radio
separate so offline tests can exchange actual frames without scanning or advertising.

## Integration plan

1. Add the typed API to std/mesh. Keep `mesh` and `mesh.serve` grants, the existing mesh taint
   sources and publish-key rules, the task scheduler, and the server's single mesh process.
   Update both compilers, the host signatures, the ABI shim and generated copies together.
2. Add an optional, pinned static library to the native installer and both native build drivers.
   A program needs an explicit call to start the radio. Scouting off must prevent hardware access.
3. Adapt the protocol core to the native host's lock, wake pipe, deadlines and bounded queues.
   Keep private text separate from agent requests. Accept the agent protocol's ask, tell, answer
   and error envelopes. Require an operator allow list of device IDs for incoming asks and tells.
   A Bluetooth identity grants no Zenoh certificate rights. Keep signed serving and the
   serveOpen restriction on outgoing traffic intact.
4. Verify discovery, addressing, topic boundaries, private delivery and agent requests with
   simulated links and loopback-only Zenoh. Check refusal paths, both compilers and the docs.
   Report hardware results separately.

## Using the transport

You need macOS 13 or newer with Xcode, or Linux with BlueZ, a C compiler and the headers of
libsystemd (`libsystemd-dev` on Debian and Ubuntu, `systemd-devel` on Fedora). With Git, run these
commands from the Tin checkout on each computer. The first two install the native toolchain,
Mbed TLS and Zenoh. The third builds Bluetooth Messaging.

```sh
sh scripts/install-native.sh
sh scripts/install-native.sh zenoh
sh scripts/install-native.sh bluetooth
sh bootstrap.sh
TIN_MESH_BLUETOOTH=1 ./build/tin build examples/mesh/bluetooth.tin --native -o nearby
```

The last installer fetches the pinned revision. To use an existing clone, set
`TIN_BTM_SOURCE` to its directory for that step. The compiler looks for the resulting
libraries in `~/.tin/btm-0.2.0/macos-<arch>` or `linux-<arch>`. Set `TIN_BTM` to an installed library
directory to select it explicitly. Ordinary Zenoh builds omit CoreBluetooth, its usage
description and libsystemd. `--cross` builds have no Bluetooth radio. With Node 24 or later and the project's dependencies installed, you can skip
`sh bootstrap.sh` and use `./bin/tin build` with the same settings.
For `build/tin serve` and native server builds, also set
`TIN_WASM2C="$HOME/.tin/wabt-1.0.42/bin/wasm2c"`. The bundled bootstrap converter
omits the `tin_heap` global that server workers need.

Run `./nearby` on one computer. Copy its full address, including `btm:`. While it waits,
run the following command on a second one in range, replacing the example address.

```sh
./nearby btm:0123456789abcdef0123456789abcdef "hello"
```

On a Mac, allow Bluetooth access when prompted. The first computer prints the sender and text, and
the second reports the receipt. Use `radio.peers()` for a Bluetooth snapshot without
starting Zenoh. A direct neighbour has zero relay hops. A new peer's `agent` flag may
take a few seconds to appear.

* Each process starts with a fresh identity. Set `TIN_MESH_BLUETOOTH_KEYCHAIN` to a
  stable, program-specific name to reuse an identity on this computer. macOS keeps the
  private key in the Keychain. Linux keeps it in
  `~/.config/bluetooth-messaging/tin.mesh.<name>`, 32 bytes that only you can read.
  A file that others can read is refused.
* `TIN_MESH_BLUETOOTH_RELAY=1` lets the core forward Bluetooth packets for other
  devices. Public topics carry up to 320 bytes of JSON. Private text and agent
  messages take up to 16 KiB each, including any agent envelope.
* To accept agent messages, verify each caller's full ID first, then set
  `TIN_MESH_BLUETOOTH_ALLOW` to those IDs separated by commas. Call `radio.serve()`
  and read the inbox with `next`. Both asks and tells have the Bluetooth ID in
  `from` and an empty certificate name in `by`.
* A one-way message from the MCP tool `tell_agent` has `isTell() == true`. Taking
  it completes the turn. Both `reply` and `refuse` return `Ok(false)` without sending
  anything. For an ask, `refuse` sends `failed` and keeps the local reason private.
* Up to eight messages wait in arrival order. A tell can wait while an ask is
  open. Only one incoming ask can be open at a time. Asks and tells share the
  duplicate check and the limit of ten per sender per minute. Tin's mesh limits
  also apply. A device receipt alone does not mean the program took the message.
* `TIN_MESH_SCOUTING=off` disables the real radio, including access to the private key.
  `tests/mesh-bluetooth.test.ts` replaces only the radio with a private stream
  for tests of the real protocol. The production driver has no simulated mode.
  `tests/mesh-bluez.test.ts` runs the Linux driver itself against a stand-in for
  `bluetoothd` on a private bus.

## On Linux

The driver needs `bluetoothd` and a Bluetooth adapter. It switches the adapter on when the program
starts, and joins again by itself after `bluetoothd` restarts or the adapter comes back. If somebody
switches Bluetooth off, it stays off until they switch it on.

* **One incoming connection at a time.** BlueZ cannot send a notification to just one of several
  connected devices. The program opens connections to all others itself.
* **One program per peer.** BlueZ lets one program use a peer's connection. Two Bluetooth
  Messaging programs on one computer take peers away from each other.
* **"This user may not use Bluetooth".** Some distributions allow it only to the group `bluetooth`:
  `sudo usermod -aG bluetooth $USER`, then log in again.
* **An Android phone hangs up after a few seconds.** With `Experimental = true` in
  `/etc/bluetooth/main.conf`, the media control plugin of BlueZ reads the phone's player, which needs
  pairing. Nobody answers the pairing request and the phone ends the connection. Remove that
  setting, or start `bluetoothd` with `--noplugin=mcp`.
* **`bluetoothd` before 5.84 crashes when a program uses `AcquireNotify`.** A peer that refuses the
  subscription or leaves before it is confirmed makes BlueZ use freed memory about 30 seconds later.
  This driver uses `StartNotify` and does not cause it, but other programs on the computer can.

## Try the agent inbox

The [lab inbox](../../site/snippets/mesh-inbox.tin) answers questions and prints one-way
notes. After the setup above, build it and run it with a verified caller ID in place
of the example. The name in `TIN_MESH_BLUETOOTH_KEYCHAIN` lets the lab keep its address when you restart it.

```sh
TIN_MESH_BLUETOOTH=1 ./build/tin build site/snippets/mesh-inbox.tin --native -o inbox
TIN_MESH_BLUETOOTH_ALLOW=btm:0123456789abcdef0123456789abcdef \
TIN_MESH_BLUETOOTH_KEYCHAIN=lab-inbox ./inbox
```

With the [Bluetooth Messaging MCP server](https://github.com/cagataycali/bluetooth-messaging/blob/84aec96ceb80a1866ba26dee2be985416c3610b8/docs/MCP.md#use-bluetooth)
in Bluetooth mode, get the caller ID from `mesh_status`. Verify the lab’s printed address and
use the 32 hex digits after `btm:` for the server’s `--allow` and the tools’ `to` argument.
Wait for `list_peers` to show the allowed agent. The inbox exits after 60 idle seconds.

| Tool | Message | What happens |
|---|---|---|
| `tell_agent` | Parts arrived. | The lab prints the note. The sender gets a device receipt. |
| `ask_agent` | Is the lab open? | The lab replies “Open.” |
| `send_text` | Hello | The text goes to `radio.receive`, which the [private text example](../../examples/mesh/bluetooth.tin) reads. |

## Answer from a phone or Watch

Build [Lab](../../site/snippets/mesh-program.tin) after the setup above. In Mesh, open
the phone’s profile and verify its full ID. Replace the 32 example digits below.

```sh
TIN_MESH_BLUETOOTH=1 ./build/tin build site/snippets/mesh-program.tin --native -o lab
TIN_MESH_BLUETOOTH_ALLOW=btm:0123456789abcdef0123456789abcdef \
TIN_MESH_BLUETOOTH_KEYCHAIN=lab TIN_MODEL=mock ./lab
```

When `radio.serve()` starts, the computer signs a description on `agents/<id>`. Open
**Programs** in Mesh, choose **Lab**, compare the address with the one on the computer and
tap **Ask**. Names are public and anyone can copy one. A paired Watch uses its iPhone's
connection and identity. A note gets a device receipt and prints on the computer.
Use Ctrl-C to stop serving.

The mock returns one piece. For offline generation with installed weights, start
`tin model serve` on an Apple silicon Mac and change the command to `TIN_MODEL=tin`.
Another option is `TIN_MODEL=ollama:NAME` with a model already running locally.
A remote model may send text off the device. Lab creates a fresh agent per question
and forwards only the answer text. Leave tool arguments and private reasoning out of
the stream.

* `on text` supplies fragments. Providers can group several tokens in one fragment.
  `replyPart` tries to send each one immediately. A false result means there was
  no preview to send or no room for it. Keep generating and send the complete answer
  once with `reply`.
* For a [streaming client](https://github.com/cagataycali/bluetooth-messaging/blob/main/agents/PROTOCOL.md#optional-streaming-answers),
  Tin uses encrypted private text packets with an overlapping UTF-8 window. A sequence
  number, full question ID and byte offset let the receiver reject old packets and
  avoid appending text across a gap. Occasional full snapshots help long answers
  recover. A full queue drops previews. Final answers use normal private transfers
  with retransmission and a receipt. If delivery cannot be confirmed, Lab keeps
  serving without repeating the question. An expired request can still have run.
* `TIN_MESH_BLUETOOTH_CHAT=1` also sends plain private texts from allowed non-agent
  peers to the served inbox. The phone gets ordinary live typing and a final text.
  Leave it unset to keep reading all plain messages with `radio.receive`.
* On Zenoh the same call publishes numbered text fragments on the request’s response
  key, followed by one `turn_end` with the full result. The normal signature policy
  applies. Signatures do not hide message contents. There is no automatic bridge.
  Tin’s `mesh.askWithin` still returns the completed answer on both transports.
