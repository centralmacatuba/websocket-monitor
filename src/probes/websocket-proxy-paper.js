import WebSocket from 'ws'
import { probeMinecraftOverWebSocket } from './minecraft-java.js'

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
  const result = await probeMinecraftOverWebSocket(socket, {
    host: targetHost,
    port: targetPort,
    protocolVersion,
    timeoutMs,
    label: 'Paper WebSocket proxy',
  })
  return { ...result, elapsedMs: Date.now() - startedAt }
}
