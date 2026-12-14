import WebSocket from 'ws'

/** Query EaglerXPaper's read-only MOTD endpoint; this does not create a player session. */
export function checkEaglerXPaper(url, { timeoutMs = 10_000, WebSocketClass = WebSocket } = {}) {
  const parsed = new URL(url)
  if (!['ws:', 'wss:'].includes(parsed.protocol) || !parsed.hostname || parsed.username || parsed.password || parsed.hash) {
    throw new Error('Invalid EaglerXPaper WebSocket URL')
  }

  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    const socket = new WebSocketClass(parsed.toString(), {
      handshakeTimeout: timeoutMs,
      perMessageDeflate: false,
      followRedirects: false,
      maxPayload: 64 * 1024,
    })
    let settled = false
    let timer = setTimeout(() => finish(new Error('EaglerXPaper WebSocket handshake timed out')), timeoutMs)
    const finish = (error, result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (error) {
        try { socket.terminate() } catch {}
        reject(error)
      } else {
        try { socket.close(1000, 'Monitor probe complete') } catch { socket.terminate() }
        // Bound the close handshake: terminate if the peer never
        // acknowledges the close frame instead of stalling shutdown.
        const closeTimer = setTimeout(() => {
          if (socket.readyState !== 3) {
            try { socket.terminate() } catch {}
          }
        }, 1000)
        closeTimer.unref?.()
        resolve({ transport: true, protocol: true, ...result, elapsedMs: Date.now() - startedAt })
      }
    }

    socket.once('open', () => {
      clearTimeout(timer)
      timer = setTimeout(() => finish(new Error('EaglerXPaper protocol timed out while waiting for MOTD')), timeoutMs)
      try { socket.send('accept:motd.noicon') } catch { finish(new Error('Unable to send EaglerXPaper MOTD request')) }
    })
    socket.once('message', (data, isBinary) => {
      if (isBinary) return finish(new Error('EaglerXPaper MOTD response must be a text frame'))
      let response
      try { response = JSON.parse(data.toString()) } catch { return finish(new Error('EaglerXPaper MOTD response was not valid JSON')) }
      // EaglerXPaper wraps the MOTD payload in a `data` envelope
      // ({ type: 'motd', data: { motd, online, max, players } }); accept the
      // flat shape as well for compatible implementations.
      const payload = response && typeof response === 'object' && !Array.isArray(response)
        && response.data && typeof response.data === 'object' && !Array.isArray(response.data)
        ? response.data
        : response
      if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Array.isArray(payload.motd)
        || !payload.motd.every((line) => typeof line === 'string')
        || !Array.isArray(payload.players)
        || !Number.isInteger(payload.online) || payload.online < 0
        || !Number.isInteger(payload.max) || payload.max < 0) {
        return finish(new Error('EaglerXPaper MOTD response is missing required fields'))
      }
      finish(null, { online: payload.online, max: payload.max, motdReceived: true })
    })
    socket.once('unexpected-response', (_request, response) => {
      response.resume()
      finish(new Error(`EaglerXPaper WebSocket handshake rejected with HTTP ${response.statusCode ?? 'unknown'}`))
    })
    socket.once('error', () => finish(new Error('EaglerXPaper WebSocket connection failed')))
    socket.once('close', () => { if (!settled) finish(new Error('EaglerXPaper closed before the MOTD response')) })
  })
}
