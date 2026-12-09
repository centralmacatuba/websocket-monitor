import WebSocket from 'ws'
import { createWebSocketDuplex, probeMinecraftStatusStream } from './minecraft-java.js'

/** Verify the Paper WebSocket proxy end-to-end by carrying a real Java SLP exchange. */
export async function checkWebSocketProxyPaper(url, {
  targetHost,
  targetPort = 25565,
  protocolVersion = 767,
  timeoutMs = 10_000,
  WebSocketClass = WebSocket,
} = {}) {
  const parsed = new URL(url)
  if (!['ws:', 'wss:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password || parsed.hash) {
    throw new Error('Invalid Paper WebSocket proxy URL')
  }
  if (typeof targetHost !== 'string' || !targetHost.trim()) throw new Error('Paper proxy target host is required')
  const startedAt = Date.now()
  const socket = new WebSocketClass(parsed.toString(), {
    handshakeTimeout: timeoutMs,
    perMessageDeflate: false,
    followRedirects: false,
    maxPayload: 1024 * 1024,
  })
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Paper WebSocket proxy handshake timed out')), timeoutMs)
      socket.once('open', () => { clearTimeout(timer); resolve() })
      socket.once('error', () => { clearTimeout(timer); reject(new Error('Paper WebSocket proxy connection failed')) })
      socket.once('unexpected-response', (_request, response) => {
        clearTimeout(timer)
        response.resume()
        reject(new Error(`Paper WebSocket proxy rejected the handshake: HTTP ${response.statusCode ?? 'unknown'}`))
      })
    })
    const stream = createWebSocketDuplex(socket)
    const result = await probeMinecraftStatusStream(stream, { host: targetHost, port: targetPort, protocolVersion, timeoutMs })
    return { ...result, elapsedMs: Date.now() - startedAt }
  } finally {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.terminate()
  }
}
