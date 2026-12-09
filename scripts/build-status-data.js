import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildServiceSummary, makeBadgeSvg, effectiveIntervalMinutes } from '../src/status-data.js'
import { findMetricsIssue } from '../src/metrics.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const config = JSON.parse(await readFile(resolve(root, 'status-page/config.json'), 'utf8'))
const maintenanceConfig = JSON.parse(await readFile(resolve(root, 'status-page/maintenance.json'), 'utf8'))
const token = process.env.GITHUB_TOKEN
if (!token) throw new Error('GITHUB_TOKEN is required to build public status data.')

const apiBase = process.env.GITHUB_API_URL ?? 'https://api.github.com'
const headers = { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28' }

async function api(path) {
  const response = await fetch(`${apiBase}${path}`, { headers })
  if (!response.ok) throw new Error(`GitHub API request failed: ${response.status}`)
  return response.json()
}

async function allPages(path) {
  const items = []
  for (let page = 1; ; page += 1) {
    const separator = path.includes('?') ? '&' : '?'
    const batch = await api(`${path}${separator}per_page=100&page=${page}`)
    items.push(...batch)
    if (batch.length < 100) return items
  }
}

const repository = config.repository
if (!/^[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error('Invalid repository in status-page/config.json')
const repoPath = `/repos/${repository}`
const issues = await allPages(`${repoPath}/issues?state=all&sort=updated&direction=desc`)
const trustedAuthor = process.env.WS_MONITOR_HISTORY_AUTHOR || 'github-actions[bot]'
const metricsIssue = findMetricsIssue(issues, trustedAuthor)
const now = Date.now()
const samplesByService = Object.fromEntries(config.services.map((service) => [service.id, []]))
const latestRecoveryByService = Object.fromEntries(config.services.map((service) => [service.id, 0]))

if (metricsIssue) {
  const comments = await allPages(`${repoPath}/issues/${metricsIssue.number}/comments`)
  for (const comment of comments) {
    if (comment.user?.login !== trustedAuthor) continue
    const recovery = comment.body?.match(/<!-- websocket-monitor-recovery:v1:([a-z0-9_-]+):(\d+) -->/)
    if (recovery && latestRecoveryByService[recovery[1]] !== undefined) {
      latestRecoveryByService[recovery[1]] = Math.max(latestRecoveryByService[recovery[1]], Number(recovery[2]))
    }
    const marker = comment.body?.match(/websocket-monitor-series:v1:([a-z0-9_-]+):(\d{4}-\d{2}-\d{2})/)
    if (!marker || !samplesByService[marker[1]]) continue
    const payload = comment.body.match(/\`\`\`json\s*([\s\S]*?)\s*\`\`\`/)
    if (!payload) continue
    try {
      const parsed = JSON.parse(payload[1])
      if (parsed.version !== 1 || parsed.service !== marker[1] || !Array.isArray(parsed.samples)) continue
      for (const sample of parsed.samples) {
        if (Array.isArray(sample) && Number.isFinite(sample[0]) && sample[0] <= now
          && (sample[1] === 0 || sample[1] === 1)) samplesByService[marker[1]].push(sample)
      }
    } catch { /* Ignore malformed or manually edited history comments. */ }
  }
}

for (const id of Object.keys(samplesByService)) {
  const unique = new Map(samplesByService[id].map((sample) => [sample[0], sample]))
  samplesByService[id] = [...unique.values()].sort((a, b) => a[0] - b[0])
}

const validServiceIds = new Set([...config.services.map((service) => service.id), 'all'])
const maintenances = (maintenanceConfig.maintenances ?? []).map((item) => {
  const startsAt = Date.parse(item?.startsAt)
  const endsAt = Date.parse(item?.endsAt)
  if (!item || !validServiceIds.has(item.service) || !Number.isFinite(startsAt) || !Number.isFinite(endsAt) || startsAt >= endsAt) {
    throw new Error('Invalid maintenance entry in status-page/maintenance.json')
  }
  if (item.status !== undefined && !['scheduled', 'in_progress', 'completed'].includes(item.status)) {
    throw new Error('Maintenance status must be scheduled, in_progress, or completed')
  }
  if (item.excludeFromUptime !== undefined && typeof item.excludeFromUptime !== 'boolean') {
    throw new Error('Maintenance excludeFromUptime must be a boolean')
  }
  return item
})
const globalInterval = effectiveIntervalMinutes(process.env.WS_MONITOR_INTERVAL_MINUTES ?? config.expectedIntervalMinutes ?? 5)
const configuredConfirmations = Number.parseInt(process.env.WS_INCIDENT_CONFIRMATION_FAILURES ?? '2', 10)
const incidentConfirmationFailures = Number.isSafeInteger(configuredConfirmations) && configuredConfirmations >= 1
  ? Math.min(10, configuredConfirmations)
  : 2
const enabledSettings = {
  'mcraft-p2p': ['MCRAFT_P2P_MONITOR_ENABLED', 'MCRAFT_P2P_URL_CONFIGURED'],
  'eaglercraft-relay': ['EAGLERCRAFT_RELAY_MONITOR_ENABLED', 'EAGLERCRAFT_RELAY_URL_CONFIGURED'],
  'mcraft-p2p-peerjs': ['MCRAFT_P2P_PEERJS_MONITOR_ENABLED', 'MCRAFT_P2P_PEERJS_URL_CONFIGURED'],
  'eaglercraft-wisp': ['EAGLERCRAFT_WISP_MONITOR_ENABLED', 'EAGLERCRAFT_WISP_URL_CONFIGURED'],
  'minecraft-paper': ['MINECRAFT_PAPER_MONITOR_ENABLED', 'MINECRAFT_PAPER_TARGET_CONFIGURED'],
  'eaglerxpaper': ['EAGLERXPAPER_MONITOR_ENABLED', 'EAGLERXPAPER_URL_CONFIGURED'],
  'mcraft-websocket-proxy-paper': ['MCRAFT_WEBSOCKET_PROXY_PAPER_MONITOR_ENABLED', 'MCRAFT_WEBSOCKET_PROXY_PAPER_URL_CONFIGURED'],
  'mwc-proxy': ['MWC_PROXY_MONITOR_ENABLED', 'MWC_PROXY_URL_CONFIGURED'],
}
const parseToggle = (value, fallback) => {
  if (typeof value !== 'string' || value.trim() === '') return fallback
  if (['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase())) return true
  if (['0', 'false', 'no', 'off'].includes(value.trim().toLowerCase())) return false
  return fallback
}
const services = config.services.map((service) => {
  const [toggleKey, urlConfiguredKey] = enabledSettings[service.id] ?? []
  const enabled = parseToggle(process.env[toggleKey], parseToggle(process.env[urlConfiguredKey], true))
  return buildServiceSummary(
  {
    ...service,
    enabled,
    expectedIntervalMinutes: effectiveIntervalMinutes(process.env[service.intervalVariable], globalInterval),
    incidentConfirmationFailures,
    latestRecoveryAt: latestRecoveryByService[service.id],
  },
  samplesByService[service.id],
  now,
  maintenances.filter((item) => item.service === service.id || item.service === 'all'),
  )
})
const priority = ['down', 'degraded', 'unknown', 'maintenance', 'operational']
const activeServices = services.filter((service) => service.status !== 'disabled')
const overallStatus = priority.find((status) => activeServices.some((service) => service.status === status)) ?? 'unknown'
const badgeColor = { disabled: '#6e7781', operational: '#238636', degraded: '#9a6700', down: '#cf222e', maintenance: '#0969da', unknown: '#6e7781' }
const badgeText = { disabled: 'disabled', operational: 'operational', degraded: 'degraded', down: 'down', maintenance: 'maintenance', unknown: 'no data' }
const badgeEntries = [
  { id: 'overall', label: 'status', status: overallStatus },
  ...services.map((service) => ({ id: service.id, label: service.id, status: service.status })),
]
const badges = []
await mkdir(resolve(root, 'status-page/data'), { recursive: true })
await mkdir(resolve(root, 'status-page/badges'), { recursive: true })

for (const badge of badgeEntries) {
  const path = `./badges/${badge.id}.svg`
  await writeFile(resolve(root, 'status-page', 'badges', `${badge.id}.svg`), makeBadgeSvg(badge.label, badgeText[badge.status], badgeColor[badge.status]))
  badges.push({ id: badge.id, label: badge.label, status: badge.status, path })
}

const status = {
  schemaVersion: 1,
  generatedAt: new Date(now).toISOString(),
  overallStatus,
  services,
  badges,
  samplePolicy: 'availability-is-based-on-executed-protocol-checks-only',
}
const history = {
  schemaVersion: 1,
  generatedAt: new Date(now).toISOString(),
  window: '30d',
  services: samplesByService,
  maintenances,
}
const incidents = issues
  .filter((issue) => !issue.pull_request && issue.user?.login === trustedAuthor && issue.title?.startsWith('[WebSocket Monitor][DOWN]'))
  .map((issue) => {
    const serviceId = issue.title.match(/\[DOWN\]\[([^\]]+)\]/)?.[1] ?? null
    const detectedAt = issue.body?.match(/- \*\*Detected at \(UTC\):\*\* ([^\r\n]+)/)?.[1]
    const startedAt = detectedAt && Number.isFinite(Date.parse(detectedAt)) ? new Date(detectedAt).toISOString() : issue.created_at
    const closedAt = issue.closed_at
    const durationMs = closedAt ? Math.max(0, Date.parse(closedAt) - Date.parse(startedAt)) : Math.max(0, now - Date.parse(startedAt))
    const minutes = Math.floor(durationMs / 60_000)
    const duration = minutes >= 1440 ? `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h` : minutes >= 60 ? `${Math.floor(minutes / 60)}h ${minutes % 60}min` : `${minutes}min`
    return {
      number: issue.number,
      title: issue.title.replace(/^\[WebSocket Monitor\]\[DOWN\]\[[^\]]+\]\s*/, ''),
      service: serviceId,
      serviceName: config.services.find((service) => service.id === serviceId)?.name ?? serviceId,
      state: issue.state === 'open' ? 'open' : (latestRecoveryByService[serviceId] >= Date.parse(closedAt) - 60_000 ? 'resolved' : 'dismissed'),
      startedAt,
      closedAt,
      duration,
      url: issue.html_url,
      failureCode: issue.body?.match(/- \*\*Diagnostic:\*\* ([a-z_]+)/)?.[1] ?? null,
    }
  })
  .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))

const outputs = [
  ['status-page/data/status.json', status],
  ['status-page/data/history.json', history],
  ['status-page/data/incidents.json', { schemaVersion: 1, generatedAt: new Date(now).toISOString(), incidents }],
]
for (const [path, value] of outputs) {
  const target = resolve(root, path)
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, `${JSON.stringify(value, null, 2)}\n`)
}

console.log(`Built status data: ${services.length} services, ${Object.values(samplesByService).reduce((sum, items) => sum + items.length, 0)} real samples, ${incidents.length} incidents.`)
