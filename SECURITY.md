# Security

## Report a vulnerability

Use GitHub's private reporting: [open a security advisory](https://github.com/cagataycali/tin/security/advisories/new).
Do not open a public issue.

Include a small `.tin` program or the steps, what you expected, what happened, and `tin version`. Remove keys from any
tape you attach. You should get a first answer within a week. We will agree on a disclosure date with you and credit you
unless you ask us not to.

## Supported versions

Tin is before 1.0. Only the latest `main` and the latest CLI published on tin.ad get security fixes. Older builds do not.

## What counts

- A program that runs a `guarded tool fn`, or reaches an `extern fn`, a file, a process or the network, without the
  capability and approval the compiler says it needs.
- Data from a model, a request, the network or the mesh that chooses something it should not (see the taint rules).
- A way out of the sandbox for agent-written code, memory corruption in a compiled module or a native build.
- A deployment on tin.ad reading or changing another one, or a stolen or forged session.
- The installer, the package registry or `tin add` accepting something it should refuse.
- A key that Tin writes to a tape, a log or a build.
- A file in the current folder that approves a guarded call, sends your keys somewhere, or changes what Tin runs.
  A `.env` file never sets `TIN_APPROVE`, Tin's or the toolchain's own variables, or proxies, and sets an endpoint only
  when no key of yours from outside the file would go to it.

## Known gaps

No need to report these again. A report that makes one worse is welcome.

- A tool that reads files reads any path the model names, and the model sees the contents. Check the path in the tool.
- Taint is a check against mistakes, not a boundary against code written to get round it. For code you did not write,
  or a model wrote, the boundaries are what it is granted and the `guarded` tools, which wait for a person.
- Taint is not followed through storage: write a model's reply to a file, a database or another service, read it back,
  run it, and it compiles. The same for an agent's saved conversation. Check text read back before you run it.
- Taint follows data, not decisions. Code that decides on outside text and builds text of its own from those decisions
  can copy it, and compiles.
- Programs decide what a number means to them: a number passed to a program that decodes it (`printf` escapes, a shell
  script that turns codes into characters) is allowed as any number is.
- Text a program fetches may not choose a program or code to run through `exec`, `ExecCommand`, or an extern of
  `node:child_process`, `node:vm` or Python's process and eval modules. It may reach any other `extern fn`, a URL, a
  file path, a socket address or a response header without anyone approving it. Writing it to a running program is
  refused only in some shapes (such as the function that started the program writing to it itself): do not rely on that.
- A URL host built across two functions can pass the check. Write the host in the same string as `https://`.
- Only `guarded` tools wait for a person. An unguarded tool with side effects runs whenever a model calls it.
- A robot in `world: mesh` is trusted like hardware on this machine: its readings, events, fault reasons and e-stop
  names are not mesh-tainted, so a program can steer it by what it reports. On a mesh without identities anyone can
  answer for a device id; give the mesh identities (`tin mesh cert`) before driving a real robot across it.
  `mesh.observe` and `mesh.events` give the same data mesh-tainted.
- The mesh is not encrypted, signed or not. A captured signed request can be replayed within 30 s of being sent if the
  receiver restarted in between.

## Testing tin.ad

Test only against your own deployments and account. No load testing, and no access to other people's data.
