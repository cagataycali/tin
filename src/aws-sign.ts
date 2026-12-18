// AWS Signature Version 4 over WebCrypto: no SDK and no Node built-ins, so it runs in a browser,
// a worker or Node. Used by the Bedrock provider when there is no Bedrock API key.
// Spec: https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_sigv-create-signed-request.html

export interface Credentials {
  accessKeyId: string
  secretAccessKey: string
  sessionToken?: string
}

const enc = new TextEncoder()
const hex = (b: ArrayBuffer | Uint8Array): string => Array.from(b instanceof Uint8Array ? b : new Uint8Array(b), (x) => x.toString(16).padStart(2, '0')).join('')
/** WebCrypto needs an ordinary ArrayBuffer. Keep the original byte range and copy only shared inputs. */
function cryptoBytes(data: string | Uint8Array): Uint8Array<ArrayBuffer> {
  if (typeof data === 'string') return enc.encode(data)
  return data.buffer instanceof ArrayBuffer ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data)
}
const sha256 = async (data: string | Uint8Array): Promise<string> => hex(await crypto.subtle.digest('SHA-256', cryptoBytes(data)))
async function hmac(key: Uint8Array | string, data: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey('raw', cryptoBytes(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, enc.encode(data)))
}

/** RFC 3986 encoding, as SigV4 wants it: everything but A-Z a-z 0-9 - _ . ~ */
export const uriEncode = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())

/** `20261115T120000Z` */
export const amzDate = (d: Date): string => d.toISOString().replace(/[:-]|\.\d{3}/g, '')

/**
 * Sign one request. Returns the headers to send: the given ones plus host, x-amz-date,
 * x-amz-content-sha256, x-amz-security-token (when there is a session token) and authorization.
 * Every path segment is encoded again in the canonical request, as for every service but S3.
 */
export async function signV4(
  r: { method: string; url: string; headers: Record<string, string>; body: string },
  c: Credentials,
  scope: { region: string; service: string },
  now: Date = new Date(),
  o: { contentSha256Header?: boolean; payloadHash?: string } = {},
): Promise<Record<string, string>> {
  const u = new URL(r.url)
  const date = amzDate(now)
  const day = date.slice(0, 8)
  const payloadHash = o.payloadHash ?? (await sha256(r.body))
  const headers: Record<string, string> = {}
  for (const [k, v] of Object.entries(r.headers)) headers[k.toLowerCase()] = v
  headers.host = u.host
  headers['x-amz-date'] = date
  if (o.contentSha256Header !== false) headers['x-amz-content-sha256'] = payloadHash
  if (c.sessionToken) headers['x-amz-security-token'] = c.sessionToken
  delete headers.authorization
  const names = Object.keys(headers).sort()
  const canonicalHeaders = names.map((n) => `${n}:${String(headers[n]).trim().replace(/\s+/g, ' ')}\n`).join('')
  const signedHeaders = names.join(';')
  const path = u.pathname.split('/').map((seg) => uriEncode(seg)).join('/') || '/'
  const query = [...u.searchParams].map(([k, v]) => [uriEncode(k), uriEncode(v)]).sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join('&')
  const canonical = [r.method.toUpperCase(), path, query, canonicalHeaders, signedHeaders, payloadHash].join('\n')
  const credScope = `${day}/${scope.region}/${scope.service}/aws4_request`
  const toSign = ['AWS4-HMAC-SHA256', date, credScope, await sha256(canonical)].join('\n')
  const key = await signingKey(c.secretAccessKey, day, scope.region, scope.service)
  const signature = hex(await hmac(key, toSign))
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${c.accessKeyId}/${credScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  return headers
}

/** The SigV4 signing key for one day, region and service. */
export async function signingKey(secret: string, day: string, region: string, service: string): Promise<Uint8Array> {
  let key = await hmac('AWS4' + secret, day)
  key = await hmac(key, region)
  key = await hmac(key, service)
  return hmac(key, 'aws4_request')
}

export { hex as toHex, sha256 as sha256Hex, hmac as hmacBytes }
