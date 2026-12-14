import { Duplex } from 'node:stream'
import net from 'node:net'

function encodeVarInt(value) {
  let remaining = value >>> 0
  const bytes = []
  do {
    let byte = remaining & 0x7f
    remaining >>>= 7
    if (remaining !== 0) byte |= 0x80
    bytes.push(byte)
  } while (remaining !== 0)
  return Buffer.from(bytes)
}

function decodeVarInt(buffer, offset = 0) {
  let value = 0
  let position = offset
  let byte
  do {
    if (position >= buffer.length || position - offset >= 5) return null
    byte = buffer[position++]
    value |= (byte & 0x7f) << ((position - offset - 1) * 7)
  } while ((byte & 0x80) !== 0)
  return { value: value >>> 0, bytes: position - offset }
}

function encodeString(value) {
  const data = Buffer.from(value, 'utf8')
  return Buffer.concat([encodeVarInt(data.length), data])
}

function frame(payload) {
  return Buffer.concat([encodeVarInt(payload.length), payload])
}

function makeHandshake(host, port, protocolVersion) {
  const address = encodeString(host)
  const portBytes = Buffer.alloc(2)
  portBytes.writeUInt16BE(port)
  return frame(Buffer.concat([
    encodeVarInt(0),
    encodeVarInt(protocolVersion),
    address,
    portBytes,
    encodeVarInt(1),
  ]))
}

/** Perform Java Edition Server List Ping (status + matching ping/pong) on any duplex byte stream. */
export function probeMinecraftStatusStream(stream, {
  host,
  port = 25565,
  protocolVersion = 767,
  timeoutMs = 10_000,
} = {}) {
  if (!stream || typeof stream.write !== 'function' || typeof stream.on !== 'function') {
    throw new TypeError('Minecraft status probe requires a duplex stream')
  }
  if (typeof host !== 'string' || !host.trim() || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('Invalid Minecraft target')
  }
  if (!Number.isInteger(protocolVersion) || protocolVersion < 0) throw new Error('Invalid Minecraft protocol version')

  return new Promise((resolve, reject) => {
    const startedAt = Date.now()
    let buffer = Buffer.alloc(0)
    let state = 'status'
    let statusResponse
    let settled = false
    const pingPayload = Buffer.alloc(8)
    pingPayload.writeBigInt64BE(BigInt(Date.now()))

    const finish = (error, result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      stream.off('data', onData)
      // Keep a permanent error sink: a tunnel socket can still emit an error
      // while closing after a successful exchange, and an unhandled stream
      // 'error' would crash the whole monitor process.
      stream.on('error', () => {})
      stream.off('error', onError)
      stream.off('close', onClose)
      if (error) {
        try { stream.destroy?.() } catch {}
        reject(error)
      } else {
        try { stream.end?.() } catch {}
        resolve({ transport: true, protocol: true, ...result, elapsedMs: Date.now() - startedAt })
      }
    }
    const onError = (error) => finish(new Error(`Minecraft SLP stream failed: ${error.message}`))
    const onClose = () => {
      if (!settled) finish(new Error('Minecraft SLP stream closed before the matching Pong'))
    }
    const onData = (chunk) => {
      buffer = Buffer.concat([buffer, Buffer.from(chunk)])
      if (buffer.length > 1_048_576) return finish(new Error('Minecraft SLP response exceeded the size limit'))
      while (buffer.length) {
        const length = decodeVarInt(buffer)
        if (!length) return
        if (length.value > 1_048_576) return finish(new Error('Minecraft SLP packet exceeded the size limit'))
        if (buffer.length < length.bytes + length.value) return
        const packet = buffer.subarray(length.bytes, length.bytes + length.value)
        buffer = buffer.subarray(length.bytes + length.value)
        const packetId = decodeVarInt(packet)
        if (!packetId) return finish(new Error('Malformed Minecraft SLP packet'))
        const payload = packet.subarray(packetId.bytes)
        if (state === 'status' && packetId.value === 0) {
          const stringLength = decodeVarInt(payload)
          if (!stringLength || stringLength.value > payload.length - stringLength.bytes) {
            return finish(new Error('Malformed Minecraft status response'))
          }
          try {
            statusResponse = JSON.parse(payload.subarray(stringLength.bytes, stringLength.bytes + stringLength.value).toString('utf8'))
          } catch {
            return finish(new Error('Minecraft status response was not valid JSON'))
          }
          const { version, players } = statusResponse ?? {}
          if (!statusResponse || typeof statusResponse !== 'object' || Array.isArray(statusResponse)
            || !version || typeof version !== 'object' || Array.isArray(version)
            || typeof version.name !== 'string' || !version.name.trim()
            || !Number.isInteger(version.protocol) || version.protocol < 0
            || !players || typeof players !== 'object' || Array.isArray(players)
            || !Number.isInteger(players.online) || players.online < 0
            || !Number.isInteger(players.max) || players.max < 0) {
            return finish(new Error('Minecraft status response is missing required fields'))
          }
          state = 'pong'
          const pingPacket = Buffer.concat([encodeVarInt(1), pingPayload])
          try { stream.write(frame(pingPacket)) } catch (error) { finish(error) }
          continue
        }
        if (state === 'pong' && packetId.value === 1 && payload.length === 8 && payload.equals(pingPayload)) {
          return finish(null, {
            version: statusResponse.version.name,
            protocolVersion: statusResponse.version.protocol,
            playersOnline: statusResponse.players.online,
            playersMax: statusResponse.players.max,
          })
        }
        return finish(new Error('Unexpected Minecraft SLP packet or mismatched Pong'))
      }
    }

    const timer = setTimeout(() => finish(new Error('Minecraft protocol timed out during Server List Ping')), timeoutMs)
    stream.on('data', onData)
    stream.once('error', onError)
    stream.once('close', onClose)
    try {
      stream.write(Buffer.concat([
        makeHandshake(host, port, protocolVersion),
        frame(encodeVarInt(0)),
      ]))
    } catch (error) { finish(error) }
  })
}

export function createWebSocketDuplex(socket) {
  const stream = new Duplex({
    read() {},
    write(chunk, _encoding, callback) {
      if (socket.readyState !== 1) {
        callback(new Error('WebSocket tunnel is not open'))
        return
      }
      socket.send(chunk, { binary: true }, callback)
    },
    final(callback) {
      try { socket.close(1000, 'Monitor probe complete') } catch {}
      // A peer that never acknowledges the close frame must not keep the
      // process alive until the WebSocket close timeout.
      const timer = setTimeout(() => {
        if (socket.readyState !== 3) {
          try { socket.terminate() } catch {}
        }
      }, 1000)
      timer.unref?.()
      callback()
    },
    destroy(error, callback) {
      if (socket.readyState !== 3) {
        try { socket.terminate() } catch {}
      }
      callback(error)
    },
  })
  socket.on('message', (data, isBinary) => {
    if (!isBinary) {
      stream.destroy(new Error('Minecraft WebSocket tunnel returned a text frame'))
      return
    }
    stream.push(Buffer.from(data))
  })
  socket.once('close', () => stream.push(null))
  socket.once('error', (error) => stream.destroy(error))
  // Permanent sink so a late tunnel error after the probe settled cannot
  // surface as an unhandled stream 'error' and crash the monitor.
  stream.on('error', () => {})
  return stream
}

/**
 * Shared lifecycle for the WebSocket-tunnel probes: wait for the handshake,
 * carry one SLP exchange through the tunnel and always release the socket,
 * including sockets stuck in CLOSING with an unresponsive peer.
 */
export async function probeMinecraftOverWebSocket(socket, {
  host,
  port = 25565,
  protocolVersion = 767,
  timeoutMs = 10_000,
  label = 'WebSocket tunnel',
} = {}) {
  try {
    await new Promise((resolve, reject) => {
      if (socket.readyState === 1) {
        resolve()
        return
      }
      const timer = setTimeout(() => reject(new Error(`${label} handshake timed out`)), timeoutMs)
      socket.once('open', () => { clearTimeout(timer); resolve() })
      socket.once('error', () => { clearTimeout(timer); reject(new Error(`${label} connection failed`)) })
      socket.once('unexpected-response', (_request, response) => {
        clearTimeout(timer)
        response.resume()
        reject(new Error(`${label} rejected the handshake: HTTP ${response.statusCode ?? 'unknown'}`))
      })
    })
    const stream = createWebSocketDuplex(socket)
    return await probeMinecraftStatusStream(stream, { host, port, protocolVersion, timeoutMs })
  } finally {
    if (socket.readyState === 2) {
      // CLOSING: give the peer a short bounded grace period to acknowledge
      // the close frame, then terminate so shutdown cannot stall.
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 250)
        socket.once('close', () => { clearTimeout(timer); resolve() })
      })
    }
    if (socket.readyState !== 3) {
      try { socket.terminate() } catch {}
    }
  }
}


/** Direct TCP Paper probe using the same read-only Java SLP exchange as tunneled probes. */
export async function checkMinecraftPaper(target, { timeoutMs = 10_000, expectedVersion, connectImpl = net.createConnection } = {}) {
  if (!target || typeof target.host !== 'string' || !target.host.trim()
    || !Number.isInteger(target.port) || target.port < 1 || target.port > 65535) {
    throw new Error('Invalid Paper server target')
  }
  // Latency includes TCP connection establishment, not only the SLP exchange.
  const startedAt = Date.now()
  const socket = connectImpl({ host: target.host, port: target.port })
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Minecraft TCP connection timed out')), timeoutMs)
      socket.once('connect', () => { clearTimeout(timer); resolve() })
      socket.once('error', (error) => { clearTimeout(timer); reject(error) })
    })
    const result = await probeMinecraftStatusStream(socket, {
      host: target.host,
      port: target.port,
      protocolVersion: target.protocolVersion ?? 767,
      timeoutMs,
    })
    if (expectedVersion && !result.version?.includes(expectedVersion)) {
      throw new Error('Minecraft server version does not match the configured expectation')
    }
    return { ...result, elapsedMs: Date.now() - startedAt }
  } finally {
    if (!socket.destroyed) socket.destroy()
  }
}
