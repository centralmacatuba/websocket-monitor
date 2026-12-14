import assert from 'node:assert/strict'
import { Duplex } from 'node:stream'
import { createServer as createHttpServer } from 'node:http'
import net from 'node:net'
import { WebSocketServer } from 'ws'
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import { checkMinecraftPaper, probeMinecraftOverWebSocket, probeMinecraftStatusStream } from '../src/probes/minecraft-java.js'
import { checkEaglerXPaper } from '../src/probes/eaglerxpaper.js'
import { checkWebSocketProxyPaper } from '../src/probes/websocket-proxy-paper.js'
import { checkMwcProxy } from '../src/probes/mwc-proxy.js'

function varInt(value) {
  let remaining = value >>> 0
  const bytes = []
  do {
    let byte = remaining & 0x7f
    remaining >>>= 7
    if (remaining) byte |= 0x80
    bytes.push(byte)
  } while (remaining)
  return Buffer.from(bytes)
}

function readVarInt(buffer, offset = 0) {
  let value = 0
  let count = 0
  let byte
  do {
    if (offset + count >= buffer.length || count >= 5) return null
    byte = buffer[offset + count]
    value |= (byte & 0x7f) << (7 * count)
    count += 1
  } while (byte & 0x80)
  return { value: value >>> 0, bytes: count }
}

function frame(payload) {
  return Buffer.concat([varInt(payload.length), payload])
}

function statusPacket(payload = {
  version: { name: 'Paper 1.21.1', protocol: 767 },
  players: { online: 2, max: 20, sample: [] },
  description: { text: 'Local Paper test' },
}) {
  const json = Buffer.from(JSON.stringify(payload))
  return frame(Buffer.concat([varInt(0), varInt(json.length), json]))
}

function makeMinecraftStream({ omitStatus = false, wrongPong = false, statusPayload } = {}) {
  return new class extends Duplex {
    constructor() {
      super()
      this.buffer = Buffer.alloc(0)
    }
    _read() {}
    _write(chunk, _encoding, callback) {
      this.buffer = Buffer.concat([this.buffer, Buffer.from(chunk)])
      try {
        while (this.buffer.length) {
          const length = readVarInt(this.buffer)
          if (!length || this.buffer.length < length.bytes + length.value) break
          const packet = this.buffer.subarray(length.bytes, length.bytes + length.value)
          this.buffer = this.buffer.subarray(length.bytes + length.value)
          const id = readVarInt(packet)
          const payload = packet.subarray(id.bytes)
          if (id.value === 0 && payload.length === 0 && !omitStatus) {
            queueMicrotask(() => this.push(statusPacket(statusPayload)))
          } else if (id.value === 1 && payload.length === 8) {
            const pong = Buffer.from(payload)
            if (wrongPong) pong[0] ^= 0xff
            queueMicrotask(() => this.push(frame(Buffer.concat([varInt(1), pong]))))
          }
        }
        callback()
      } catch (error) { callback(error) }
    }
  }()
}

function startServer(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, host, () => {
      server.off('error', reject)
      resolve(server.address())
    })
  })
}

async function closeServer(server) {
  if (!server.listening) return
  await new Promise((resolve) => server.close(resolve))
}

function createMinecraftTcpServer() {
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0)
    let gotHandshake = false
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk])
      while (buffer.length) {
        const length = readVarInt(buffer)
        if (!length || buffer.length < length.bytes + length.value) break
        const packet = buffer.subarray(length.bytes, length.bytes + length.value)
        buffer = buffer.subarray(length.bytes + length.value)
        const id = readVarInt(packet)
        const payload = packet.subarray(id.bytes)
        if (id.value === 0 && payload.length > 0 && !gotHandshake) {
          gotHandshake = true
        } else if (id.value === 0 && payload.length === 0) {
          socket.write(statusPacket())
        } else if (id.value === 1 && payload.length === 8) {
          socket.write(frame(Buffer.concat([varInt(1), payload])))
        }
      }
    })
  })
  return server
}

test('Minecraft SLP performs status request and requires the matching Pong', async () => {
  const stream = makeMinecraftStream()
  const result = await probeMinecraftStatusStream(stream, { host: 'paper.example.test', port: 25565, protocolVersion: 767 })
  assert.equal(result.protocol, true)
  assert.equal(result.version, 'Paper 1.21.1')
  assert.equal(result.protocolVersion, 767)
  assert.equal(result.playersOnline, 2)
})

test('Minecraft SLP rejects a mismatched Pong and times out without a status response', async () => {
  await assert.rejects(probeMinecraftStatusStream(makeMinecraftStream({ wrongPong: true }), {
    host: 'paper.example.test', timeoutMs: 100,
  }), /mismatched Pong/)
  await assert.rejects(probeMinecraftStatusStream(makeMinecraftStream({ omitStatus: true }), {
    host: 'paper.example.test', timeoutMs: 10,
  }), /timed out/)
})

test('Paper direct TCP probe uses Server List Ping without a player login', async () => {
  const stream = makeMinecraftStream()
  const connectImpl = () => {
    queueMicrotask(() => stream.emit('connect'))
    return stream
  }
  const result = await checkMinecraftPaper({ host: '127.0.0.1', port: 25565, protocolVersion: 767 }, { connectImpl })
  assert.equal(result.protocol, true)
  assert.equal(result.version, 'Paper 1.21.1')
})

test('EaglerXPaper validates its read-only MOTD query response', async () => {
  const server = createHttpServer()
  const wss = new WebSocketServer({ server })
  wss.on('connection', (socket) => {
    socket.once('message', (message) => {
      assert.equal(message.toString(), 'accept:motd.noicon')
      socket.send(JSON.stringify({ type: 'motd', data: { motd: ['EaglerXPaper test'], online: 2, max: 20, players: [] } }))
    })
  })
  const address = await startServer(server)
  try {
    const result = await checkEaglerXPaper(`ws://127.0.0.1:${address.port}/`, { timeoutMs: 1000 })
    assert.equal(result.protocol, true)
    assert.equal(result.online, 2)
    assert.equal(result.max, 20)
  } finally {
    await new Promise((resolve) => wss.close(resolve))
    await closeServer(server)
  }
})

test('Paper WebSocket proxy carries a complete Minecraft SLP exchange', async () => {
  const backend = createMinecraftTcpServer()
  const backendAddress = await startServer(backend)
  const httpServer = createHttpServer()
  const wss = new WebSocketServer({ server: httpServer })
  wss.on('connection', (ws) => {
    const tcp = net.createConnection({ host: '127.0.0.1', port: backendAddress.port })
    ws.on('message', (data, isBinary) => { if (isBinary) tcp.write(data) })
    tcp.on('data', (data) => ws.send(data, { binary: true }))
    tcp.on('close', () => ws.close())
    ws.on('close', () => tcp.destroy())
  })
  const proxyAddress = await startServer(httpServer)
  try {
    const result = await checkWebSocketProxyPaper(`ws://127.0.0.1:${proxyAddress.port}/`, {
      targetHost: '127.0.0.1',
      targetPort: backendAddress.port,
      timeoutMs: 1500,
    })
    assert.equal(result.protocol, true)
    assert.equal(result.version, 'Paper 1.21.1')
  } finally {
    await new Promise((resolve) => wss.close(resolve))
    await closeServer(httpServer)
    await closeServer(backend)
  }
})

test('MWC proxy creates a fixed-target token and validates Minecraft over its WS tunnel', async () => {
  const backend = createMinecraftTcpServer()
  const backendAddress = await startServer(backend)
  const httpServer = createHttpServer((request, response) => {
    if (request.method === 'GET' && request.url === '/api/vm/net/connect') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ version: 'test', capabilities: {} }))
      return
    }
    if (request.method === 'POST' && request.url === '/api/vm/net/connect') {
      let body = ''
      request.on('data', (chunk) => { body += chunk })
      request.on('end', () => {
        const target = JSON.parse(body)
        assert.equal(target.host, '127.0.0.1')
        assert.equal(target.port, backendAddress.port)
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ token: 'a'.repeat(64) }))
      })
      return
    }
    response.writeHead(404)
    response.end()
  })
  const wss = new WebSocketServer({ noServer: true })
  httpServer.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url, 'http://localhost')
    assert.equal(url.pathname, '/api/vm/net/socket')
    assert.equal(url.searchParams.get('token'), 'a'.repeat(64))
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws))
  })
  wss.on('connection', (ws) => {
    const tcp = net.createConnection({ host: '127.0.0.1', port: backendAddress.port })
    ws.on('message', (data, isBinary) => { if (isBinary) tcp.write(data) })
    tcp.on('data', (data) => ws.send(data, { binary: true }))
    tcp.on('close', () => ws.close())
    ws.on('close', () => tcp.destroy())
  })
  const address = await startServer(httpServer)
  try {
    const result = await checkMwcProxy(`http://127.0.0.1:${address.port}`, {
      targetHost: '127.0.0.1',
      targetPort: backendAddress.port,
      timeoutMs: 1500,
    })
    assert.equal(result.protocol, true)
    assert.equal(result.proxyVersion, 'test')
  } finally {
    await new Promise((resolve) => wss.close(resolve))
    await closeServer(httpServer)
    await closeServer(backend)
  }
})

test('Minecraft SLP rejects malformed version/players field types', async () => {
  await assert.rejects(probeMinecraftStatusStream(makeMinecraftStream({
    statusPayload: { version: { name: 121, protocol: '767' }, players: { online: '2', max: 20 } },
  }), { host: 'paper.example.test', timeoutMs: 100 }), /missing required fields/)
  await assert.rejects(probeMinecraftStatusStream(makeMinecraftStream({
    statusPayload: { version: { name: 'Paper', protocol: 767 }, players: { online: -1, max: 20 } },
  }), { host: 'paper.example.test', timeoutMs: 100 }), /missing required fields/)
})

test('late tunnel stream errors after a successful SLP do not crash the monitor', async () => {
  const stream = makeMinecraftStream()
  const result = await probeMinecraftStatusStream(stream, { host: 'paper.example.test', timeoutMs: 1000 })
  assert.equal(result.protocol, true)
  assert.doesNotThrow(() => stream.emit('error', new Error('late tunnel failure')))
})

test('Paper latency includes TCP connection establishment', async () => {
  const stream = makeMinecraftStream()
  const connectImpl = () => {
    setTimeout(() => stream.emit('connect'), 40)
    return stream
  }
  const result = await checkMinecraftPaper({ host: '127.0.0.1', port: 25565, protocolVersion: 767 }, { connectImpl })
  assert.equal(result.protocol, true)
  assert.ok(result.elapsedMs >= 35, `elapsedMs=${result.elapsedMs} should include connect time`)
})

test('WebSocket tunnel probe terminates sockets stuck in CLOSING', async () => {
  const backend = makeMinecraftStream()
  const socket = new EventEmitter()
  socket.readyState = 1
  socket.terminated = false
  socket.send = (chunk, _options, callback) => { backend.write(chunk); callback() }
  socket.close = () => { socket.readyState = 2 }
  socket.terminate = () => { socket.readyState = 3; socket.terminated = true }
  backend.on('data', (chunk) => socket.emit('message', chunk, true))
  const result = await probeMinecraftOverWebSocket(socket, { host: 'paper.example.test', timeoutMs: 1000 })
  assert.equal(result.protocol, true)
  assert.equal(socket.terminated, true)
})

test('MWC proxy requires https/wss outside loopback before issuing tokens', async () => {
  await assert.rejects(checkMwcProxy('http://mwc.example.test', {
    targetHost: 'paper.internal.test',
    fetchImpl: async () => { throw new Error('fetch must not run') },
  }), /https\/wss is required/)
})

test('MWC proxy rejects oversized JSON responses before parsing', async () => {
  const fetchImpl = async () => new Response(JSON.stringify({
    version: 'x'.repeat(70 * 1024),
    capabilities: {},
  }), { status: 200, headers: { 'content-type': 'application/json' } })
  await assert.rejects(checkMwcProxy('https://mwc.example.test', {
    targetHost: 'paper.internal.test',
    fetchImpl,
  }), /exceeded the size limit/)
})
