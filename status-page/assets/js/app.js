import { applyServiceFreshness } from './freshness.js'

const $ = (selector) => document.querySelector(selector)
let latestRequestId = 0
let lastSnapshot = null

const statusLabels = { disabled: 'Desativado', operational: 'Operacional', degraded: 'Desempenho degradado', down: 'Indisponível', maintenance: 'Em manutenção', unknown: 'Sem dados recentes' }
const safeStatus = (value) => Object.hasOwn(statusLabels, value) ? value : 'unknown'
function safeIncidentUrl(value) {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && url.hostname === 'github.com' && /^\/[^/]+\/[^/]+\/issues\/\d+$/.test(url.pathname) ? url.href : null
  } catch { return null }
}
function createElement(tag, className, text) {
  const element = document.createElement(tag)
  if (className) element.className = className
  if (text !== undefined && text !== null) element.textContent = String(text)
  return element
}

function createSvgElement(tag, attributes = {}) {
  const element = document.createElementNS('http://www.w3.org/2000/svg', tag)
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value))
  return element
}
const number = (value) => value == null ? '—' : new Intl.NumberFormat('pt-BR').format(value)
const percent = (value) => value == null ? 'Coletando dados' : `${value.toFixed(3).replace('.', ',')}%`
const dateTime = (value) => value ? new Intl.DateTimeFormat('pt-BR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'UTC' }).format(new Date(value)) + ' UTC' : '—'

function applyFreshness(status, maintenances = []) {
  const now = Date.now()
  const services = (status.services ?? []).map((service) => applyServiceFreshness(service, now, maintenances))
  const priority = ['down', 'degraded', 'unknown', 'maintenance', 'operational']
  const overallStatus = priority.find((candidate) => services.some((service) => service.status === candidate)) ?? 'unknown'
  return { ...status, services, overallStatus }
}

function renderOverall(status, services) {
  const order = ['down', 'degraded', 'unknown', 'maintenance', 'operational']
  const overall = order.find((candidate) => services.some((service) => service.status === candidate)) ?? status
  const pendingConfirmation = services.some((service) => service.statusReason === 'pending-confirmation')
  const copy = {
    operational: ['Todos os sistemas operacionais', 'Os serviços monitorados estão respondendo normalmente.'],
    degraded: ['Desempenho degradado', 'Um ou mais serviços estão respondendo, mas com latência elevada.'],
    down: ['Interrupção em andamento', 'Um ou mais serviços não passaram na verificação de protocolo.'],
    maintenance: ['Manutenção em andamento', 'Há serviços em uma janela de manutenção programada.'],
    unknown: pendingConfirmation
      ? ['Falha isolada em confirmação', 'Uma verificação falhou. Aguardando a próxima amostra antes de confirmar uma interrupção.']
      : ['Status parcialmente desconhecido', 'Ainda não há amostras recentes suficientes para todos os serviços.'],
  }[overall]
  const dot = createElement('span', 'status-dot')
  dot.classList.add(overall)
  const content = createElement('div')
  content.append(createElement('strong', '', copy[0]), createElement('p', '', copy[1]))
  $('#overall').replaceChildren(dot, content)
}

function renderServices(services) {
  $('#service-count').textContent = `${services.length} serviços`
  const cards = services.map((service) => {
    const metrics = service.uptime ?? {}
    const card = createElement('article', 'service-card')
    const top = createElement('div', 'service-top')
    top.append(createElement('span', 'service-name', service.name))
    const status = safeStatus(service.status)
    top.append(createElement('span', `status-pill ${status}`, service.statusReason === 'pending-confirmation' ? 'Falha pendente de confirmação' : statusLabels[status]))
    const metricGrid = createElement('div', 'service-metrics')
    for (const key of ['24h', '7d', '30d']) {
      const metric = createElement('div', 'metric')
      metric.append(createElement('strong', '', percent(metrics[key]?.uptime)))
      metric.append(createElement('span', '', `Uptime ${key} · ${metrics[key]?.checks ?? 0} checks`))
      metricGrid.append(metric)
    }
    const latency = service.latencyMs == null ? '—' : `${number(service.latencyMs)} ms`
    const foot1 = createElement('div', 'service-foot')
    foot1.append(createElement('span', '', `Latência atual: ${latency}`), createElement('span', '', `${service.uptime?.['24h']?.checks ?? 0} verificações / 24h`))
    const foot2 = createElement('div', 'service-foot')
    foot2.append(createElement('span', '', 'Última verificação'), createElement('span', '', dateTime(service.lastCheckedAt)))
    card.append(top, metricGrid, foot1, foot2)
    return card
  })
  $('#services').replaceChildren(...cards)
}

function lineChart(service, samples) {
  const values = samples.filter((sample) => sample[0] >= Date.now() - 24 * 3600_000 && sample[1] === 1 && Number.isFinite(sample[2]))
  const width = 520, height = 135, left = 34, right = 8, top = 10, bottom = 22
  const max = Math.max(100, ...values.map((sample) => sample[2])) * 1.15
  const x = (timestamp) => left + ((timestamp - (Date.now() - 24 * 3600_000)) / (24 * 3600_000)) * (width - left - right)
  const y = (latency) => top + (1 - latency / max) * (height - top - bottom)
  const points = values.map((sample) => [x(sample[0]), y(sample[2])])
  const path = points.map((point, index) => `${index ? 'L' : 'M'}${point[0].toFixed(1)},${point[1].toFixed(1)}`).join(' ')
  const card = createElement('article', 'chart-card')
  card.append(createElement('h3', '', service.name))
  card.append(createElement('p', '', `${values.length} medições · média ${service.latency24h?.averageMs == null ? '—' : number(service.latency24h.averageMs) + ' ms'} · P95 ${service.latency24h?.p95Ms == null ? '—' : number(service.latency24h.p95Ms) + ' ms'}`))
  const svg = createSvgElement('svg', { class: 'chart', viewBox: `0 0 ${width} ${height}`, role: 'img', 'aria-label': `Histórico de latência de ${service.name} nas últimas 24 horas` })
  const middle = (height + top - bottom) / 2
  svg.append(
    createSvgElement('line', { class: 'gridline', x1: left, y1: top, x2: width - right, y2: top }),
    createSvgElement('line', { class: 'gridline', x1: left, y1: middle, x2: width - right, y2: middle }),
    createSvgElement('line', { class: 'gridline', x1: left, y1: height - bottom, x2: width - right, y2: height - bottom }),
  )
  const maxLabel = createSvgElement('text', { class: 'axis-label', x: 0, y: top + 3 })
  maxLabel.textContent = number(Math.round(max))
  const zeroLabel = createSvgElement('text', { class: 'axis-label', x: 0, y: height - bottom + 3 })
  zeroLabel.textContent = '0 ms'
  svg.append(maxLabel, zeroLabel, createSvgElement('path', { class: 'line', d: path }))
  const startLabel = createSvgElement('text', { class: 'axis-label', x: left, y: height - 4 })
  startLabel.textContent = '-24h'
  const nowLabel = createSvgElement('text', { class: 'axis-label', x: width - right, y: height - 4, 'text-anchor': 'end' })
  nowLabel.textContent = 'agora'
  svg.append(startLabel, nowLabel)
  card.append(svg)
  return card
}

function renderLatency(services, history) {
  $('#latency-charts').replaceChildren(...services.map((service) => lineChart(service, history.services?.[service.id] ?? [])))
}

function renderUptime(services, history) {
  const cards = services.map((service) => {
    const samples = history.services?.[service.id] ?? []
    const card = createElement('article', 'history-card')
    const head = createElement('div', 'history-head')
    head.append(createElement('strong', '', service.name), createElement('span', 'uptime-value', percent(service.uptime?.['30d']?.uptime)))
    const bars = createElement('div', 'uptime-bars')
    bars.setAttribute('role', 'img')
    bars.setAttribute('aria-label', `Disponibilidade diária de ${service.name} nos últimos 30 dias`)
    for (let index = 0; index < 30; index += 1) {
      const todayUtc = new Date()
      const start = Date.UTC(todayUtc.getUTCFullYear(), todayUtc.getUTCMonth(), todayUtc.getUTCDate()) - (29 - index) * 86400_000
      const end = start + 86400_000
      const maintenance = (history.maintenances ?? []).filter((item) => (item.service === service.id || item.service === 'all') && item.excludeFromUptime !== false)
      const day = samples.filter((sample) => sample[0] >= start && sample[0] < end && !maintenance.some((item) => sample[0] >= Date.parse(item.startsAt) && sample[0] <= Date.parse(item.endsAt)))
      const up = day.filter((sample) => sample[1] === 1).length
      const down = day.filter((sample) => sample[1] === 0).length
      const total = up + down
      const cls = !total ? 'empty' : down === 0 ? 'good' : up === 0 ? 'bad' : 'partial'
      const bar = createElement('span', `uptime-bar ${cls}`)
      bar.setAttribute('title', `${new Date(start).toLocaleDateString('pt-BR', { timeZone: 'UTC' })}: ${total ? ((up / total) * 100).toFixed(2) + '% (' + total + ' verificações)' : 'sem dados'}`)
      bars.append(bar)
    }
    const legend = createElement('div', 'history-legend')
    const legendItems = [
      ['#238636', '100% das verificações OK'],
      ['#d29922', 'Falhas registradas'],
      ['#343c46', 'Sem amostras'],
    ]
    for (const [color, label] of legendItems) {
      const item = createElement('span')
      const dot = createElement('i', 'legend-dot')
      dot.style.background = color
      item.append(dot, document.createTextNode(label))
      legend.append(item)
    }
    card.append(head, bars, legend)
    return card
  })
  $('#uptime-history').replaceChildren(...cards)
}

function renderMaintenances(items) {
  const now = Date.now()
  const visible = items.filter((item) => item.status !== 'completed' && Date.parse(item.endsAt) >= now).sort((a, b) => Date.parse(a.startsAt) - Date.parse(b.startsAt))
  if (!visible.length) {
    $('#maintenances').replaceChildren(createElement('p', 'empty', 'Nenhuma manutenção programada publicada.'))
    return
  }
  const cards = visible.map((item) => {
    const card = createElement('article', 'notice-card')
    const content = createElement('div')
    content.append(
      createElement('strong', '', item.title),
      createElement('p', '', item.description ?? ''),
      createElement('p', '', `${item.service === 'all' ? 'Todos os serviços' : item.service} · ${dateTime(item.startsAt)} – ${dateTime(item.endsAt)}`),
    )
    const state = createElement('span', 'status-pill maintenance', Date.parse(item.startsAt) <= now ? 'Em andamento' : 'Programada')
    card.append(content, state)
    return card
  })
  $('#maintenances').replaceChildren(...cards)
}

function renderIncidents(incidents) {
  $('#incident-count').textContent = `${incidents.length} registros`
  if (!incidents.length) {
    $('#incidents').replaceChildren(createElement('p', 'empty', 'Nenhum incidente registrado no histórico.'))
    return
  }
  const cards = incidents.slice(0, 30).map((item) => {
    const card = createElement('article', 'incident-card')
    const content = createElement('div')
    const title = createElement('strong')
    const url = safeIncidentUrl(item.url)
    if (url) {
      const link = createElement('a', '', item.title)
      link.setAttribute('href', url)
      link.setAttribute('target', '_blank')
      link.setAttribute('rel', 'noopener noreferrer')
      title.append(link)
    } else {
      title.textContent = String(item.title ?? '')
    }
    const details = createElement('p', '', `${item.serviceName ?? 'Serviço'} · Início: ${dateTime(item.startedAt)} · ${item.duration ?? 'Duração em andamento'}${item.failureCode ? ' · Diagnóstico: ' + item.failureCode : ''}`)
    content.append(title, details)
    const resolved = item.state === 'resolved'
    const dismissed = item.state === 'dismissed'
    const state = createElement('span', `incident-state ${resolved ? 'resolved' : ''}`, resolved ? 'RESOLVIDO' : dismissed ? 'ENCERRADO MANUALMENTE' : 'EM ANDAMENTO')
    card.append(content, state)
    return card
  })
  $('#incidents').replaceChildren(...cards)
}

function renderBadges(badges) {
  const items = []
  for (const badge of badges) {
    if (typeof badge.path !== 'string' || !/^\.\/badges\/[a-z0-9-]+\.svg$/i.test(badge.path)) continue
    const url = new URL(badge.path, document.baseURI)
    if (url.origin !== location.origin) continue
    const item = createElement('div', 'badge-item')
    const image = createElement('img')
    image.setAttribute('src', url.href)
    image.setAttribute('alt', String(badge.label ?? ''))
    const code = createElement('code', '', `![${badge.label ?? ''}](${url.href})`)
    item.append(image, code)
    items.push(item)
  }
  $('#badges').replaceChildren(...items)
}

function renderSnapshot(snapshot) {
  const freshStatus = applyFreshness(snapshot.status, snapshot.maintenance.maintenances ?? [])
  renderOverall(freshStatus.overallStatus, freshStatus.services)
  renderServices(freshStatus.services)
  renderLatency(freshStatus.services, snapshot.history)
  renderUptime(freshStatus.services, snapshot.history)
  renderMaintenances(snapshot.maintenance.maintenances ?? [])
  renderIncidents(snapshot.incidents.incidents ?? [])
  renderBadges(snapshot.status.badges ?? [])
  $('#updated-at').textContent = dateTime(snapshot.status.generatedAt)
}

async function load() {
  const requestId = ++latestRequestId
  $('#refresh').disabled = true
  try {
    const [status, history, incidents, maintenance] = await Promise.all(['status.json','history.json','incidents.json','../maintenance.json'].map(async (file) => {
      const url = file === '../maintenance.json' ? new URL('../../maintenance.json', import.meta.url) : new URL(`../../data/${file}`, import.meta.url)
      const response = await fetch(url, { cache: 'no-store' })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return response.json()
    }))
    if (requestId !== latestRequestId) return
    lastSnapshot = { status, history, incidents, maintenance }
    renderSnapshot(lastSnapshot)
  } catch {
    if (requestId !== latestRequestId) return
    if (lastSnapshot) {
      // Re-evaluate sample age even when the latest network refresh fails.
      renderSnapshot(lastSnapshot)
      $('#overall').append(createElement('span', 'muted', ' · Falha ao atualizar'))
    } else {
      const dot = createElement('span', 'status-dot unknown')
      const content = createElement('div')
      content.append(createElement('strong', '', 'Status não verificado'), createElement('p', '', 'Não foi possível obter dados atuais. Verifique sua conexão e tente novamente.'))
      $('#overall').replaceChildren(dot, content)
    }
  } finally {
    if (requestId === latestRequestId) $('#refresh').disabled = false
  }
}

$('#refresh').addEventListener('click', load)

let deferredInstallPrompt = null
const installButton = $('#install-app')
window.addEventListener('beforeinstallprompt', (event) => {
  event.preventDefault()
  deferredInstallPrompt = event
  if (installButton) installButton.hidden = false
})
installButton?.addEventListener('click', async () => {
  if (!deferredInstallPrompt) return
  deferredInstallPrompt.prompt()
  await deferredInstallPrompt.userChoice
  deferredInstallPrompt = null
  installButton.hidden = true
})
window.addEventListener('appinstalled', () => {
  deferredInstallPrompt = null
  if (installButton) installButton.hidden = true
})

if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('./sw.js').catch(() => {})
}

load()
setInterval(load, 60_000)
