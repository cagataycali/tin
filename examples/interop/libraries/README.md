# npm and PyPI libraries from Tin

| file | what | setup (once, in this folder) |
|---|---|---|
| `npm.tin` | `change-case` from npm | `npm install` |
| `pypi.tin` | `humanize` from PyPI | `python3 -m venv .venv && .venv/bin/pip install -r requirements.txt` |
| `agent.tin` | an agent that may call a library only with approval | `npm install`, then `tin caps agent.tin` |

Run without the setup and the program stops before `main` with the command to run.
`tin caps` lists each library function a program reaches (`outside code:`); all of it is the
capability `js`, which a free tool fn cannot reach. MCP servers work the same way: see `../../mcp/`.
Needs Node 24 or newer (WebAssembly JSPI).
