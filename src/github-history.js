import { readFile } from 'node:fs/promises'
import { METRICS_ISSUE_TITLE, findMetricsIssue } from './metrics.js'
import { dispatchNotifications, enabledNotificationDestinations } from './notifications.js'

const API_VERSION = '2022-11-28'
const SERIES_MARKER = (service, date) => `<!-- websocket-monitor-series:v1:${service}:${date} -->`
const NOTIFICATION_MARKER = (event) => `<!-- websocket-monitor-notification:v1:${Buffer.from(`${event.type}:${event.service}:${event.timestamp}`).toString('base64url')} -->`

function headers(token) {
  return { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': API_VERSION, 'Content-Type': 'application/json' }
}

async function githubRequest(path, token, options = {}, fetchImpl = fetch, apiUrl = 'https://api.github.com') {
  const response = await fetchImpl(`${apiUrl.replace(/\/$/, '')}${path}`, { ...options, headers: { ...headers(token), ...(options.headers ?? {}) } })
  if (!response.ok) throw new Error(`GitHub API request failed (${response.status})`)
  if (response.status === 204) return null
  return response.json()
}

function repoPath(repository) {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '')) throw new Error('GITHUB_REPOSITORY is invalid')
  return `/repos/${repository}`
}

async function githubRequestAllPages(path, token, fetchImpl, apiUrl) {
  const items = []
  for (let page = 1; ; page += 1) {
    const separator = path.includes('?') ? '&' : '?'
    const batch = await githubRequest(`${path}${separator}per_page=100&page=${page}`, token, {}, fetchImpl, apiUrl)
    items.push(...batch)
    if (batch.length < 100) return items
  }
}

function incidentTitle(result) {
  return `[WebSocket Monitor][DOWN][${result.service}] ${result.name}`
}

function incidentBody(result, now) {
  const detectedAt = Number.isFinite(result.detectedAt) ? result.detectedAt : now
  const confirmedAt = Number.isFinite(result.confirmedAt) ? result.confirmedAt : now
  return [
    '## Relay unavailable', '',
    `- **Service:** ${result.name}`,
    `- **Detected at (UTC):** ${new Date(detectedAt).toISOString()}`,
    `- **Confirmed at (UTC):** ${new Date(confirmedAt).toISOString()}`,
    `- **Failed attempts:** ${result.attempts ?? 'unknown'}`,
    `- **Diagnostic:** ${result.failureCode ?? 'not classified'}`,
    '- **Check:** protocol-level health probe', '',
    'This incident is automatically closed when a subsequent scheduled check succeeds.',
    'No endpoint URL, credential, peer ID, or probe payload is included in this report.',
  ].join('\n')
}

function incidentAssignees(env, service) {
  try {
    const parsed = JSON.parse(env.WS_MONITOR_ASSIGNEES_JSON || '{}')
    const values = Array.isArray(parsed[service]) ? parsed[service] : []
    return [...new Set(values.filter((value) => typeof value === 'string' && /^[a-zA-Z0-9-]{1,39}$/.test(value)))].slice(0, 10)
  } catch { return [] }
}

async function assignableIncidentAssignees(env, service, repository, token, fetchImpl, apiUrl) {
  const candidates = incidentAssignees(env, service)
  const checked = await Promise.all(candidates.map(async (username) => {
    try {
      await githubRequest(`${repository}/assignees/${encodeURIComponent(username)}`, token, {}, fetchImpl, apiUrl)
      return username
    } catch { return null }
  }))
  return checked.filter(Boolean)
}

// Parse `<!-- websocket-monitor-recovery:v1:<service>:<epoch-ms> -->` without
// building a RegExp from the service id (ids are internal constants, but the
// literal string match is equivalent and removes the non-literal-regexp sink).
function parseRecoveryTimestamp(body, service) {
  if (typeof body !== 'string') return null
  const prefix = `<!-- websocket-monitor-recovery:v1:${service}:`
  const start = body.indexOf(prefix)
  if (start === -1) return null
  const rest = body.slice(start + prefix.length)
  const match = /^(\d+) -->/.exec(rest)
  return match ? Number(match[1]) : null
}

async function readServiceSamples(service, metricsIssue, trustedAuthor, maintenances, token, fetchImpl, apiUrl, now, repository) {
  if (!metricsIssue) return []
  const comments = await githubRequestAllPages(
    `${repository}/issues/${metricsIssue.number}/comments`,
    token, fetchImpl, apiUrl,
  )
  const samples = []
  for (const comment of comments) {
    if (comment.user?.login !== trustedAuthor) continue
    const recoveryAt = parseRecoveryTimestamp(comment.body, service)
    if (recoveryAt !== null) samples.push([recoveryAt, 1, null, null, 'recovery-boundary'])
    if (!comment.body?.includes(`websocket-monitor-series:v1:${service}:`)) continue
    const parsed = parseSeriesComment(comment.body)
    if (parsed?.service === service && Array.isArray(parsed.samples)) samples.push(...parsed.samples)
  }
  const relevantMaintenances = (maintenances ?? []).filter((item) => item.service === service || item.service === 'all')
  const unique = new Map(samples.filter((sample) => Array.isArray(sample) && Number.isFinite(sample[0]) && sample[0] <= now &&
    (sample[1] !== 0 || !relevantMaintenances.some((item) => Number.isFinite(Date.parse(item.startsAt)) && Number.isFinite(Date.parse(item.endsAt)) && sample[0] >= Date.parse(item.startsAt) && sample[0] <= Date.parse(item.endsAt)))).map((sample) => [sample[0], sample]))
  return [...unique.values()].sort((a, b) => b[0] - a[0])
}

async function readConsecutiveFailureRun(service, metricsIssue, trustedAuthor, maintenances, token, fetchImpl, apiUrl, now, repository) {
  const recent = await readServiceSamples(service, metricsIssue, trustedAuthor, maintenances, token, fetchImpl, apiUrl, now, repository)
  const failures = []
  for (const sample of recent) {
    if (sample[1] !== 0) break
    failures.push(sample)
  }
  return failures
}

async function findMissedConfirmedIncident(result, metricsIssue, trustedAuthor, closedIssues, maintenances, confirmationFailures, token, fetchImpl, apiUrl, now, repository) {
  const recent = await readServiceSamples(result.service, metricsIssue, trustedAuthor, maintenances, token, fetchImpl, apiUrl, now, repository)
  let cursor = 0
  // Skip all successful samples after recovery. This keeps a confirmed but
  // unrecorded incident discoverable across multiple later healthy checks.
  for (const sample of recent) {
    if (sample?.[1] !== 1) break
    cursor += 1
  }
  const failures = []
  for (const sample of recent.slice(cursor)) {
    if (sample[1] !== 0) break
    failures.push(sample)
  }
  if (failures.length < confirmationFailures) return null
  const firstFailureAt = failures[failures.length - 1][0]
  const confirmedAt = failures[failures.length - confirmationFailures][0]
  const title = incidentTitle(result)
  const alreadyRecorded = (closedIssues ?? []).some((issue) =>
    !issue.pull_request && issue.title === title && issue.user?.login === trustedAuthor
    && Number.isFinite(Date.parse(issue.created_at)) && Date.parse(issue.created_at) >= firstFailureAt,
  )
  if (alreadyRecorded) return null
  return { firstFailureAt, confirmedAt, latestFailure: failures[0] }
}

function parseNotificationOutbox(body) {
  const marker = body?.match(/^(<!-- websocket-monitor-notification:v1:[^ ]+ -->)\s*\n/)
  if (!marker) return null
  try {
    const state = JSON.parse(body.slice(marker[0].length))
    if (state?.version !== 1 || !state.event || !Array.isArray(state.pending) || !Array.isArray(state.delivered)) return null
    return { marker: marker[1], state }
  } catch { return null }
}

function renderNotificationOutbox(marker, state) {
  return `${marker}\n${JSON.stringify(state)}`
}

/** Persist transitions before delivery and retry only destinations that have not succeeded. */
export async function syncNotificationOutbox(events, metricsIssueNumber, env, options = {}) {
  if (!metricsIssueNumber) return { results: [], errors: events.length ? ['notification-outbox-unavailable'] : [] }
  const token = env.GITHUB_TOKEN
  const repository = repoPath(env.GITHUB_REPOSITORY)
  const fetchImpl = options.fetchImpl ?? fetch
  const apiUrl = env.GITHUB_API_URL ?? 'https://api.github.com'
  const trustedAuthor = env.WS_MONITOR_HISTORY_AUTHOR || 'github-actions[bot]'
  const destinations = enabledNotificationDestinations(env)
  if (!destinations.length) return { results: [], errors: [] }
  const comments = await githubRequestAllPages(`${repository}/issues/${metricsIssueNumber}/comments`, token, fetchImpl, apiUrl)
  const results = []
  const errors = []

  for (const event of events) {
    if (!destinations.length) continue
    const marker = NOTIFICATION_MARKER(event)
    const existing = comments.find((comment) => comment.user?.login === trustedAuthor && comment.body?.startsWith(marker))
    if (existing) {
      const parsed = parseNotificationOutbox(existing.body)
      if (parsed && event.incidentUrl && !parsed.state.event.incidentUrl) {
        parsed.state.event = { ...parsed.state.event, incidentUrl: event.incidentUrl }
        await githubRequest(`${repository}/issues/comments/${existing.id}`, token, {
          method: 'PATCH',
          body: JSON.stringify({ body: renderNotificationOutbox(marker, parsed.state) }),
        }, fetchImpl, apiUrl)
        existing.body = renderNotificationOutbox(marker, parsed.state)
      }
      continue
    }
    const state = { version: 1, event, pending: destinations, delivered: [] }
    try {
      const created = await githubRequest(`${repository}/issues/${metricsIssueNumber}/comments`, token, {
        method: 'POST',
        body: JSON.stringify({ body: renderNotificationOutbox(marker, state) }),
      }, fetchImpl, apiUrl)
      comments.push(created)
    } catch {
      errors.push(`notification-outbox-persist-failed:${event.service}`)
    }
  }

  for (const comment of comments) {
    if (comment.user?.login !== trustedAuthor) continue
    const parsed = parseNotificationOutbox(comment.body)
    if (!parsed || !parsed.state.pending.length) continue
    const pendingNow = parsed.state.pending.filter((destination) => destinations.includes(destination))
    if (!pendingNow.length) continue
    try {
      const delivery = await dispatchNotifications(parsed.state.event, env, { ...options, destinations: pendingNow })
      const succeeded = delivery.results.filter((item) => item.ok).map((item) => item.destination)
      parsed.state.pending = parsed.state.pending.filter((destination) => !succeeded.includes(destination))
      parsed.state.delivered = [...new Set([...parsed.state.delivered, ...succeeded])]
      if (delivery.results.length) {
        const body = renderNotificationOutbox(parsed.marker, parsed.state)
        await githubRequest(`${repository}/issues/comments/${comment.id}`, token, {
          method: 'PATCH',
          body: JSON.stringify({ body }),
        }, fetchImpl, apiUrl)
        comment.body = body
      }
      results.push({ event: parsed.state.event, attempted: delivery.attempted, results: delivery.results })
      if (delivery.results.some((item) => !item.ok)) errors.push(`notification-delivery-pending:${parsed.state.event.service}`)
    } catch {
      errors.push(`notification-outbox-retry-failed:${parsed.state.event.service}`)
    }
  }
  return { results, errors }
}

export async function syncIncidents(results, env = process.env, options = {}) {
  const token = env.GITHUB_TOKEN
  if (!token) return { skipped: true, reason: 'missing-token', events: [] }
  const repository = repoPath(env.GITHUB_REPOSITORY)
  const fetchImpl = options.fetchImpl ?? fetch
  const apiUrl = env.GITHUB_API_URL ?? 'https://api.github.com'
  const now = options.now ?? Date.now()
  const openIssues = await githubRequestAllPages(`${repository}/issues?state=open`, token, fetchImpl, apiUrl)
  const issues = openIssues.filter((issue) => !issue.pull_request)
  const trustedAuthor = env.WS_MONITOR_HISTORY_AUTHOR || 'github-actions[bot]'
  const configuredConfirmations = Number.parseInt(env.WS_INCIDENT_CONFIRMATION_FAILURES || '2', 10)
  const confirmationFailures = Number.isSafeInteger(configuredConfirmations) && configuredConfirmations >= 1
    ? Math.min(10, configuredConfirmations)
    : 2
  const allIssues = confirmationFailures > 1 || options.historyWriteFailed || (results.some((result) => result.ok === true) && openIssues.some((issue) => issue.title === METRICS_ISSUE_TITLE))
    ? await githubRequestAllPages(`${repository}/issues?state=all&sort=updated&direction=desc`, token, fetchImpl, apiUrl)
    : openIssues
  let metricsIssue = findMetricsIssue(allIssues, trustedAuthor)
  const events = []

  const errors = []
  for (const result of results) {
    if (!result.service || result.status === 'disabled' || result.status === 'not_due' || result.status === 'misconfigured') continue
    try {
    const plannedMaintenance = (options.maintenances ?? []).some((item) =>
      (item.service === result.service || item.service === 'all') && item.status !== 'completed' &&
      Date.parse(item.startsAt) <= now && Date.parse(item.endsAt) >= now,
    )
    if (plannedMaintenance && result.ok === false) continue
    if (options.historyWriteFailed && result.ok === true) {
      if (!metricsIssue) {
        metricsIssue = await githubRequest(`${repository}/issues`, token, {
          method: 'POST',
          body: JSON.stringify({ title: METRICS_ISSUE_TITLE, body: [
            '# WebSocket Monitor — raw check history', '',
            'Compact per-service daily JSON time series used by the public status page.',
            'Each sample is a real protocol probe. Availability is calculated from successful and failed executed checks; missing checks are not fabricated as uptime or downtime.',
            'Incident start/recovery timestamps are stored in the individual incident issues.',
          ].join('\n') }),
        }, fetchImpl, apiUrl)
      } else if (metricsIssue.state === 'closed') {
        await githubRequest(`${repository}/issues/${metricsIssue.number}`, token, {
          method: 'PATCH',
          body: JSON.stringify({ state: 'open' }),
        }, fetchImpl, apiUrl)
      }
      const recoveryMarker = `<!-- websocket-monitor-recovery:v1:${result.service}:${now} -->`
      await githubRequest(`${repository}/issues/${metricsIssue.number}/comments`, token, {
        method: 'POST',
        body: JSON.stringify({ body: `${recoveryMarker}\nSuccessful protocol check; durable recovery boundary because the daily history write failed.` }),
      }, fetchImpl, apiUrl)
    }
    const title = incidentTitle(result)
    let active = issues.find((issue) => issue.title === title && issue.user?.login === trustedAuthor)
    if (result.ok === false && active) {
      const confirmedAtText = active.body?.match(/- \*\*Confirmed at \(UTC\):\*\* ([^\r\n]+)/)?.[1]
      const confirmedAt = Date.parse(confirmedAtText ?? active.created_at) || now
      events.push({
        type: 'incident.opened', service: result.service, serviceName: result.name,
        timestamp: new Date(confirmedAt).toISOString(), attempts: result.attempts,
        failureCode: result.failureCode, incidentUrl: active.html_url,
      })
    } else if (result.ok === false && !active) {
      const failures = await readConsecutiveFailureRun(result.service, metricsIssue, trustedAuthor, options.maintenances, token, fetchImpl, apiUrl, now, repository)
      const failureRun = failures.length ? failures : confirmationFailures === 1
        ? [[now, 0, null, result.attempts, result.failureCode]]
        : []
      if (failureRun.length < confirmationFailures) continue
      const firstFailureAt = failureRun[failureRun.length - 1][0]
      const confirmedAt = failureRun[failureRun.length - confirmationFailures][0]
      const latestFailure = failureRun[0]
      const incidentResult = {
        ...result,
        attempts: Number.isFinite(latestFailure[3]) ? latestFailure[3] : result.attempts,
        failureCode: latestFailure[4] ?? result.failureCode,
        detectedAt: firstFailureAt,
        confirmedAt,
      }
      const openedEvent = {
        type: 'incident.opened', service: result.service, serviceName: result.name,
        timestamp: new Date(confirmedAt).toISOString(), attempts: incidentResult.attempts,
        failureCode: incidentResult.failureCode,
      }
      events.push(openedEvent)
      const created = await githubRequest(`${repository}/issues`, token, {
        method: 'POST',
        body: JSON.stringify({
          title,
          body: incidentBody(incidentResult, now),
          assignees: await assignableIncidentAssignees(env, result.service, repository, token, fetchImpl, apiUrl),
        }),
      }, fetchImpl, apiUrl)
      openedEvent.incidentUrl = created.html_url
    } else if (result.ok === true && !active) {
      const missed = await findMissedConfirmedIncident(result, metricsIssue, trustedAuthor, allIssues, options.maintenances, confirmationFailures, token, fetchImpl, apiUrl, now, repository)
      if (missed) {
        const previousFailure = missed.latestFailure
        const recoveredIncident = {
          ...result,
          attempts: Number.isFinite(previousFailure[3]) ? previousFailure[3] : result.attempts,
          failureCode: previousFailure[4] ?? 'probe_failed',
          detectedAt: missed.firstFailureAt,
          confirmedAt: missed.confirmedAt,
        }
        const openedEvent = {
          type: 'incident.opened', service: result.service, serviceName: result.name,
          timestamp: new Date(missed.confirmedAt).toISOString(),
          attempts: recoveredIncident.attempts,
          failureCode: recoveredIncident.failureCode,
        }
        events.push(openedEvent)
        active = await githubRequest(`${repository}/issues`, token, {
          method: 'POST',
          body: JSON.stringify({
            title,
            body: incidentBody(recoveredIncident, now),
            assignees: await assignableIncidentAssignees(env, result.service, repository, token, fetchImpl, apiUrl),
          }),
        }, fetchImpl, apiUrl)
        openedEvent.incidentUrl = active.html_url
        issues.unshift(active)
      }
    }

    if (result.ok === true && active) {
      const incidentMarker = `<!-- websocket-monitor-incident-recovery:v1:${active.number} -->`
      const incidentComments = await githubRequestAllPages(`${repository}/issues/${active.number}/comments`, token, fetchImpl, apiUrl)
      if (!incidentComments.some((comment) => comment.body?.includes(incidentMarker))) {
        await githubRequest(`${repository}/issues/${active.number}/comments`, token, {
          method: 'POST',
          body: JSON.stringify({ body: `${incidentMarker}\n\n## Service recovered\n\n- **Recovered at (UTC):** ${new Date(now).toISOString()}\n- **Successful check:** protocol-level health probe\n\nThe incident is being closed automatically.` }),
        }, fetchImpl, apiUrl)
      }
      if (metricsIssue) {
        const metricsMarker = `<!-- websocket-monitor-recovery:v1:${result.service}:${now} -->`
        const metricsComments = await githubRequestAllPages(`${repository}/issues/${metricsIssue.number}/comments`, token, fetchImpl, apiUrl)
        if (!metricsComments.some((comment) => comment.body?.includes(metricsMarker))) {
          await githubRequest(`${repository}/issues/${metricsIssue.number}/comments`, token, {
            method: 'POST',
            body: JSON.stringify({ body: `${metricsMarker}\nSuccessful protocol check; durable recovery boundary.` }),
          }, fetchImpl, apiUrl)
        }
      }
      await githubRequest(`${repository}/issues/${active.number}`, token, { method: 'PATCH', body: JSON.stringify({ state: 'closed', state_reason: 'completed' }) }, fetchImpl, apiUrl)
      events.push({
        type: 'incident.recovered', service: result.service, serviceName: result.name,
        timestamp: new Date(now).toISOString(), incidentUrl: active.html_url,
      })
    }
    } catch {
      errors.push({ service: result.service, reason: 'github-api-failure' })
    }
  }
  return { skipped: false, events, errors, metricsIssueNumber: metricsIssue?.number ?? null }
}

function parseSeriesComment(body) {
  const match = body?.match(/```json\s*([\s\S]*?)\s*```/)
  if (!match) return null
  try {
    const parsed = JSON.parse(match[1])
    return Array.isArray(parsed.samples) ? parsed : null
  } catch { return null }
}

function renderSeriesComment(service, date, samples) {
  return [
    SERIES_MARKER(service, date),
    `## ${service} · ${date} (UTC)`, '',
    'Cada item representa uma verificação de protocolo realmente executada: [timestamp_ms, sucesso(1/0), latência_ms, tentativas, failure_code|null].', '',
    '```json',
    JSON.stringify({ version: 1, service, date, samples }),
    '```',
  ].join('\n')
}

/** Persist every executed protocol check as a compact per-service daily series. */
export async function recordCheckHistory(results, env = process.env, options = {}) {
  const token = env.GITHUB_TOKEN
  if (!token) return { skipped: true, reason: 'missing-token' }
  const repository = repoPath(env.GITHUB_REPOSITORY)
  const fetchImpl = options.fetchImpl ?? fetch
  const apiUrl = env.GITHUB_API_URL ?? 'https://api.github.com'
  const now = options.now ?? Date.now()
  const date = new Date(now).toISOString().slice(0, 10)
  const included = results.filter((result) => result.service && typeof result.ok === 'boolean' && !['disabled', 'not_due', 'misconfigured'].includes(result.status))
  if (included.length === 0) return { skipped: true, reason: 'no-checks' }

  const trustedAuthor = env.WS_MONITOR_HISTORY_AUTHOR || 'github-actions[bot]'
  const issues = await githubRequestAllPages(`${repository}/issues?state=all&sort=updated&direction=desc`, token, fetchImpl, apiUrl)
  let metricsIssue = findMetricsIssue(issues, trustedAuthor)
  if (!metricsIssue) {
    metricsIssue = await githubRequest(`${repository}/issues`, token, {
      method: 'POST',
      body: JSON.stringify({ title: METRICS_ISSUE_TITLE, body: [
        '# WebSocket Monitor — raw check history', '',
        'Compact per-service daily JSON time series used by the public status page.',
        'Each sample is a real protocol probe. Availability is calculated from successful and failed executed checks; missing checks are not fabricated as uptime or downtime.',
        'Incident start/recovery timestamps are stored in the individual incident issues.',
      ].join('\n') }),
    }, fetchImpl, apiUrl)
  } else if (metricsIssue.state === 'closed') {
    await githubRequest(`${repository}/issues/${metricsIssue.number}`, token, {
      method: 'PATCH',
      body: JSON.stringify({ state: 'open' }),
    }, fetchImpl, apiUrl)
  }

  const dayStart = new Date(Date.UTC(
    new Date(now).getUTCFullYear(),
    new Date(now).getUTCMonth(),
    new Date(now).getUTCDate(),
  )).toISOString()
  const comments = await githubRequestAllPages(
    `${repository}/issues/${metricsIssue.number}/comments?since=${encodeURIComponent(dayStart)}`,
    token, fetchImpl, apiUrl,
  )
  const trustedComments = comments.filter((comment) => comment.user?.login === trustedAuthor)
  const writes = []
  const errors = []
  for (const result of included) {
    try {
    const marker = SERIES_MARKER(result.service, date)
    const existing = trustedComments.find((comment) => comment.body?.includes(marker))
    const current = existing ? parseSeriesComment(existing.body) : null
    const samples = current?.samples ?? []
    if (!samples.some((item) => item[0] === now)) {
      samples.push([now, result.ok ? 1 : 0, Number.isFinite(result.elapsedMs) ? Math.max(0, Math.round(result.elapsedMs)) : null, Number.isFinite(result.attempts) ? result.attempts : null, result.failureCode ?? null])
    }
    samples.sort((a, b) => a[0] - b[0])
    const body = renderSeriesComment(result.service, date, samples.slice(-500))
    if (existing) {
      await githubRequest(`/repos/${env.GITHUB_REPOSITORY}/issues/comments/${existing.id}`, token, { method: 'PATCH', body: JSON.stringify({ body }) }, fetchImpl, apiUrl)
      writes.push({ service: result.service, action: 'updated' })
    } else {
      const created = await githubRequest(`${repository}/issues/${metricsIssue.number}/comments`, token, { method: 'POST', body: JSON.stringify({ body }) }, fetchImpl, apiUrl)
      trustedComments.unshift(created)
      writes.push({ service: result.service, action: 'created' })
    }
    } catch {
      errors.push(result.service)
    }
  }
  return { skipped: false, issueNumber: metricsIssue.number, writes, errors }
}

export async function recordDailySnapshot(results, env = process.env, options = {}) {
  return recordCheckHistory(results, env, options)
}

export async function publishGitHubHistory(results, env = process.env, options = {}) {
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPOSITORY) return { skipped: true }
  let maintenances = options.maintenances
  if (!maintenances) {
    try {
      const file = await readFile(new URL('../status-page/maintenance.json', import.meta.url), 'utf8')
      maintenances = JSON.parse(file).maintenances ?? []
    } catch { maintenances = [] }
  }
  const outcomes = { incidents: null, history: null, notifications: [], errors: [] }
  let historyWriteFailed = false
  try {
    outcomes.history = await recordCheckHistory(results, env, options)
    if (outcomes.history.errors?.length) {
      historyWriteFailed = true
      outcomes.errors.push(...outcomes.history.errors.map((service) => `history-write-failed:${service}`))
    }
  }
  catch {
    historyWriteFailed = true
    outcomes.errors.push('history-write-failed')
  }
  try {
    outcomes.incidents = await syncIncidents(results, env, { ...options, maintenances, historyWriteFailed })
    outcomes.errors.push(...(outcomes.incidents.errors ?? []).map((item) => `incident-sync-failed:${item.service}`))
    const metricsIssueNumber = outcomes.history?.issueNumber ?? outcomes.incidents.metricsIssueNumber
    const outbox = await syncNotificationOutbox(outcomes.incidents.events ?? [], metricsIssueNumber, env, options)
    outcomes.notifications = outbox.results
    outcomes.errors.push(...outbox.errors)
  } catch { outcomes.errors.push('incident-sync-failed') }
  if (outcomes.errors.length) throw new Error('GitHub incident/history synchronization was incomplete')
  return outcomes
}
