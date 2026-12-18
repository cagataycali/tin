# Gallery

Real programs, one file each. Every one runs offline in `npm test` (tests/gallery.test.ts) and its
output is checked against `tests/expected/gallery-<name>.out`: agents use the built-in `mock` model or
replay a recorded tape, servers get the requests in `<name>.requests` (with headers; test-only secrets in `<name>.env`),
WebSocket servers are driven by `<name>.script`, programs that call the web get the answers in `<name>.http`,
`.mesh` programs run on an in-memory mesh, and robots run in simulation.
Change the model name (or drop the `--replay` line) to run them for real.

Run one: `tin run examples/gallery/01-csv-chart.tin` · a server: `tin serve examples/gallery/02-slack-bot.serve.tin`

| Program | What it is |
| --- | --- |
| [01-csv-chart](./01-csv-chart.tin) | CSV to a terminal bar chart and an SVG |
| [02-slack-bot](./02-slack-bot.serve.tin) | Slack Events API endpoint answered by an agent with an on-call tool |
| [03-robot-pick](./03-robot-pick.tin) | Franka Panda pick and place by inverse kinematics, in simulation, with the error at each stop |
| [04-rag-agent](./04-rag-agent.tin) | Retrieval-augmented agent: TF-IDF search over a handbook as a tool |
| [05-websocket-chat](./05-websocket-chat.ws.tin) | WebSocket chat rooms with nicks, /me, and HTTP announcements |
| [06-cron-agent](./06-cron-agent.tin) | Cron schedule parser and next-run times driving a digest agent |
| [07-catalog-api](./07-catalog-api.serve.tin) | Typed JSON REST API: paging, filters, lookups, search, clear errors |
| [08-discord-alerts](./08-discord-alerts.tin) | Failed CI runs summarised by an agent and posted to a Discord webhook, waiting out 429s |
| [09-sensor-mesh](./09-sensor-mesh.mesh.tin) | Room sensors publish on the mesh; a monitor averages them and raises alerts |
| [10-voice-concierge](./10-voice-concierge.tin) | Voice agent concierge that books tables and checks the weather through tools |
| [11-log-analyzer](./11-log-analyzer.tin) | Access-log report with std/regex: status classes, slowest requests, 5xx by client |
| [12-notes-sqlite](./12-notes-sqlite.tin) | Notes in SQLite with typed rows, search and a GROUP BY; input is always a bound value |
| [13-todo-cli](./13-todo-cli.tin) | Interactive todo prompt: add, done, list, undo, quit |
| [14-weather-cli](./14-weather-cli.tin) | Open-Meteo forecasts read into Tin types, with an error naming the bad field |
| [15-invoice-extractor](./15-invoice-extractor.tin) | Claude reads an invoice email into a typed Invoice; the program checks the total (recorded tape) |
| [16-deploy-agent](./16-deploy-agent.tin) | Release agent whose deploy tool needs a person's approval |
| [17-agent-team](./17-agent-team.tin) | Support triage lead delegating to specialist agents, tickets handled concurrently |
| [18-login-server](./18-login-server.serve.tin) | Login with PBKDF2 password hashes and HMAC-signed session tokens |
| [19-expense-report](./19-expense-report.tin) | Bank CSV read with fromCsv into a type; totals per category and month |
| [20-config-check](./20-config-check.tin) | Service TOML config read with fromToml and checked for outage-causing mistakes |
| [21-github-triage](./21-github-triage.tin) | Agent labels open GitHub issues with a typed reply and adds the labels through the REST API |
| [22-robot-wave](./22-robot-wave.tin) | SO-101 wave policy under a software joint limit, recorded and verified tick by tick |
| [23-rate-limiter](./23-rate-limiter.tin) | Token bucket per API key and a sliding window, on a simulated clock |
| [24-markdown-to-html](./24-markdown-to-html.tin) | Markdown to escaped HTML: headings, lists, code, bold, safe links only |
| [25-code-review-agent](./25-code-review-agent.tin) | Claude reviews a diff into typed comments; a blocking one fails CI (recorded tape) |
| [26-data-agent](./26-data-agent.tin) | Claude writes and runs a sandboxed Tin program over the sales tools (code: true, recorded tape) |
| [27-mcp-server](./27-mcp-server.tools.tin) | Tool fns served over MCP; the test prints the schemas a client sees |
| [28-uptime-checker](./28-uptime-checker.tin) | Concurrent health probes with deadlines and a status board |
| [29-traced-checkout](./29-traced-checkout.tin) | OpenTelemetry spans around checkout steps and an agent's model and tool calls |
| [30-worker-pool](./30-worker-pool.tin) | Jobs over 4 workers with spawn/await; a slow job is stopped by its deadline |
| [31-mesh-helpers](./31-mesh-helpers.mesh.tin) | A translator served on the mesh and asked by name; refusals arrive as Err |
| [32-jsonl-etl](./32-jsonl-etl.tin) | JSONL events validated into a type, aggregated per user, written back as JSONL |
| [33-chat-cli](./33-chat-cli.tin) | Terminal chat that remembers, with /reset and a notes tool (recorded tape) |
| [34-inventory-orders](./34-inventory-orders.tin) | Orders and restocks on SQLite; overselling refused by one atomic UPDATE |
| [35-webhook-relay](./35-webhook-relay.serve.tin) | Signed GitHub webhooks turned into one-line Slack posts |
| [36-bank-transfers](./36-bank-transfers.tin) | Transfers with one typed error enum, integer cents, balances untouched on failure |
| [37-text-adventure](./37-text-adventure.tin) | Rooms, items and a locked door as data; a command parser and a game loop |
| [38-hello-server](./38-hello-server.serve.tin) | The smallest useful HTTP service: text, a path parameter, JSON health, a helpful 404 |
| [39-money-module](./39-money-module.tin) | A program in two files: a Money type in lib/money.tin, exact bill splitting |
| [40-robot-workspace](./40-robot-workspace.tin) | Which points a Franka Panda can reach at table height, by inverse kinematics |
| [41-line-diff](./41-line-diff.tin) | Line diff by longest common subsequence, as review tools show it |
| [42-meeting-slots](./42-meeting-slots.tin) | Free slots of 30+ minutes that suit three people's calendars |
| [43-order-lifecycle](./43-order-lifecycle.tin) | Order states and events as enums; impossible transitions refused with the reason |
| [44-feature-flags](./44-feature-flags.serve.tin) | Flag service with stable hashed percentage rollouts and allow lists |
| [45-ab-test](./45-ab-test.tin) | A/B readout: lift, 95% interval and a two-proportion z-test |
| [46-anomaly-detector](./46-anomaly-detector.tin) | Rolling 3-sigma anomalies in a latency stream; 3 in a row is an incident |
| [47-robot-agent](./47-robot-agent.tin) | Claude drives an SO-101 toward a goal through the safety gate; refusals explained (recorded tape) |
| [48-support-drafter](./48-support-drafter.tin) | Claude drafts typed support replies; program rules decide what needs a person (recorded tape) |
| [49-dependency-order](./49-dependency-order.tin) | Build order by topological sort, parallel levels, cycles reported |
| [50-lru-cache](./50-lru-cache.tin) | LRU cache with TTL and hit/miss counts in front of a slow lookup |
