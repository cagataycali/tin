// tin.ad sign-in: GitHub identity → a tin.ad session token. Used by `tin login` (device flow) and the web sign-in.
//
// Decisions:
// - The server runs the GitHub device flow for the CLI (POST /v1/auth/device, then /v1/auth/device/token), so the
//   GitHub token never reaches the user's machine. The CLI only ever holds a tin.ad session token (`tin_st_…`).
// - Every GitHub token is checked with POST /applications/{client_id}/token (client id + secret, server-side only):
//   that proves it was issued to the tin.ad OAuth App, and names the user. Then the token is dropped: tin.ad only needs
//   to know who you are, so it stores no GitHub token anywhere (it asks for no scopes, so the token reads public data
//   only). It is NOT revoked: measured live, revoking every token removes the authorization, so each later sign-in
//   asked to authorize again and GitHub e-mailed "a third-party OAuth application was authorized" every time.
//   GitHub keeps at most 10 tokens per user, app and scope and revokes the oldest itself.
// - Owners are `gh:<numeric GitHub id>`, not the login: a renamed or re-registered login can't take deployments.
// - Sessions: 32 random bytes, only the SHA-256 is stored, 90 days. API calls send `authorization: Bearer tin_st_…`.
//   The web sign-in sets the same kind of token as a host-only cookie on api.tin.ad (HttpOnly, Secure,
//   SameSite=Lax), so no `<name>.tin.ad` tenant ever sees it, and only api.tin.ad (the console, /me, /auth/logout) reads it.
// - The GitHub calls are behind `GitHub` so tests (and CI) run the whole flow against a fake; the live client is
//   githubClient() with the Worker secret GITHUB_CLIENT_SECRET.

export const GITHUB_CLIENT_ID = 'Ov23lie0AfuXo65F8hyA'
export const CALLBACK_URL = 'https://api.tin.ad/auth/github/callback'
export const SESSION_TTL_MS = 90 * 86400_000

export interface GitHubUser { id: number; login: string }
export type DeviceStart = { device_code: string; user_code: string; verification_uri: string; expires_in: number; interval: number }
/** A GitHub token response: a token, or an OAuth error such as authorization_pending / slow_down / expired_token / access_denied. */
export type TokenResult = { access_token: string } | { error: string; interval?: number }

export interface GitHub {
  deviceStart(): Promise<DeviceStart>
  devicePoll(deviceCode: string): Promise<TokenResult>
  exchangeCode(code: string): Promise<TokenResult>
  /** The user a token belongs to, or null when GitHub says it is not a token of this OAuth App. */
  check(token: string): Promise<GitHubUser | null>
  revoke(token: string): Promise<void>
}

export interface Session {
  owner: string; login: string; createdAt: number; expiresAt: number
  /** how it was made: `tin login` (cli), the web sign-in (web), or a CI token made in the console (ci). Absent = cli (older rows). */
  kind?: 'cli' | 'web' | 'ci'
  /** CI tokens: a name the owner chose, 'read' (GET only) or 'deploy' (also deploy, secrets, rm), and the deployments it may touch (null = all) */
  label?: string
  scope?: 'read' | 'deploy'
  names?: string[] | null
  lastSeen?: number
}

/** The live GitHub client. The secret stays in this Worker; nothing here logs it. */
export function githubClient(secret: string, clientId = GITHUB_CLIENT_ID, f: typeof fetch = fetch): GitHub {
  const ua = { 'user-agent': 'tin.ad', accept: 'application/json' }
  const form = (url: string, body: Record<string, string>) =>
    f(url, { method: 'POST', headers: { ...ua, 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) }).then((r) => r.json() as Promise<any>)
  const basic = `Basic ${btoa(`${clientId}:${secret}`)}`
  const app = (method: string, token: string) =>
    f(`https://api.github.com/applications/${clientId}/token`, { method, headers: { ...ua, accept: 'application/vnd.github+json', authorization: basic, 'content-type': 'application/json', 'x-github-api-version': '2022-11-28' }, body: JSON.stringify({ access_token: token }) })
  return {
    deviceStart: () => form('https://github.com/login/device/code', { client_id: clientId, scope: '' }),
    devicePoll: (device_code) => form('https://github.com/login/oauth/access_token', { client_id: clientId, device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }),
    exchangeCode: (code) => form('https://github.com/login/oauth/access_token', { client_id: clientId, client_secret: secret, code, redirect_uri: CALLBACK_URL }),
    async check(token) {
      const r = await app('POST', token)
      if (r.status !== 200) return null
      const b = await r.json() as any
      return b?.user && typeof b.user.id === 'number' ? { id: b.user.id, login: String(b.user.login) } : null
    },
    async revoke(token) { await app('DELETE', token) },
  }
}

function b64u(bytes: Uint8Array): string {
  let s = ''
  for (const b of bytes) s += String.fromCharCode(b)
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}
export const newSessionToken = () => `tin_st_${b64u(crypto.getRandomValues(new Uint8Array(32)))}`
export const newState = () => b64u(crypto.getRandomValues(new Uint8Array(24)))
export const SESSION_RE = /^tin_st_[A-Za-z0-9_-]{43}$/
/** CI tokens (console → Account): bearer only, never a cookie. */
export const CI_RE = /^tin_ci_[A-Za-z0-9_-]{43}$/
export const newCiToken = () => `tin_ci_${b64u(crypto.getRandomValues(new Uint8Array(32)))}`

/** The tin.ad session token in `authorization: Bearer …`, or null. */
export function bearerSession(req: Request): string | null {
  const m = /^Bearer (\S+)$/.exec(req.headers.get('authorization') ?? '')
  return m && (SESSION_RE.test(m[1]) || CI_RE.test(m[1])) ? m[1] : null
}

export function cookie(req: Request, name: string): string | null {
  for (const part of (req.headers.get('cookie') ?? '').split(/;\s*/)) {
    const i = part.indexOf('=')
    if (i > 0 && part.slice(0, i) === name) return part.slice(i + 1)
  }
  return null
}

export const ownerOf = (u: GitHubUser) => `gh:${u.id}`

/** Turn a GitHub token into a tin.ad identity: check it belongs to this app. The token is then dropped, never stored.
 *  A token GitHub does not confirm for this app is revoked (it is not ours to keep alive). */
export async function identify(gh: GitHub, token: string): Promise<GitHubUser | null> {
  const user = await gh.check(token)
  if (!user) { try { await gh.revoke(token) } catch {} }
  return user
}
