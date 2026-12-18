// The words a failed fetch() gives on every host. The native host (src/native/tinhost.c) writes
// the same texts, so a Tin program prints the same thing under `tin run` and natively.
// Browsers hide why a request failed (one TypeError for everything): there it is "network error".

const TLS_UNTRUSTED: Record<string, string> = {
  CERT_HAS_EXPIRED: 'it has expired',
  CERT_NOT_YET_VALID: 'it is not valid yet',
  ERR_TLS_CERT_ALTNAME_INVALID: 'it is for a different host',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'its issuer is not trusted',
  SELF_SIGNED_CERT_IN_CHAIN: 'its issuer is not trusted',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'its issuer is not trusted',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'its issuer is not trusted',
  UNABLE_TO_GET_ISSUER_CERT: 'its issuer is not trusted',
  CERT_UNTRUSTED: 'its issuer is not trusted',
}

/** The Err text for fetch(url) failing with `e` (what fetch() threw). */
export function fetchErrorText(url: string, e: any): string {
  let u: URL | undefined
  try {
    u = new URL(url)
  } catch {
    return `invalid URL '${url}'`
  }
  const host = u.hostname.replace(/^\[(.*)\]$/, '$1')
  const port = u.port || (u.protocol === 'https:' ? '443' : '80')
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return `unsupported URL scheme in '${url}' (only http and https)`
  const cause = e?.cause ?? e
  const code: string | undefined = cause?.code
  const msg: string = cause?.message ?? String(cause)
  if (msg === 'bad port') return `port ${port} is blocked for fetch (${url})`
  if (code === 'ECONNREFUSED') return `connection refused by ${host}:${port}`
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_NONAME') return `cannot resolve host '${host}'`
  if (code && TLS_UNTRUSTED[code]) return `TLS certificate for ${host} is not trusted: ${TLS_UNTRUSTED[code]}`
  if (code?.startsWith('ERR_SSL') || code?.startsWith('ERR_TLS')) return `TLS handshake with ${host} failed`
  if (code === 'ECONNRESET' || code === 'UND_ERR_SOCKET') return `${host} closed the connection before answering`
  if (e?.name === 'TypeError' && /Failed to fetch|NetworkError|Load failed/.test(e?.message ?? '')) return `network error reaching ${host}`
  return msg
}

/** The Err text for a TCP/UDP socket error (std tcpConnect, tcpListen, reads and writes); tinhost.c writes the same. */
export function socketErrorText(host: string, port: number, e: any): string {
  const code: string | undefined = e?.code
  if (code === 'ECONNREFUSED') return `connection refused by ${host}:${port}`
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_NONAME') return `cannot resolve host '${host}'`
  if (code === 'EADDRINUSE') return `port ${port} is already in use`
  if (code === 'EACCES') return `not allowed to listen on port ${port}`
  if (code === 'ECONNRESET') return `${host}:${port} reset the connection`
  if (code === 'EPIPE') return `${host}:${port} closed the connection`
  if (code === 'ETIMEDOUT') return `timed out`
  return e?.message ?? String(e)
}
