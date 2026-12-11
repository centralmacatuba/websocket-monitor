import WebSocket from 'ws'
import { createWebSocketDuplex, probeMinecraftStatusStream } from './minecraft-java.js'

function validateTarget(host, port) {
  if (typeof host !== 'string' || !host.trim() || /[\r\n\0]/.test(host)) throw new Error('Invalid MWC target host')
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid MWC target port')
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
  const base = new URL(baseUrl)
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(base.protocol) || !base.hostname || base.username || base.password || base.hash) {
    throw new Error('Invalid MWC proxy base URL')
  }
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
  const info = await infoResponse.json()
  if (!info || typeof info.version !== 'string' || !info.capabilities || typeof info.capabilities !== 'object') {
    throw new Error('MWC proxy connect endpoint returned an invalid capability document')
  }

  const createResponse = await fetchImpl(httpBase, {
    method: 'POST',
    signal,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ host: targetHost, port: targetPort }),
  })
  if (!createResponse.ok) throw new Error(`MWC proxy tunnel creation returned HTTP ${createResponse.status}`)
  const connection = await createResponse.json()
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
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('MWC WebSocket tunnel handshake timed out')), timeoutMs)
      socket.once('open', () => { clearTimeout(timer); resolve() })
      socket.once('error', () => { clearTimeout(timer); reject(new Error('MWC WebSocket tunnel connection failed')) })
      socket.once('unexpected-response', (_request, response) => {
        clearTimeout(timer)
        response.resume()
        reject(new Error(`MWC WebSocket tunnel rejected the handshake: HTTP ${response.statusCode ?? 'unknown'}`))
      })
    })
    const stream = createWebSocketDuplex(socket)
    const result = await probeMinecraftStatusStream(stream, { host: targetHost, port: targetPort, protocolVersion, timeoutMs })
    return { ...result, proxyVersion: info.version, elapsedMs: Date.now() - startedAt }
  } finally {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.terminate()
  }
}
