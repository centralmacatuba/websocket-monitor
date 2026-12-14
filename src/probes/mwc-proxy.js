import WebSocket from 'ws'
import { probeMinecraftOverWebSocket } from './minecraft-java.js'

const MAX_JSON_RESPONSE_BYTES = 64 * 1024

function validateTarget(host, port) {
  if (typeof host !== 'string' || !host.trim() || /[\r\n\0]/.test(host)) throw new Error('Invalid MWC target host')
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid MWC target port')
}

function isLoopbackHostname(hostname) {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]'
}

/**
 * The connect API issues a tunnel token that is then carried by the
 * WebSocket, so the base URL must be encrypted (https:/wss:). Plain
 * http:/ws: is accepted only for loopback, mirroring local test setups.
 */
export function assertMwcProxyBaseUrl(base) {
  const parsed = base instanceof URL ? base : new URL(base)
  const encrypted = parsed.protocol === 'https:' || parsed.protocol === 'wss:'
  const loopbackPlain = (parsed.protocol === 'http:' || parsed.protocol === 'ws:') && isLoopbackHostname(parsed.hostname)
  if ((!encrypted && !loopbackPlain) || !parsed.hostname || parsed.username || parsed.password || parsed.hash) {
    throw new Error('Invalid MWC proxy base URL: https/wss is required outside loopback')
  }
  return parsed
}

/** Read a JSON response body with a hard size cap before parsing it. */
async function readJsonLimited(response) {
  const declaredLength = Number(response.headers?.get?.('content-length'))
  if (Number.isFinite(declaredLength) && declaredLength > MAX_JSON_RESPONSE_BYTES) {
    throw new Error('MWC proxy response exceeded the size limit')
  }
  let text
  if (response.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks = []
    let total = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_JSON_RESPONSE_BYTES) {
        try { await reader.cancel() } catch {}
        throw new Error('MWC proxy response exceeded the size limit')
      }
      chunks.push(Buffer.from(value))
    }
    text = Buffer.concat(chunks).toString('utf8')
  } else {
    text = await response.text()
    if (Buffer.byteLength(text, 'utf8') > MAX_JSON_RESPONSE_BYTES) {
      throw new Error('MWC proxy response exceeded the size limit')
    }
  }
  try {
    return JSON.parse(text)
  } catch {
    throw new Error('MWC proxy response was not valid JSON')
  }
}

/** Exercise MWC's connect API and carry a real Java SLP exchange through its tokenized WS tunnel. */
export async function checkMwcProxy(baseUrl, {
  targetHost,
  targetPort = 25565,
  urlRoot = '/api/vm/net',
  protocolVersion = 767,
  timeoutMs = 12_000,
  fetchImpl = fetch,
  WebSocketClass = WebSocket,
} = {}) {
  const base = assertMwcProxyBaseUrl(baseUrl)
  validateTarget(targetHost, targetPort)
  if (typeof urlRoot !== 'string' || !urlRoot.startsWith('/') || urlRoot.includes('..') || urlRoot.includes('?') || urlRoot.includes('#')) {
    throw new Error('Invalid MWC proxy URL root')
  }
  const root = urlRoot.replace(/\/$/, '')
  const httpBase = new URL(base.toString())
  httpBase.protocol = base.protocol === 'wss:' ? 'https:' : base.protocol === 'ws:' ? 'http:' : base.protocol
  httpBase.pathname = `${httpBase.pathname.replace(/\/$/, '')}${root}/connect`
  httpBase.search = ''
  const startedAt = Date.now()
  const signal = AbortSignal.timeout(timeoutMs)

  const infoResponse = await fetchImpl(httpBase, { method: 'GET', signal, headers: { Accept: 'application/json' } })
  if (!infoResponse.ok) throw new Error(`MWC proxy connect endpoint returned HTTP ${infoResponse.status}`)
  const info = await readJsonLimited(infoResponse)
  if (!info || typeof info.version !== 'string' || !info.capabilities || typeof info.capabilities !== 'object') {
    throw new Error('MWC proxy connect endpoint returned an invalid capability document')
  }

  // Each attempt creates a fresh tunnel; the connect API exposes no release
  // endpoint, so the monitor caps MWC retries and always terminates the
  // socket. The MWC server remains responsible for expiring tunnels that
  // were created but never attached or were disconnected.
  const createResponse = await fetchImpl(httpBase, {
    method: 'POST',
    signal,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: targetHost, port: targetPort }),
  })
  if (!createResponse.ok) throw new Error(`MWC proxy tunnel creation returned HTTP ${createResponse.status}`)
  const connection = await readJsonLimited(createResponse)
  if (typeof connection?.token !== 'string' || !/^[a-f0-9]{64}$/i.test(connection.token)) {
    throw new Error('MWC proxy returned an invalid connection token')
  }

  const wsUrl = new URL(base.toString())
  wsUrl.protocol = base.protocol === 'https:' || base.protocol === 'wss:' ? 'wss:' : 'ws:'
  wsUrl.pathname = `${base.pathname.replace(/\/$/, '')}${root}/socket`
  wsUrl.search = new URLSearchParams({ token: connection.token }).toString()

  const socket = new WebSocketClass(wsUrl.toString(), {
    handshakeTimeout: timeoutMs,
    perMessageDeflate: false,
    followRedirects: false,
    maxPayload: 1024 * 1024,
  })
  const result = await probeMinecraftOverWebSocket(socket, {
    host: targetHost,
    port: targetPort,
    protocolVersion,
    timeoutMs,
    label: 'MWC WebSocket tunnel',
  })
  return { ...result, proxyVersion: info.version, elapsedMs: Date.now() - startedAt }
}
