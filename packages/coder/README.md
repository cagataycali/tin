# @tin/coder

A coding agent for the folder you run it in: files, a shell and memories, on a model on your machine.

```
import "@tin/coder"

fn main() { coder.run() }
```

## Run it

Until it is on tin.ad, the template carries the same code:

```sh
tin new coder --template coder
tin model pull                      # once, about 1.75 GB (Apple silicon, needs uv)
cd ~/project && tin run ~/coder/main.tin
```

From a checkout of Tin it is also a folder dependency: `tin add <tin>/packages/coder --name coder`, then
`import "coder"`.

Once published: `tin add @tin/coder` and the three lines above.

## Tools

| tool | asks first | does |
|---|---|---|
| `listFiles`, `readText` | no | look inside the project |
| `createFile`, `editFile` | yes | make a new file; replace text that appears once |
| `shell` | yes | run one command with `/bin/sh`, 60 s limit, empty stdin |
| `memoryList`, `memoryRead` | no | look at memories |
| `memoryCreate`, `memoryUpdate`, `memoryDelete` | yes | change memories |

Ctrl-C while the model works stops the turn; at a prompt it quits. Ctrl-D ends the session.
`TIN_MODEL=tin:4b` picks a bigger model. `TIN_CODER_MEMORY` moves the memory folder (inside the project).

## What is and is not protected

- File tools and memories refuse absolute paths, `..` and anything behind a symbolic link.
- Memories are `.tin-coder/memory/<name>.md`; a name is 1 to 64 of `a-z 0-9 - _`. They are read into the
  instructions at the start of a session, so read the ones that come with a repository you did not write.
- **An approved shell command is not confined.** It can do anything you can. Read it before you type `y`.
  `--yes` and `TIN_APPROVE` remove the question.
- Files are read without asking, `.env` included. With a cloud model in `TIN_MODEL`, what is read is sent there.
- A small model can report success for a call you refused. The program prints its own
  `refused or failed` line; trust that, and the files.

## Tests

`tin test packages/coder` (mock model, nothing approved) and `tests/coder.test.ts` (scripted model, real files).
