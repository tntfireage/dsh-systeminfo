/**
 * End-to-end integration test: the *real* `systemInfo` service behind the real
 * HTTP router on a throwaway `node:http` server (no DSH profile, no install).
 *
 * This is the in-process equivalent of the local harness: it proves the
 * collectors and the router compose into a contract-valid `/systeminfo/*`
 * surface (ARCHITECTURE.md §5 + §6) without depending on the desktop profile.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import { createRequestHandler } from '../src/host/http.js'
import { createSystemInfoService } from '../src/host/service.js'
import { PATHS, startServer, validateSnapshot } from './helpers.mjs'

const BASE_PATH = '/systeminfo'

test('real service + real router expose a contract-valid dashboard and API', async (t) => {
  const service = createSystemInfoService({}, { sampleMs: 250, energySampleMs: 1000, maxProcesses: 60 })
  t.after(() => service.dispose())

  const handler = createRequestHandler({
    service,
    basePath: BASE_PATH,
    config: { maxProcesses: 60, publicDashboard: true, webDir: PATHS.srcWeb },
  })
  const server = await startServer((req, res) => handler(req, res))
  t.after(() => server.close())
  const base = `${server.origin}${BASE_PATH}`

  // --- dashboard page + assets -------------------------------------------------
  const page = await fetch(`${base}/`)
  assert.equal(page.status, 200)
  assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8')
  const html = await page.text()
  assert.ok(html.includes('dashboard.js') && html.includes('dashboard.css'))
  assert.match(html, /<html[^>]*lang=/i)
  for (const asset of ['dashboard.css', 'dashboard.js']) {
    const response = await fetch(`${base}/${asset}`)
    assert.equal(response.status, 200, asset)
    assert.ok((await response.text()).length > 500, `${asset} body`)
  }

  // --- health ------------------------------------------------------------------
  const healthResponse = await fetch(`${base}/api/health`)
  assert.equal(healthResponse.status, 200)
  const health = await healthResponse.json()
  assert.equal(health.ok, true)
  assert.equal(health.name, 'dsh-systeminfo')
  assert.equal(typeof health.pid, 'number')
  assert.equal(typeof health.uptimeSec, 'number')
  assert.equal(health.platform, process.platform)

  // --- snapshot: full §6 validation on live host data --------------------------
  const snapshotResponse = await fetch(`${base}/api/snapshot?processLimit=10&processSort=cpu`)
  assert.equal(snapshotResponse.status, 200)
  assert.equal(snapshotResponse.headers.get('content-type'), 'application/json; charset=utf-8')
  assert.equal(snapshotResponse.headers.get('cache-control'), 'no-store')
  assert.equal(snapshotResponse.headers.get('x-content-type-options'), 'nosniff')
  const snapshot = await snapshotResponse.json()
  const errors = validateSnapshot(snapshot, { processLimit: 10 })
  assert.deepEqual(errors, [], `live snapshot contract violations:\n${errors.join('\n')}`)
  assert.ok(snapshot.host.hostname.length > 0)
  assert.ok(snapshot.host.cpuCount > 0)
  assert.equal(snapshot.cpu.perCore.length, snapshot.host.cpuCount)
  assert.ok(snapshot.disks.length > 0)
  assert.ok(snapshot.processes.length > 0)

  // --- per-source endpoints ----------------------------------------------------
  for (const endpoint of ['processes?sort=memory&limit=5', 'energy?limit=5', 'disks', 'cpu', 'memory', 'gpu', 'users']) {
    const response = await fetch(`${base}/api/${endpoint}`)
    assert.equal(response.status, 200, endpoint)
    const body = await response.json()
    assert.equal(body.ok, true, endpoint)
    assert.ok(!Number.isNaN(Date.parse(body.generatedAt)), `${endpoint} generatedAt`)
  }

  // Process ranking is verified end-to-end (real collector order preserved).
  const memoryPage = await (await fetch(`${base}/api/processes?sort=memory&limit=8`)).json()
  let previousRss = Infinity
  for (const row of memoryPage.rows) {
    assert.ok(row.rssBytes <= previousRss, 'memory rows are rssBytes-descending')
    previousRss = row.rssBytes
  }

  // --- hardening ---------------------------------------------------------------
  const head = await fetch(`${base}/api/snapshot`, { method: 'HEAD' })
  assert.equal(head.status, 200)
  assert.equal(await head.text(), '')

  const post = await fetch(`${base}/api/snapshot`, { method: 'POST' })
  assert.equal(post.status, 405)

  const bad = await fetch(`${base}/api/processes?sort=bogus`)
  assert.equal(bad.status, 400)
  assert.equal((await bad.json()).error.code, 'invalid-query')

  const missing = await fetch(`${base}/api/nope`)
  assert.equal(missing.status, 404)

  // Concurrent identical requests must share one in-flight collection.
  const [left, right] = await Promise.all([
    fetch(`${base}/api/snapshot?processLimit=6&processSort=memory`),
    fetch(`${base}/api/snapshot?processLimit=6&processSort=memory`),
  ])
  const [leftBody, rightBody] = await Promise.all([left.json(), right.json()])
  assert.equal(leftBody.generatedAt, rightBody.generatedAt, 'in-flight de-duplication shares one snapshot')
})