/**
 * Contract tests for the HTTP router (`src/host/http.js`): ARCHITECTURE.md §5.
 *
 * Two layers:
 *  1. handler unit tests with fake req/res objects (fast, precise headers);
 *  2. a real `node:http` server serving the same handler (methods, HEAD parity,
 *     raw-socket path traversal, asset serving).
 *
 * The service is a deterministic fake, so these tests never spawn collectors.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  DEFAULT_BASE_PATH,
  PLUGIN_NAME,
  createRequestHandler,
  createSystemInfoRoute,
  normalizeBasePath,
  registerSystemInfoRoutes,
} from '../src/host/http.js'
import {
  PATHS,
  fakeRequest,
  fakeResponse,
  makeFakeService,
  rawSocketRequest,
  startServer,
  validateSnapshot,
} from './helpers.mjs'

/** Build the handler used by most tests. */
function buildHandler(options = {}) {
  const { service, calls } = makeFakeService(options.overrides)
  const handler = createRequestHandler({
    service,
    basePath: options.basePath ?? '/systeminfo',
    config: {
      maxProcesses: options.maxProcesses ?? 200,
      publicDashboard: options.publicDashboard ?? true,
      webDir: options.webDir ?? PATHS.srcWeb,
    },
  })
  return { handler, service, calls }
}

/**
 * Dispatch one fake request through the handler and return status/headers/body.
 * @param {(req: any, res: any) => unknown} handler request handler.
 * @param {{ method?: string, url?: string, remoteAddress?: string }} [options]
 */
async function dispatch(handler, options = {}) {
  const req = fakeRequest(options)
  const { res, done, result } = fakeResponse()
  await handler(req, res)
  await done
  return result()
}

function header(headers, name) {
  return headers[name.toLowerCase()] ?? headers[name]
}

/* ------------------------------------------------------------------------- */
/* base path normalization                                                   */
/* ------------------------------------------------------------------------- */

test('normalizeBasePath normalizes prefixes', () => {
  assert.equal(normalizeBasePath(undefined), DEFAULT_BASE_PATH)
  assert.equal(normalizeBasePath(''), DEFAULT_BASE_PATH)
  assert.equal(normalizeBasePath('   '), DEFAULT_BASE_PATH)
  assert.equal(normalizeBasePath('systeminfo'), '/systeminfo')
  assert.equal(normalizeBasePath('/systeminfo/'), '/systeminfo')
  assert.equal(normalizeBasePath('/systeminfo///'), '/systeminfo')
  // Duplicate/interior slashes are collapsed so the prefix always matches.
  assert.equal(normalizeBasePath('//api//'), '/api')
  assert.equal(normalizeBasePath('/a//b///'), '/a/b')
  assert.equal(normalizeBasePath('  /x  '), '/x')
  // Documented fallback: a bare "/" is refused and the default is used.
  assert.equal(normalizeBasePath('/'), DEFAULT_BASE_PATH)
})

test('createSystemInfoRoute returns a prefix route with a handler', () => {
  const { service } = makeFakeService()
  const route = createSystemInfoRoute({ service, basePath: '/custom' })
  assert.equal(route.kind, 'prefix')
  assert.equal(route.path, '/custom')
  assert.equal(typeof route.handler, 'function')
})

test('registerSystemInfoRoutes registers once and returns a working disposer', () => {
  const { service } = makeFakeService()
  const registered = []
  const webCtx = {
    webServer: {
      register(route) {
        registered.push(route)
        return () => { registered.splice(0) }
      },
    },
  }
  const dispose = registerSystemInfoRoutes(webCtx, { service, basePath: '/systeminfo' })
  assert.equal(registered.length, 1)
  assert.equal(registered[0].kind, 'prefix')
  assert.equal(typeof dispose, 'function')
  dispose()
  assert.equal(registered.length, 0)
})

/* ------------------------------------------------------------------------- */
/* Methods, status codes and headers (unit)                                  */
/* ------------------------------------------------------------------------- */

test('GET assets are served with nosniff + no-store', async () => {
  const { handler } = buildHandler()
  const page = await dispatch(handler, { url: '/systeminfo/' })
  assert.equal(page.status, 200)
  assert.equal(header(page.headers, 'content-type'), 'text/html; charset=utf-8')
  assert.equal(header(page.headers, 'cache-control'), 'no-store')
  assert.equal(header(page.headers, 'x-content-type-options'), 'nosniff')
  assert.match(page.body, /<!doctype html>/i)
  assert.ok(page.body.includes('dashboard.js'))
  assert.ok(page.body.includes('dashboard.css'))

  for (const [file, type] of [
    ['dashboard.css', 'text/css; charset=utf-8'],
    ['dashboard.js', 'text/javascript; charset=utf-8'],
  ]) {
    const asset = await dispatch(handler, { url: `/systeminfo/${file}` })
    assert.equal(asset.status, 200, file)
    assert.equal(header(asset.headers, 'content-type'), type, file)
    assert.equal(header(asset.headers, 'cache-control'), 'no-store', file)
    assert.ok(asset.body.length > 500, `${file} has a body`)
    assert.equal(header(asset.headers, 'content-length'), String(Buffer.byteLength(asset.body)), `${file} content-length`)
  }

  // Explicit page aliases from the contract.
  for (const url of ['/systeminfo/index.html', '/systeminfo/dashboard.html']) {
    assert.equal((await dispatch(handler, { url })).status, 200, url)
  }
})

test('HEAD mirrors GET status/headers and sends no body', async () => {
  const { handler } = buildHandler()
  for (const url of ['/systeminfo/', '/systeminfo/dashboard.js', '/systeminfo/api/snapshot', '/systeminfo/api/health']) {
    const get = await dispatch(handler, { url })
    const head = await dispatch(handler, { method: 'HEAD', url })
    assert.equal(head.status, get.status, `${url}: status parity`)
    assert.equal(header(head.headers, 'content-type'), header(get.headers, 'content-type'), `${url}: content-type parity`)
    assert.equal(header(head.headers, 'content-length'), header(get.headers, 'content-length'), `${url}: content-length parity`)
    assert.equal(head.body, '', `${url}: HEAD body must be empty`)
  }
})

test('the bare prefix redirects to the trailing-slash page, preserving the query', async () => {
  const { handler } = buildHandler()
  const redirect = await dispatch(handler, { url: '/systeminfo' })
  assert.equal(redirect.status, 302)
  assert.equal(header(redirect.headers, 'location'), '/systeminfo/')

  const withQuery = await dispatch(handler, { url: '/systeminfo?embed=1&theme=dark' })
  assert.equal(withQuery.status, 302)
  assert.equal(header(withQuery.headers, 'location'), '/systeminfo/?embed=1&theme=dark')

  const head = await dispatch(handler, { method: 'HEAD', url: '/systeminfo' })
  assert.equal(head.status, 302)
  assert.equal(head.body, '')
})

test('non-GET/HEAD methods are 405 with an allow header', async () => {
  const { handler } = buildHandler()
  for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    const response = await dispatch(handler, { method, url: '/systeminfo/api/snapshot' })
    assert.equal(response.status, 405, method)
    assert.equal(header(response.headers, 'allow'), 'GET, HEAD', method)
    assert.equal(header(response.headers, 'content-type'), 'application/json; charset=utf-8', method)
    assert.equal(header(response.headers, 'cache-control'), 'no-store', method)
    const body = JSON.parse(response.body)
    assert.equal(body.ok, false, method)
    assert.equal(body.error.code, 'method-not-allowed', method)
    assert.equal(typeof body.error.message, 'string', method)
  }
})

test('unknown paths are 404 JSON with the contract error envelope', async () => {
  const { handler } = buildHandler()
  for (const url of [
    '/systeminfo/nope',
    '/systeminfo/nope.js',
    '/systeminfo/api',
    '/systeminfo/api/nope',
    '/systeminfo/.hidden',
    '/systeminfo/package.json',
    '/other/route',
    '/',
  ]) {
    const response = await dispatch(handler, { url })
    assert.equal(response.status, 404, url)
    assert.equal(header(response.headers, 'content-type'), 'application/json; charset=utf-8', url)
    assert.equal(header(response.headers, 'cache-control'), 'no-store', url)
    const body = JSON.parse(response.body)
    assert.equal(body.ok, false, url)
    assert.equal(typeof body.error.code, 'string', url)
    assert.equal(typeof body.error.message, 'string', url)
    assert.ok(!response.body.includes('"description"'), `${url} must not leak package.json`)
  }

  // HEAD keeps the status and drops the body.
  const head = await dispatch(handler, { method: 'HEAD', url: '/systeminfo/api/nope' })
  assert.equal(head.status, 404)
  assert.equal(head.body, '')
})

test('malformed query parameters are 400 JSON', async () => {
  const { handler } = buildHandler()
  const cases = [
    '/systeminfo/api/snapshot?processLimit=abc',
    '/systeminfo/api/snapshot?processLimit=0',
    '/systeminfo/api/snapshot?processLimit=-5',
    '/systeminfo/api/snapshot?processLimit=1.5',
    '/systeminfo/api/snapshot?processLimit=1001',
    '/systeminfo/api/snapshot?processSort=Power',
    '/systeminfo/api/snapshot?processSort=bogus',
    '/systeminfo/api/processes?sort=bogus',
    '/systeminfo/api/processes?limit=abc',
    '/systeminfo/api/processes?limit=0',
    '/systeminfo/api/energy?limit=0',
  ]
  for (const url of cases) {
    const response = await dispatch(handler, { url })
    assert.equal(response.status, 400, url)
    assert.equal(header(response.headers, 'content-type'), 'application/json; charset=utf-8', url)
    assert.equal(header(response.headers, 'cache-control'), 'no-store', url)
    const body = JSON.parse(response.body)
    assert.equal(body.ok, false, url)
    assert.equal(body.error.code, 'invalid-query', url)
    assert.ok(body.error.message.length > 0, url)
  }
})

test('valid/blank query parameters use defaults and clamp to maxProcesses', async () => {
  const { handler, calls } = buildHandler({ maxProcesses: 5 })

  await dispatch(handler, { url: '/systeminfo/api/snapshot?processLimit=20&processSort=power' })
  assert.deepEqual(calls.at(-1), { method: 'snapshot', args: { processLimit: 5, processSort: 'power' } })

  await dispatch(handler, { url: '/systeminfo/api/snapshot?processLimit=' })
  // Blank -> default 20, then clamped by the configured maxProcesses (5).
  assert.deepEqual(calls.at(-1), { method: 'snapshot', args: { processLimit: 5, processSort: 'cpu' } })

  await dispatch(handler, { url: '/systeminfo/api/processes?limit=50&sort=memory' })
  assert.deepEqual(calls.at(-1), { method: 'processPage', args: { sort: 'memory', limit: 5 } })

  await dispatch(handler, { url: '/systeminfo/api/processes' })
  assert.deepEqual(calls.at(-1), { method: 'processPage', args: { sort: 'cpu', limit: 5 } })

  await dispatch(handler, { url: '/systeminfo/api/energy?limit=2' })
  assert.deepEqual(calls.at(-1), { method: 'energy', args: { limit: 2 } })
})

test('every JSON endpoint answers with the documented envelope', async () => {
  const { handler } = buildHandler()

  const snapshot = await dispatch(handler, { url: '/systeminfo/api/snapshot?processLimit=3&processSort=cpu' })
  assert.equal(snapshot.status, 200)
  assert.equal(header(snapshot.headers, 'content-type'), 'application/json; charset=utf-8')
  assert.equal(header(snapshot.headers, 'cache-control'), 'no-store')
  const snapshotBody = JSON.parse(snapshot.body)
  assert.deepEqual(validateSnapshot(snapshotBody, { processLimit: 3 }), [])

  for (const endpoint of ['processes', 'energy', 'disks', 'cpu', 'memory', 'gpu', 'users']) {
    const response = await dispatch(handler, { url: `/systeminfo/api/${endpoint}` })
    assert.equal(response.status, 200, endpoint)
    assert.equal(header(response.headers, 'content-type'), 'application/json; charset=utf-8', endpoint)
    assert.equal(header(response.headers, 'cache-control'), 'no-store', endpoint)
    const body = JSON.parse(response.body)
    assert.equal(body.ok, true, endpoint)
    assert.equal(typeof body.generatedAt, 'string', endpoint)
    assert.ok(!Number.isNaN(Date.parse(body.generatedAt)), `${endpoint} generatedAt is ISO`)
  }

  const processes = JSON.parse((await dispatch(handler, { url: '/systeminfo/api/processes?sort=memory&limit=4' })).body)
  assert.equal(processes.sort, 'memory')
  assert.equal(processes.limit, 4)
  assert.ok(Array.isArray(processes.rows) && processes.rows.length <= 4)
  assert.ok(Number.isInteger(processes.total))

  const energy = JSON.parse((await dispatch(handler, { url: '/systeminfo/api/energy?limit=2' })).body)
  assert.ok(Array.isArray(energy.processes) && energy.processes.length <= 2)

  const disks = JSON.parse((await dispatch(handler, { url: '/systeminfo/api/disks' })).body)
  assert.ok(Array.isArray(disks.disks) && disks.disks.length > 0)

  const users = JSON.parse((await dispatch(handler, { url: '/systeminfo/api/users' })).body)
  assert.ok(Array.isArray(users.users))

  const health = JSON.parse((await dispatch(handler, { url: '/systeminfo/api/health' })).body)
  assert.equal(health.ok, true)
  assert.equal(health.name, PLUGIN_NAME)
  assert.ok(typeof health.version === 'string' || typeof health.version === 'number')
  assert.ok(Number.isInteger(health.pid) && health.pid > 0)
  assert.ok(typeof health.uptimeSec === 'number' && health.uptimeSec >= 0)
  assert.equal(typeof health.platform, 'string')
  assert.ok(!Number.isNaN(Date.parse(health.generatedAt)))
})

test('a failing service call becomes a 500 JSON envelope (not a crash)', async () => {
  const { handler } = buildHandler({
    overrides: {
      snapshot: async () => { throw new Error('collector exploded') },
    },
  })
  const response = await dispatch(handler, { url: '/systeminfo/api/snapshot' })
  assert.equal(response.status, 500)
  assert.equal(header(response.headers, 'content-type'), 'application/json; charset=utf-8')
  assert.equal(header(response.headers, 'cache-control'), 'no-store')
  const body = JSON.parse(response.body)
  assert.equal(body.ok, false)
  assert.equal(body.error.code, 'internal')
  assert.match(body.error.message, /collector exploded/)
})

test('publicDashboard=false refuses non-loopback peers but allows loopback', async () => {
  const { handler } = buildHandler({ publicDashboard: false })
  const loopback = await dispatch(handler, { url: '/systeminfo/api/health', remoteAddress: '127.0.0.1' })
  assert.equal(loopback.status, 200)

  const peer = await dispatch(handler, {
    url: '/systeminfo/api/health',
    remoteAddress: '10.1.2.3',
  })
  assert.equal(peer.status, 403)
  assert.equal(header(peer.headers, 'cache-control'), 'no-store')
  assert.equal(JSON.parse(peer.body).error.code, 'forbidden')

  const post = await dispatch(handler, { method: 'POST', url: '/systeminfo/api/health', remoteAddress: '10.1.2.3' })
  assert.equal(post.status, 405, 'method gate runs before the loopback gate')
})

/* ------------------------------------------------------------------------- */
/* Real HTTP server: methods, HEAD, assets, raw-socket traversal             */
/* ------------------------------------------------------------------------- */

test('real HTTP server serves page/assets/API and enforces the method gate', async (t) => {
  const { handler } = buildHandler()
  const server = await startServer((req, res) => handler(req, res))
  t.after(() => server.close())
  const base = `${server.origin}/systeminfo`

  const page = await fetch(`${base}/`)
  assert.equal(page.status, 200)
  assert.equal(page.headers.get('content-type'), 'text/html; charset=utf-8')
  assert.equal(page.headers.get('cache-control'), 'no-store')
  const html = await page.text()
  assert.ok(html.includes('dashboard.js') && html.includes('dashboard.css'))
  assert.ok(!/https?:\/\//i.test(html.replace(/xmlns=['"]http:\/\/www\.w3\.org[^'"]*['"]/gi, '')), 'no external URLs in HTML')

  const css = await fetch(`${base}/dashboard.css`)
  assert.equal(css.status, 200)
  assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8')
  const cssText = await css.text()
  assert.ok(cssText.length > 500)

  const js = await fetch(`${base}/dashboard.js`)
  assert.equal(js.status, 200)
  assert.equal(js.headers.get('content-type'), 'text/javascript; charset=utf-8')

  // Plain curl/fetch without any cookie must reach the public API (no 401/403).
  const health = await fetch(`${base}/api/health`)
  assert.equal(health.status, 200)
  assert.equal(JSON.parse(await health.text()).name, 'dsh-systeminfo')

  const snapshotGet = await fetch(`${base}/api/snapshot?processLimit=2`)
  assert.equal(snapshotGet.status, 200)
  const snapshotText = await snapshotGet.text()
  assert.deepEqual(validateSnapshot(JSON.parse(snapshotText), { processLimit: 2 }), [])
  const getLength = snapshotGet.headers.get('content-length')

  const snapshotHead = await fetch(`${base}/api/snapshot?processLimit=2`, { method: 'HEAD' })
  assert.equal(snapshotHead.status, 200)
  assert.equal(snapshotHead.headers.get('content-length'), getLength)
  assert.equal(await snapshotHead.text(), '')

  const post = await fetch(`${base}/api/snapshot`, { method: 'POST' })
  assert.equal(post.status, 405)
  assert.equal(post.headers.get('allow'), 'GET, HEAD')

  const badQuery = await fetch(`${base}/api/processes?sort=bogus`)
  assert.equal(badQuery.status, 400)
  assert.equal(JSON.parse(await badQuery.text()).error.code, 'invalid-query')

  const unknown = await fetch(`${base}/api/nope`)
  assert.equal(unknown.status, 404)

  // Traversal probes through the real socket: none may leak package.json data.
  for (const rawPath of [
    '/systeminfo/../package.json',
    '/systeminfo/..%2fpackage.json',
    '/systeminfo/%2e%2e%2fpackage.json',
    '/systeminfo/....//package.json',
    '/systeminfo/dashboard.js%00.css',
  ]) {
    const raw = await rawSocketRequest(server.port, rawPath)
    const statusLine = raw.split('\r\n')[0]
    assert.match(statusLine, /HTTP\/1\.1 (400|403|404)/, `${rawPath} -> ${statusLine}`)
    assert.ok(!raw.includes('"description"'), `${rawPath} must not serve package.json`)
    assert.ok(!raw.includes('"main"'), `${rawPath} must not serve package.json`)
  }

  // The server is still healthy after the hostile requests.
  assert.equal((await fetch(`${base}/api/health`)).status, 200)
})
test('process detail dialog is served with the dashboard assets', async () => {
  const { handler } = buildHandler()
  const html = await dispatch(handler, { url: '/systeminfo/' })
  assert.equal(html.status, 200)
  assert.match(html.body, /id="procDialog"/u, 'dashboard exposes the process detail dialog')
  assert.match(html.body, /id="procDialogCopy"/u, 'dialog exposes its own copy button')
  assert.doesNotMatch(html.body, /id="procCopy"/u, 'the list-level copy button is gone')
  assert.doesNotMatch(html.body, /openBrowser|在浏览器打开/u, 'browser-open buttons stay removed')

  const js = await dispatch(handler, { url: '/systeminfo/dashboard.js' })
  assert.equal(js.status, 200)
  assert.ok(js.body.includes('handleCopyProcessDetail'), 'dashboard.js wires the dialog copy handler')
  assert.ok(js.body.includes('processDetailCopyText'), 'dashboard.js builds detail copy text')
  assert.ok(!js.body.includes('handleCopyProcesses'), 'list-level copy handler is gone')
})
