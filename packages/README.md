# @tin/* packages

The packages published to [tin.ad/pkg](https://tin.ad/pkg) under the `@tin` scope come from this folder:
`cd packages/<name> && tin publish`. Each is plain Tin source; see [Share your code](https://tin.ad/docs/learn/share/).

"Caps" is what the package's code can reach. The registry computes it from the code at publish time, and
`tests/packages.test.ts` checks it against each tin.toml's `# caps:` line. That test also runs every package's
tests and type-checks the example in every README. "Ready" packages pass those checks and are not published yet.
Each README says what was checked against a real service or an outside implementation, and what was not.

| package | version | caps | status | what it is |
|---|---|---|---|---|
| [`@tin/args`](args/) | 0.1.0 | env | ready | Command-line arguments: --flags, --key value, --key=value, -x, positionals, -- and generated help. |
| [`@tin/cache`](cache/) | 0.1.0 | clock | ready | An in-memory LRU cache with optional time-to-live per entry. |
| [`@tin/chunk`](chunk/) | 0.1.0 | none | ready | Split documents into pieces for search and retrieval: at paragraphs, lines, sentences or words, with overlap; Markdown by headings. |
| [`@tin/coder`](coder/) | 0.1.0 | env, fs.read, fs.write, input, model, output, proc | ready | A coding agent: files, a shell and memories on the local Tin model; every change waits for a yes. |
| [`@tin/control`](control/) | 0.1.0 | none | ready | Control loops for robots: PID with output limits and anti-windup, low-pass, moving average and Kalman filters, a rate limit. |
| [`@tin/cron`](cron/) | 0.1.0 | clock | ready | Cron expressions: parse 5-field schedules (lists, ranges, steps, names, @daily), test a time, find the next runs, run a job on schedule. |
| [`@tin/csv`](csv/) | 0.1.0 | none | ready | CSV records as maps and JSON, typed columns, filtering, other separators (TSV, ;), on top of std/csv. |
| [`@tin/dates`](dates/) | 0.1.0 | none | ready | Dates for people: relative times (3 minutes ago), month and weekday names, ISO weeks, business days, more input formats. |
| [`@tin/diff`](diff/) | 0.1.0 | none | ready | Unified line diffs (as diff -u and git write them) and applying them, refusing a patch that does not match. |
| [`@tin/discord`](discord/) | 0.1.0 | net.fetch | ready | Discord: send messages and embeds through a webhook, with mentions turned off by default. |
| [`@tin/email`](email/) | 0.1.0 | clock, net.connect, net.fetch, random | ready | Email: build RFC 5322 messages (UTF-8 subjects, text + HTML), check addresses, send over SMTP (local relay) or the Resend API. |
| [`@tin/env`](env/) | 0.1.0 | env | ready | Typed environment variables (string, int, bool, list, required) and .env file parsing. |
| [`@tin/files`](files/) | 0.1.0 | (computed on publish) | published | File tools for agents: read and list freely, write only after a person approves. |
| [`@tin/forms`](forms/) | 0.1.0 | none | ready | URL-encoded forms, multipart/form-data uploads, safe file names and CORS headers for web servers. |
| [`@tin/html`](html/) | 0.1.0 | none | ready | HTML templating: {{name}} with escaping, {{#each}} and {{#if}} sections, {{{raw}}}, on JSON data. |
| [`@tin/http`](http/) | 0.1.0 | net.fetch | ready | An HTTP client: a base URL and default headers, query strings, JSON bodies, errors for non-2xx with the body. |
| [`@tin/i18n`](i18n/) | 0.1.0 | none | ready | Translations: message catalogs per locale with fallback, {name} placeholders, plural forms (one/other, CLDR rules for common languages). |
| [`@tin/image`](image/) | 0.1.0 | none | ready | Image basics in pure Tin: format and size from the header (PNG, JPEG, GIF, WebP, BMP), an RGBA canvas, and PNG / BMP output. |
| [`@tin/jsonschema`](jsonschema/) | 0.1.0 | none | ready | Validate JSON against a JSON Schema (the common draft 2020-12 keywords), with every error and its path. |
| [`@tin/jwt`](jwt/) | 0.1.0 | clock | ready | JSON Web Tokens with HS256: sign, verify (signature, exp, nbf), decode. |
| [`@tin/log`](log/) | 0.1.0 | clock, output | ready | Structured logging: levels, key/value fields, text or JSON lines on stderr. |
| [`@tin/markdown`](markdown/) | 0.1.0 | none | ready | Markdown to HTML (headings, paragraphs, lists, code blocks, quotes, emphasis, code, links, images), safe by default: raw HTML is escaped. |
| [`@tin/mesh-kit`](mesh-kit/) | 0.1.0 | (computed on publish) | published | Mesh helpers: find a peer by name or tool, ask the first one that answers. |
| [`@tin/metrics`](metrics/) | 0.1.0 | none | ready | Counters, gauges and histograms in the Prometheus text format, for a /metrics route. |
| [`@tin/openapi`](openapi/) | 0.1.0 | none | ready | Generate a typed-enough Tin client from an OpenAPI 3 spec: one fn per operation with path, query and JSON body parameters. |
| [`@tin/pathfind`](pathfind/) | 0.1.0 | none | ready | The shortest path on a grid (A*) and a priority queue, for planners and schedulers. |
| [`@tin/postgres`](postgres/) | 0.1.0 | net.connect, random | ready | A PostgreSQL client (wire protocol v3 over TCP): SCRAM-SHA-256 login, parameterized queries ($1, $2), rows by column name. |
| [`@tin/ratelimit`](ratelimit/) | 0.1.0 | clock | ready | Rate limiting: a token bucket and a sliding-window counter, per key. |
| [`@tin/redis`](redis/) | 0.1.0 | net.connect | ready | A Redis client (RESP2 over TCP): any command, plus get/set/incr/del/expire, lists, hashes and pipelines. |
| [`@tin/retry`](retry/) | 0.1.0 | clock, random | ready | Retry a fallible call with exponential backoff and jitter; deadlines. |
| [`@tin/s3`](s3/) | 0.1.0 | clock, net.fetch | ready | S3 and S3-compatible storage (R2, MinIO): AWS Signature V4, get/put/delete/list objects, presigned URLs. |
| [`@tin/slack`](slack/) | 0.1.0 | clock, net.fetch | ready | Slack: post to an incoming webhook or chat.postMessage (text and blocks), and verify Slack request signatures. |
| [`@tin/spatial`](spatial/) | 0.1.0 | none | ready | 3D math for robots: vectors, quaternions, Euler angles, slerp and rigid transforms; atan2. |
| [`@tin/sqlkit`](sqlkit/) | 0.1.0 | db, fs.write | ready | Helpers on std/sqlite: numbered migrations, transactions, a key/value table, counting and existence checks. |
| [`@tin/stats`](stats/) | 0.1.0 | none | ready | Mean, median, quantiles, variance, a summary, a least-squares line and a histogram. |
| [`@tin/stripe`](stripe/) | 0.1.0 | clock, net.fetch | ready | Stripe: form-encoded API calls (customers, payment intents, checkout sessions, any path), idempotency keys, webhook signature verification. |
| [`@tin/testing`](testing/) | 0.1.0 | none | ready | Test helpers: approximate float equality, contains/matches assertions with clear messages, table-driven cases, fake clocks. |
| [`@tin/text`](text/) | 1.0.0 | (computed on publish) | published | Small, pure text helpers: words, slugs, truncation, title case. |
| [`@tin/toml`](toml/) | 0.1.0 | none | ready | TOML config: dotted-path typed getters, defaults merged under a file, on top of std/toml. |
| [`@tin/uuid`](uuid/) | 0.1.0 | clock, random | ready | UUIDs: random v4, time-ordered v7, parse and validate. |
| [`@tin/vectors`](vectors/) | 0.1.0 | none | ready | A small vector index for retrieval: cosine similarity, top-k search, saved as JSON. |
| [`@tin/web`](web/) | 0.1.0 | (computed on publish) | published | Web tools for agents: fetch a page (after a person approves), read JSON from a URL. |
| [`@tin/ws`](ws/) | 0.1.0 | clock, net.fetch | ready | WebSocket client helpers: JSON messages, request/response by id, and a listen loop that reconnects with backoff. |
| [`@tin/xml`](xml/) | 0.1.0 | none | ready | Read and write XML (feeds, sitemaps, URDF): elements, attributes, text, CDATA; no DTD entities, no external fetch. |
| [`@tin/yaml`](yaml/) | 0.1.0 | none | ready | YAML for config files: block maps and lists, scalars, quotes, | and > blocks, flow [a, b] / {a: 1}, comments; to and from Json. |
