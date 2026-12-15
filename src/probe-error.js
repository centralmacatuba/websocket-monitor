/**
 * Probe error details for the job log.
 *
 * Failure classification (failureCode) stays the stable, public signal used by
 * metrics and the status page. The original error message is diagnostic-only:
 * it is sanitized here and must only reach the workflow log, never the metrics
 * issue, incident issues, notifications or the public status page. Probe
 * targets come from secrets, so URLs are reduced to scheme + host + a safe
 * path and anything credential-shaped is redacted before logging.
 */

const MAX_MESSAGE_LENGTH = 500
const MAX_CAUSE_DEPTH = 3

function safePath(pathname) {
  if (!pathname || pathname === '/') return ''
  const segments = pathname.split('/').filter(Boolean).map((segment) => (
    /^[A-Za-z0-9._~-]{1,24}$/.test(segment) ? segment : '[redacted]'
  ))
  return `/${segments.join('/')}`
}

function redactUrl(raw) {
  try {
    const url = new URL(raw)
    const port = url.port ? `:${url.port}` : ''
    const query = url.search ? '?[redacted]' : ''
    return `${url.protocol}//${url.hostname}${port}${safePath(url.pathname)}${query}`
  } catch {
    return '[redacted-url]'
  }
}

export function sanitizeProbeErrorMessage(value, maxLength = MAX_MESSAGE_LENGTH) {
  let text = String(value ?? '')
  text = text.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s'"<>]+/gi, (match) => redactUrl(match.replace(/[),.;]+$/, '')))
  text = text.replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
  text = text.replace(
    /\b(token|secret|password|passwd|api[_-]?key|access[_-]?key|private[_-]?key|auth|authorization|cookie|session|credential|key)\s*[:=]\s*[^\s,;]+/gi,
    '$1=[redacted]',
  )
  // Opaque identifiers (room ids, nonces, raw tokens) carry no diagnostic value.
  text = text.replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]')
  text = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (text.length > maxLength) text = `${text.slice(0, maxLength - 1)}…`
  return text
}

function describeError(error, depth) {
  if (error === null || error === undefined) return ''
  if (typeof error !== 'object') return sanitizeProbeErrorMessage(error)
  const message = sanitizeProbeErrorMessage(error.message ?? '')
  const name = typeof error.name === 'string' && error.name && error.name !== 'Error'
    ? sanitizeProbeErrorMessage(error.name, 80)
    : ''
  const code = error.code !== undefined && error.code !== null && String(error.code) !== ''
    ? sanitizeProbeErrorMessage(error.code, 80)
    : ''
  const head = [name, message].filter(Boolean).join(': ') || 'unknown error'
  const withCode = code && !head.includes(code) ? `${head} (code=${code})` : head
  if (depth < MAX_CAUSE_DEPTH && error.cause !== undefined && error.cause !== null) {
    const cause = describeError(error.cause, depth + 1)
    if (cause) return `${withCode} — caused by: ${cause}`
  }
  return withCode
}

/** One-line, sanitized error detail (name/message/code/cause) for the job log. */
export function formatProbeError(error) {
  return sanitizeProbeErrorMessage(describeError(error, 0)) || 'unknown error'
}

/** Serializable, sanitized error detail for worker -> parent IPC messages. */
export function serializeProbeError(error, depth = 0) {
  if (error === null || error === undefined) return { message: 'unknown error' }
  if (typeof error !== 'object') return { message: sanitizeProbeErrorMessage(error) }
  const serialized = {
    name: typeof error.name === 'string' ? sanitizeProbeErrorMessage(error.name, 80) : undefined,
    message: sanitizeProbeErrorMessage(error.message ?? 'unknown error'),
    code: error.code !== undefined && error.code !== null
      ? sanitizeProbeErrorMessage(error.code, 80)
      : undefined,
  }
  if (depth < MAX_CAUSE_DEPTH && error.cause !== undefined && error.cause !== null) {
    serialized.cause = serializeProbeError(error.cause, depth + 1)
  }
  return serialized
}

/** Rebuild an Error from a worker IPC payload, keeping name/code/cause. */
export function reviveProbeError(serialized, fallbackMessage) {
  if (typeof serialized === 'string' && serialized) {
    return new Error(fallbackMessage ? `${fallbackMessage}: ${serialized}` : serialized)
  }
  const detail = serialized && typeof serialized === 'object' ? serialized : {}
  const message = typeof detail.message === 'string' && detail.message ? detail.message : ''
  const error = new Error(
    fallbackMessage && message ? `${fallbackMessage}: ${message}` : (message || fallbackMessage || 'probe worker failed'),
  )
  if (typeof detail.name === 'string' && detail.name) error.name = detail.name
  if (detail.code !== undefined && detail.code !== null && detail.code !== '') error.code = detail.code
  if (detail.cause !== undefined && detail.cause !== null) error.cause = reviveProbeError(detail.cause)
  return error
}
