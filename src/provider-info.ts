// What each model provider is called, needs and reads: one table, used by the reference page,
// the README and the CLI docs, so they cannot disagree. Tests check it against PROVIDER_ENV.

export interface ProviderInfo {
  /** The prefix in `model: "<prefix>:<model>"`; '' for bare Claude names. */
  prefix: string
  label: string
  example: string
  /** The API it speaks. */
  api: string
  /** Environment variables, the key first. */
  env: string[]
  /** Runs on your machine; no key needed. */
  local?: boolean
  /** Whether a web page can call it directly, as far as Tin knows. */
  browser: string
  source: string
}

export const providerInfo: ProviderInfo[] = [
  { prefix: 'tin', label: 'Tin model on this machine (the default)', example: 'tin', api: 'Chat Completions to a local MLX server that tin starts on demand (Apple silicon)', env: ['TIN_LOCAL_URL', 'TIN_LOCAL_MODEL', 'HF_TOKEN'], local: true, browser: 'yes, if the local server is running (mlx_lm.server allows any origin)', source: 'src/local-model.ts, src/local-model-node.ts' },
  { prefix: 'anthropic', label: 'Anthropic', example: 'claude-opus-5-5', api: 'Messages (SDK in the CLI, fetch in the browser)', env: ['ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL'], browser: 'yes (sends the direct-browser-access header)', source: 'src/providers.ts, src/fetch-provider.ts' },
  { prefix: 'openai', label: 'OpenAI, or any OpenAI-compatible server', example: 'openai:gpt-6.3-astra', api: 'Responses (stateless, store: false) on api.openai.com: images, PDFs, audio, and video uploaded once through the Files API; Chat Completions on any other OPENAI_BASE_URL; OPENAI_API=chat|responses picks one', env: ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_HEADERS', 'OPENAI_API'], browser: "depends on the endpoint's CORS policy", source: 'src/openai-provider.ts' },
  { prefix: 'openai-responses', label: 'OpenAI Responses API on any base URL', example: 'openai-responses:gpt-5.4-mini', api: 'Responses (stateless, store: false), whatever OPENAI_BASE_URL is', env: ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_HEADERS'], browser: "depends on the endpoint's CORS policy", source: 'src/openai-responses.ts' },
  { prefix: 'gemini', label: 'Google Gemini', example: 'gemini:gemini-3.8-flash', api: 'generateContent (streamed)', env: ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_BASE_URL'], browser: "depends on the API's CORS policy", source: 'src/gemini-provider.ts' },
  { prefix: 'vertex', label: 'Gemini on Vertex AI', example: 'vertex:gemini-3.5-flash', api: 'generateContent (streamed)', env: ['VERTEX_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_OAUTH_ACCESS_TOKEN', 'VERTEX_BASE_URL'], browser: "depends on the API's CORS policy", source: 'src/gemini-provider.ts' },
  { prefix: 'mistral', label: 'Mistral', example: 'mistral:mistral-large-latest', api: 'Chat Completions (Mistral dialect)', env: ['MISTRAL_API_KEY', 'MISTRAL_BASE_URL'], browser: "depends on the API's CORS policy", source: 'src/mistral-provider.ts' },
  { prefix: 'ollama', label: 'Ollama', example: 'ollama:llama3.2', api: 'native /api/chat', env: ['OLLAMA_HOST', 'OLLAMA_API_KEY'], local: true, browser: 'if OLLAMA_ORIGINS allows the page', source: 'src/ollama-provider.ts' },
  { prefix: 'cosmos', label: 'NVIDIA Cosmos 3 world model (Reasoner)', example: 'cosmos:edge-reasoner', api: 'Chat Completions to a vLLM server (text, image and video in; text out; tools); NVIDIA sampling defaults', env: ['COSMOS_BASE_URL', 'COSMOS_API_KEY', 'TIN_THINKING'], local: true, browser: 'if the server allows the page', source: 'src/cosmos-provider.ts' },
  { prefix: 'llamacpp', label: 'llama.cpp server', example: 'llamacpp:default', api: 'llama-server /v1/chat/completions', env: ['LLAMACPP_BASE_URL', 'LLAMACPP_API_KEY'], local: true, browser: 'if the server allows the page', source: 'src/llamacpp-provider.ts' },
  { prefix: 'llamaapi', label: 'Llama API', example: 'llamaapi:Llama-4-Maverick-17B-128E-Instruct-FP8', api: 'native event stream', env: ['LLAMA_API_KEY', 'LLAMA_API_BASE_URL'], browser: "depends on the API's CORS policy", source: 'src/llamaapi-provider.ts' },
  { prefix: 'litellm', label: 'LiteLLM proxy', example: 'litellm:anthropic/claude-opus-5-5', api: 'Chat Completions, routed by the proxy', env: ['LITELLM_BASE_URL', 'LITELLM_API_KEY'], local: true, browser: "if the proxy's CORS settings allow the page", source: 'src/litellm-provider.ts' },
  { prefix: 'writer', label: 'Writer', example: 'writer:palmyra-x5', api: 'Chat Completions', env: ['WRITER_API_KEY', 'WRITER_BASE_URL'], browser: "depends on the API's CORS policy", source: 'src/writer-provider.ts' },
  { prefix: 'vercel', label: 'Vercel AI Gateway', example: 'vercel:anthropic/claude-opus-5-5', api: 'Chat Completions via the gateway', env: ['AI_GATEWAY_API_KEY', 'VERCEL_OIDC_TOKEN', 'AI_GATEWAY_BASE_URL'], browser: "depends on the gateway's CORS policy", source: 'src/vercel-provider.ts' },
  { prefix: 'bedrock', label: 'Amazon Bedrock', example: 'bedrock:us.anthropic.claude-haiku-4-5-20251001-v1:0', api: 'ConverseStream (binary event stream), Bearer API key or SigV4', env: ['AWS_BEARER_TOKEN_BEDROCK', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_REGION', 'AWS_DEFAULT_REGION', 'BEDROCK_BASE_URL'], browser: 'yes with a Bedrock API key (the runtime endpoint allows any origin, checked 2026-11-16); access keys work too, but keep long-lived keys out of web pages', source: 'src/bedrock-provider.ts, src/event-stream.ts, src/aws-sign.ts' },
  { prefix: 'bedrock-anthropic', label: 'Claude on Bedrock (Messages API)', example: 'bedrock-anthropic:us.anthropic.claude-haiku-4-5-20251001-v1:0', api: 'Anthropic Messages API over InvokeModelWithResponseStream (anthropic_version bedrock-2023-05-31, betas in the body): every agent option, thinking blocks + signatures as the Messages API returns them', env: ['AWS_BEARER_TOKEN_BEDROCK', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_REGION', 'AWS_DEFAULT_REGION', 'BEDROCK_BASE_URL'], browser: 'as bedrock:', source: 'std/models/bedrock.tin (bedrockMessagesChat), std/models/anthropic.tin' },
]

/** Speech-to-speech models, for a `voice agent` (src/voice-models.ts). */
export const voiceProviderInfo: { label: string; example: string; env: string[]; note: string }[] = [
  { label: 'OpenAI Realtime', example: 'openai-realtime:gpt-realtime-2.1', env: ['OPENAI_API_KEY'], note: 'CLI and browser; live-tested 2026-11-19 (gpt-realtime-2.1, -mini: text, tools, mic audio) and 2026-12-11 (pictures with s.see, effort)' },
  { label: 'Gemini Live', example: 'gemini-live:gemini-3.8-live', env: ['GEMINI_API_KEY'], note: 'CLI and browser; live on gemini-3.8-live and gemini-2.5-flash-native-audio-latest (scripts/gemini-voice-live.mjs)' },
  { label: 'Amazon Nova Sonic (Bedrock)', example: 'bedrock-sonic:amazon.nova-sonic-v1:0', env: ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY'], note: 'CLI only: an HTTP/2 two-way stream' },
]

/** The table as Markdown, for the README. */
export function providerMarkdown(): string {
  const rows = providerInfo.map((p) => `| ${p.label} | \`model: "${p.example}"\` | ${p.local ? 'runs locally; ' : ''}${p.env.map((e) => `\`${e}\``).join(', ')} |`)
  const voice = voiceProviderInfo.map((p) => `| ${p.label}: talking agent | \`voice agent … { model: "${p.example}" }\` | ${p.env.map((e) => `\`${e}\``).join(', ')} (${p.note}) |`)
  return ['| Provider | Name it | Set |', '|---|---|---|', '| offline stand-in | `model: "mock"` | nothing |', ...rows, ...voice].join('\n')
}
