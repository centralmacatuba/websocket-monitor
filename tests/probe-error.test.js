import assert from 'node:assert/strict'
import { test } from 'node:test'
import { formatProbeError, reviveProbeError, sanitizeProbeErrorMessage, serializeProbeError } from '../src/probe-error.js'

test('keeps the diagnostic message while redacting URL query and credentials', () => {
  const message = sanitizeProbeErrorMessage(
    'joinRoom failed for wss://user:pass@relay.example.test:8443/room?token=abc123&x=1 with token=abc123 Bearer abc123',
  )
  assert.match(message, /joinRoom failed/)
  assert.match(message, /wss:\/\/relay\.example\.test:8443\/room\?\[redacted\]/)
  assert.equal(message.includes('abc123'), false)
  assert.equal(message.includes('user:pass'), false)
})

test('collapses newlines and truncates long messages', () => {
  const message = sanitizeProbeErrorMessage(`first line\nsecond\tline ${'word '.repeat(200)}`)
  assert.equal(message.includes('\n'), false)
  assert.ok(message.length <= 500)
  assert.ok(message.endsWith('…'))
})

test('redacts opaque identifiers but keeps short error codes', () => {
  const message = sanitizeProbeErrorMessage('room cm-monitor-0123456789abcdef0123456789abcdef rejected')
  assert.equal(message.includes('0123456789abcdef'), false)
  assert.match(formatProbeError(Object.assign(new Error('connect failed'), { code: 'ECONNREFUSED' })), /code=ECONNREFUSED/)
})

test('formats name, message, code and cause chain on one line', () => {
  const error = new TypeError('room.makeAction is not a function', {
    cause: Object.assign(new Error('relay handshake rejected'), { code: 'WS_REJECTED' }),
  })
  const formatted = formatProbeError(error)
  assert.match(formatted, /TypeError: room\.makeAction is not a function/)
  assert.match(formatted, /caused by: relay handshake rejected \(code=WS_REJECTED\)/)
})

test('serializes and revives worker errors without losing detail', () => {
  const original = Object.assign(new Error('join failed at wss://relay.example.test/?key=secret-value'), {
    name: 'RelayError',
    code: 'JOIN_FAILED',
    cause: new Error('socket closed'),
  })
  const revived = reviveProbeError(serializeProbeError(original), 'Trystero worker failed')
  assert.match(revived.message, /Trystero worker failed: join failed/)
  assert.equal(revived.message.includes('secret-value'), false)
  assert.equal(revived.name, 'RelayError')
  assert.equal(revived.code, 'JOIN_FAILED')
  assert.equal(revived.cause.message, 'socket closed')
})

test('revives legacy string worker errors and missing detail', () => {
  assert.equal(reviveProbeError('boom', 'PeerJS probe process failed').message, 'PeerJS probe process failed: boom')
  assert.equal(reviveProbeError(undefined, 'Trystero worker failed').message, 'Trystero worker failed')
  assert.equal(formatProbeError(undefined), 'unknown error')
})
