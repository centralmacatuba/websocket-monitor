import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'

async function loadWorker(fetchImpl = async () => new Response('network', { status: 200 })) {
  const source = await readFile(new URL('../status-page/sw.js', import.meta.url), 'utf8')
  const listeners = new Map()
  const cacheCalls = []
  const cache = {
    addAll: async () => {},
    put: async (request) => { cacheCalls.push(request.url) },
  }
  const cacheStorage = {
    open: async () => cache,
    keys: async () => ['old-cache', 'cm-websocket-monitor-shell-v1'],
    delete: async () => true,
    match: async (request) => request === './offline.html' ? new Response('offline') : undefined,
  }
  const self = {
    location: { origin: 'https://status.example.test' },
    clients: { claim: async () => {} },
    addEventListener: (name, callback) => listeners.set(name, callback),
    skipWaiting: async () => {},
  }
  runInNewContext(source, { self, caches: cacheStorage, fetch: fetchImpl, URL, Response, Promise })
  return { listeners, cacheCalls }
}

test('service worker never caches dynamic status, badge, or maintenance data', async () => {
  const fetchCalls = []
  const worker = await loadWorker(async (request, options) => {
    fetchCalls.push({ url: request.url, options })
    return new Response('fresh-data')
  })
  const handler = worker.listeners.get('fetch')
  for (const path of ['/data/status.json', '/badges/overall.svg', '/maintenance.json']) {
    let responsePromise
    handler({
      request: { method: 'GET', url: `https://status.example.test${path}`, mode: 'cors' },
      respondWith: (promise) => { responsePromise = promise },
    })
    assert.equal(await (await responsePromise).text(), 'fresh-data')
  }
  assert.equal(fetchCalls.length, 3)
  assert.ok(fetchCalls.every((call) => call.options.cache === 'no-store'))
  assert.deepEqual(worker.cacheCalls, [])
})

test('service worker revalidates same-origin static assets and caches successful responses', async () => {
  const worker = await loadWorker(async () => ({ ok: true, type: 'basic', clone: () => ({}), text: async () => 'fresh-shell' }))
  let responsePromise
  worker.listeners.get('fetch')({
    request: { method: 'GET', url: 'https://status.example.test/assets/css/styles.css', mode: 'cors' },
    respondWith: (promise) => { responsePromise = promise },
  })
  assert.equal(await (await responsePromise).text(), 'fresh-shell')
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(worker.cacheCalls, ['https://status.example.test/assets/css/styles.css'])
})

test('service worker leaves non-GET and cross-origin requests untouched', async () => {
  const worker = await loadWorker()
  let responded = false
  const handler = worker.listeners.get('fetch')
  handler({ request: { method: 'POST', url: 'https://status.example.test/api', mode: 'cors' }, respondWith: () => { responded = true } })
  handler({ request: { method: 'GET', url: 'https://other.example.test/data/status.json', mode: 'cors' }, respondWith: () => { responded = true } })
  assert.equal(responded, false)
})

test('reusable status workflow and caller retain least-privilege publication permissions', async () => {
  const caller = await readFile(new URL('../.github/workflows/websocket-monitor.yml', import.meta.url), 'utf8')
  const reusable = await readFile(new URL('../.github/workflows/status-page.yml', import.meta.url), 'utf8')
  assert.match(caller, /uses: \.\/\.github\/workflows\/status-page\.yml/)
  assert.match(caller, /pages: write/)
  assert.match(caller, /id-token: write/)
  assert.match(reusable, /workflow_call:/)
  assert.match(reusable, /uses: actions\/deploy-pages@/)
  assert.match(reusable, /pages: write/)
  assert.match(reusable, /id-token: write/)
  assert.doesNotMatch(reusable, /actions: read/)
  assert.match(reusable, /persist-credentials: false/)
})

test('navigation falls back to the offline page when the network is unavailable', async () => {
  const worker = await loadWorker(async () => { throw new Error('offline') })
  let responsePromise
  worker.listeners.get('fetch')({
    request: { method: 'GET', url: 'https://status.example.test/', mode: 'navigate' },
    respondWith: (promise) => { responsePromise = promise },
  })
  assert.equal(await (await responsePromise).text(), 'offline')
})

test('status page does not use HTML string injection sinks for dynamic data', async () => {
  const app = await readFile(new URL('../status-page/assets/js/app.js', import.meta.url), 'utf8')
  assert.doesNotMatch(app, /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/)
  assert.match(app, /let latestRequestId = 0/)
  assert.match(app, /let lastSnapshot = null/)
  assert.match(app, /applyFreshness\(snapshot\.status, snapshot\.maintenance\.maintenances/)
  assert.match(app, /textContent/)
  assert.match(app, /setAttribute/)
})
