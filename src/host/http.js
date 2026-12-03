/**
 * HTTP surface of dsh-systeminfo: one prefix router mounted at `config.basePath`
 * (default `/systeminfo`) that serves the dashboard assets and the JSON API.
 *
 * Contract (docs/ARCHITECTURE.md section 5):
 * - GET/HEAD only — anything else is `405` with `Allow: GET, HEAD`; the two
 *   exceptions are `POST <basePath>/api/open`, which asks the host's OS session
 *   to open the dashboard in the user's default browser (the Web GUI runs
 *   inside Electron, where `window.open` is intercepted), and
 *   `POST <basePath>/api/kill`, the dashboard's per-process STOP action;
 *   both are loopback-only, fixed-target, and reject cross-origin callers;
 * - unknown path → `404`; malformed query parameter → `400` with
 *   `{ ok: false, error: { code, message } }`;
 * - every JSON response is `application/json; charset=utf-8` + `cache-control: no-store`;
 * - static assets come from the package's `lib/web/` directory (resolved from
 *   `import.meta.url` so both the `src/host` development layout and the built
 *   `lib/` layout work; `src/web` is a development fallback when `lib/web` has
 *   not been built yet).
 *
 * No authentication gating is applied by default (`publicDashboard: true`): the
 * DSH web server binds a loopback address. When `publicDashboard` is false the
 * handler additionally refuses non-loopback peers; full DSH browser auth is the
 * composing web server's concern.
 */

import { spawn } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { SERVICE_VERSION } from './service.js'
import { errorMessage } from './util.js'

/** Default route prefix. */
export const DEFAULT_BASE_PATH = '/systeminfo'
/** Plugin name reported by `/api/health`. */
export const PLUGIN_NAME = 'dsh-systeminfo'
/** Methods the router accepts. */
const ALLOWED_METHODS = 'GET, HEAD'
/** Hard ceiling for a requested `limit`/`processLimit` (clamped further by `maxProcesses`). */
const REQUEST_LIMIT_MAX = 1000
/** Minimum spacing between two browser-open requests from one mounted router. */
const OPEN_COOLDOWN_MS = 1200
/** How long to wait for a detached launcher to report `spawn` before answering. */
const LAUNCH_CONFIRM_MS = 800
/** Request body ceiling for the mutating endpoints (kill). */
const ACTION_BODY_MAX_BYTES = 4096
/** Grace period between SIGTERM and the follow-up SIGKILL. */
const KILL_GRACE_MS = 2000
/** How long a SIGKILL is given to reap the target. */
const KILL_SETTLE_MS = 1500
/** Content types for the dashboard assets (and same-named extras the page may add). */
const ASSET_CONTENT_TYPES = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
})

/** Directory containing this module (either `src/host` or the built `lib`). */
const MODULE_DIR = dirname(fileURLToPath(import.meta.url))
/** Package root, found by walking up to the nearest `package.json`. */
const PACKAGE_ROOT = findPackageRoot(MODULE_DIR)
/** Memoized package version for `/api/health` (null when unreadable). */
let packageVersionCache

/**
 * Normalize a configured base path: exactly one leading slash, no trailing slash,
 * and no duplicate interior slashes. `'//api//'` therefore becomes `/api` instead
 * of an unmatchable `//api` prefix; blank input falls back to
 * {@link DEFAULT_BASE_PATH}.
 *
 * @param {unknown} value configured `basePath`.
 * @returns {string} normalized prefix such as `/systeminfo`.
 */
export function normalizeBasePath(value) {
  let basePath = typeof value === 'string' && value.trim() !== '' ? value.trim() : DEFAULT_BASE_PATH
  basePath = basePath.replace(/\/{2,}/gu, '/')
  if (!basePath.startsWith('/')) basePath = `/${basePath}`
  basePath = basePath.replace(/\/+$/u, '')
  return basePath === '' ? DEFAULT_BASE_PATH : basePath
}

/**
 * Locate the directory that holds the dashboard assets. The built layout puts
 * them in `<packageRoot>/lib/web` next to `lib/index.js`; before a build they
 * only exist in `<packageRoot>/src/web`.
 *
 * @returns {string} absolute asset directory (may not exist yet).
 */
export function resolveWebDirectory() {
  const built = join(PACKAGE_ROOT, 'lib', 'web')
  if (existsSync(built)) return built
  const source = join(PACKAGE_ROOT, 'src', 'web')
  if (existsSync(source)) return source
  return built
}

/**
 * Build the prefix route object consumed by
 * `webCtx.webServer.register({ kind: 'prefix', path, handler })`.
 *
 * @param {{ service: Record<string, any>, basePath?: string, config?: Record<string, unknown> }} options
 * @returns {{ kind: 'prefix', path: string, handler: (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void> }}
 */
export function createSystemInfoRoute(options) {
  const basePath = normalizeBasePath(options?.basePath)
  const handler = createRequestHandler({ ...options, basePath })
  return { kind: 'prefix', path: basePath, handler }
}

/**
 * Register the prefix route on a DSH web server context and return a disposer.
 * `webCtx` is the child context handed to `ctx.inject(['webServer'], …)`.
 *
 * @param {{ webServer: { register: (route: Record<string, unknown>) => unknown } }} webCtx
 * @param {{ service: Record<string, any>, basePath?: string, config?: Record<string, unknown> }} options
 * @returns {() => void} disposer removing the route.
 */
export function registerSystemInfoRoutes(webCtx, options) {
  const route = createSystemInfoRoute(options)
  const dispose = webCtx.webServer.register(route)
  return () => {
    if (typeof dispose === 'function') dispose()
  }
}

/**
 * Build the request handler for one mounted router.
 *
 * @param {{
 *   service: Record<string, any>,
 *   basePath?: string,
 *   config?: { maxProcesses?: number, publicDashboard?: boolean, webDir?: string },
 * }} options
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>}
 */
export function createRequestHandler(options) {
  const service = options?.service
  if (service === undefined || service === null) {
    throw new TypeError('dsh-systeminfo: createRequestHandler requires a systemInfo service')
  }
  const config = options.config !== null && typeof options.config === 'object' ? options.config : {}
  const basePath = normalizeBasePath(options.basePath)
  const prefix = `${basePath}/`
  const maxProcesses = normalizeRequestMax(config.maxProcesses)
  const publicDashboard = config.publicDashboard !== false
  // `webDir` is a test/dev override; production always uses the package layout.
  const webDir = typeof config.webDir === 'string' && config.webDir !== '' ? resolve(config.webDir) : resolveWebDirectory()
  // Cooldown shared by every caller of this mounted router.
  let lastOpenAt = 0

  return async function handler(req, res) {
    const method = String(req.method ?? 'GET').toUpperCase()
    const head = method === 'HEAD'
    try {
      let url
      try {
        url = new URL(req.url ?? '/', 'http://dsh.internal')
      } catch {
        throw new HttpRequestError(400, 'bad-request', 'request target is not a valid URL path')
      }
      const pathname = url.pathname

      // The only mutating route. It exists because the Web GUI runs inside the
      // DSH desktop shell (Electron), where `window.open` is intercepted, so a
      // renderer cannot launch the user's browser by itself.
      if (method === 'POST' && pathname === `${basePath}/api/open`) {
        lastOpenAt = await handleOpenDashboard(req, res, { basePath, lastOpenAt })
        return
      }
      // Stop one process the dashboard lists. Terminal signals only, never
      // shell strings: the process id is validated as an integer and passed to
      // `process.kill`, and the host refuses to stop itself or its ancestors.
      if (method === 'POST' && pathname === `${basePath}/api/kill`) {
        await handleKillProcess(req, res)
        return
      }
      if (method !== 'GET' && method !== 'HEAD') {
        writeJson(
          res,
          405,
          errorPayload('method-not-allowed', 'only GET and HEAD are supported'),
          { head, headers: { allow: ALLOWED_METHODS } },
        )
        return
      }
      if (!publicDashboard && !isLoopbackPeer(req)) {
        writeJson(res, 403, errorPayload('forbidden', 'dashboard access is restricted to loopback clients'), {
          head,
        })
        return
      }
      if (pathname === basePath) {
        res.writeHead(302, { location: `${basePath}/${url.search}`, 'cache-control': 'no-store' })
        res.end()
        return
      }
      if (!pathname.startsWith(prefix)) {
        writeJson(res, 404, errorPayload('not-found', `unknown path ${pathname}`), { head })
        return
      }
      const relative = pathname.slice(basePath.length)
      if (relative === '/' || relative === '/index.html' || relative === '/dashboard.html') {
        await serveAsset(res, head, 'dashboard.html', webDir)
        return
      }
      if (relative.startsWith('/api/')) {
        await handleApi(relative.slice('/api/'.length), url, service, maxProcesses, res, head)
        return
      }
      const fileName = relative.slice(1)
      if (isSafeAssetName(fileName) && ASSET_CONTENT_TYPES[extname(fileName).toLowerCase()] !== undefined) {
        await serveAsset(res, head, fileName, webDir)
        return
      }
      writeJson(res, 404, errorPayload('not-found', `unknown path ${pathname}`), { head })
    } catch (error) {
      if (error instanceof HttpRequestError) {
        writeJson(res, error.status, errorPayload(error.code, error.message), { head })
        return
      }
      if (!res.headersSent) {
        writeJson(res, 500, errorPayload('internal', errorMessage(error)), { head })
      } else {
        res.destroy()
      }
    }
  }
}

/**
 * Dispatch one `/api/*` endpoint.
 *
 * @param {string} endpoint name after `/api/`.
 * @param {URL} url parsed request URL.
 * @param {Record<string, any>} service systemInfo service.
 * @param {number} maxProcesses configured process cap.
 * @param {import('node:http').ServerResponse} res response.
 * @param {boolean} head whether the request is a HEAD (no body).
 */
async function handleApi(endpoint, url, service, maxProcesses, res, head) {
  const generatedAt = new Date().toISOString()
  switch (endpoint) {
    case 'snapshot': {
      const processLimit = effectiveLimit(queryInteger(url, 'processLimit', 20), maxProcesses)
      const processSort = querySort(url, 'processSort', 'cpu')
      const snapshot = await service.snapshot({ processLimit, processSort })
      writeJson(res, 200, snapshot, { head })
      return
    }
    case 'processes': {
      const sort = querySort(url, 'sort', 'cpu')
      const limit = effectiveLimit(queryInteger(url, 'limit', 50), maxProcesses)
      const page =
        typeof service.processPage === 'function'
          ? await service.processPage({ sort, limit })
          : { rows: await service.processes({ sort, limit }), total: null }
      const rows = Array.isArray(page?.rows) ? page.rows : []
      writeJson(
        res,
        200,
        {
          ok: true,
          generatedAt,
          sort,
          limit,
          total: typeof page?.total === 'number' ? page.total : rows.length,
          rows,
        },
        { head },
      )
      return
    }
    case 'energy': {
      const limit = effectiveLimit(queryInteger(url, 'limit', 20), maxProcesses)
      const energy = await service.energy({ limit })
      writeJson(res, 200, { ok: true, generatedAt, ...energy }, { head })
      return
    }
    case 'disks': {
      const disks = await service.disks()
      writeJson(res, 200, { ok: true, generatedAt, disks }, { head })
      return
    }
    case 'cpu': {
      const cpu = await service.cpu()
      writeJson(res, 200, { ok: true, generatedAt, ...cpu }, { head })
      return
    }
    case 'memory': {
      const memory = await service.memory()
      writeJson(res, 200, { ok: true, generatedAt, ...memory }, { head })
      return
    }
    case 'gpu': {
      const gpu = await service.gpu()
      writeJson(res, 200, { ok: true, generatedAt, ...gpu }, { head })
      return
    }
    case 'users': {
      const users = await service.users()
      writeJson(res, 200, { ok: true, generatedAt, users }, { head })
      return
    }
    case 'health': {
      writeJson(
        res,
        200,
        {
          ok: true,
          name: PLUGIN_NAME,
          // Plugin (npm) version for the dashboard footer; the service contract
          // version is the `version` property of `ctx.systemInfo`.
          version: packageVersion() ?? SERVICE_VERSION,
          pid: process.pid,
          uptimeSec: Math.round(process.uptime()),
          platform: process.platform,
          generatedAt,
        },
        { head },
      )
      return
    }
    default:
      throw new HttpRequestError(404, 'not-found', `unknown API endpoint "${endpoint}"`)
  }
}

/**
 * Serve one dashboard asset from the resolved web directory.
 *
 * @param {import('node:http').ServerResponse} res response.
 * @param {boolean} head whether the request is a HEAD.
 * @param {string} fileName validated asset file name.
 * @param {string} webDir asset directory to serve from.
 */
async function serveAsset(res, head, fileName, webDir) {
  const filePath = resolve(join(webDir, fileName))
  if (!filePath.startsWith(`${resolve(webDir)}${sep}`)) {
    writeJson(res, 404, errorPayload('not-found', 'asset not found'), { head })
    return
  }
  let body
  try {
    body = await readFile(filePath)
  } catch {
    writeJson(res, 404, errorPayload('asset-not-found', `dashboard asset "${fileName}" is not available`), { head })
    return
  }
  const contentType = ASSET_CONTENT_TYPES[extname(fileName).toLowerCase()] ?? 'application/octet-stream'
  res.writeHead(200, {
    'content-type': contentType,
    'cache-control': 'no-store',
    'content-length': String(body.length),
    'x-content-type-options': 'nosniff',
  })
  if (head) res.end()
  else res.end(body)
}

/**
 * Write a JSON response with the contract headers.
 *
 * @param {import('node:http').ServerResponse} res response.
 * @param {number} status HTTP status.
 * @param {unknown} payload JSON-serializable payload.
 * @param {{ head?: boolean, headers?: Record<string, string> }} [options]
 */
function writeJson(res, status, payload, options = {}) {
  let body
  try {
    body = Buffer.from(JSON.stringify(payload, null, 0), 'utf8')
  } catch {
    body = Buffer.from(JSON.stringify(errorPayload('internal', 'response is not serializable')), 'utf8')
  }
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(body.length),
    'x-content-type-options': 'nosniff',
    ...(options.headers ?? {}),
  })
  if (options.head === true) res.end()
  else res.end(body)
}

/**
 * `{ ok: false, error: { code, message } }` payload.
 *
 * @param {string} code stable error code.
 * @param {string} message human-readable message.
 * @returns {{ ok: false, error: { code: string, message: string } }}
 */
function errorPayload(code, message) {
  return { ok: false, error: { code, message } }
}

/**
 * Parse an integer query parameter. Missing/blank means "use the default";
 * a non-integer or out-of-range value raises a 400.
 *
 * @param {URL} url request URL.
 * @param {string} name parameter name.
 * @param {number} fallback default value.
 * @returns {number}
 */
function queryInteger(url, name, fallback) {
  const raw = url.searchParams.get(name)
  if (raw === null || raw.trim() === '') return fallback
  if (!/^\d+$/u.test(raw.trim())) {
    throw new HttpRequestError(400, 'invalid-query', `query parameter "${name}" must be a positive integer`)
  }
  const value = Number(raw.trim())
  if (value < 1 || value > REQUEST_LIMIT_MAX) {
    throw new HttpRequestError(
      400,
      'invalid-query',
      `query parameter "${name}" must be between 1 and ${REQUEST_LIMIT_MAX}`,
    )
  }
  return value
}

/**
 * Parse a process sort query parameter.
 *
 * @param {URL} url request URL.
 * @param {string} name parameter name.
 * @param {'cpu' | 'memory' | 'power'} fallback default sort.
 * @returns {'cpu' | 'memory' | 'power'}
 */
function querySort(url, name, fallback) {
  const raw = url.searchParams.get(name)
  if (raw === null || raw.trim() === '') return fallback
  const value = raw.trim()
  if (value !== 'cpu' && value !== 'memory' && value !== 'power') {
    throw new HttpRequestError(400, 'invalid-query', `query parameter "${name}" must be one of cpu, memory, power`)
  }
  return value
}

/**
 * Clamp a requested limit to the configured maximum.
 *
 * @param {number} requested requested limit.
 * @param {number} maxProcesses configured cap.
 * @returns {number}
 */
function effectiveLimit(requested, maxProcesses) {
  return Math.min(requested, maxProcesses)
}

/**
 * Normalize the configured `maxProcesses` for request clamping.
 *
 * @param {unknown} value configured value.
 * @returns {number}
 */
function normalizeRequestMax(value) {
  const number = Number(value)
  if (!Number.isFinite(number) || !Number.isInteger(number) || number < 1) return 200
  return Math.min(number, REQUEST_LIMIT_MAX)
}

/**
 * Reject asset names that could escape the web directory or are hidden files.
 *
 * @param {string} fileName candidate file name.
 * @returns {boolean}
 */
function isSafeAssetName(fileName) {
  return fileName !== '' && !fileName.startsWith('.') && !fileName.includes('..') && /^[A-Za-z0-9._-]+$/u.test(fileName)
}

/**
 * Answer `POST <basePath>/api/open`: launch the dashboard in the OS default
 * browser. Loopback-only, fixed-target (the listener's own origin), and
 * rate-limited so a stuck button cannot spawn browsers in a loop.
 *
 * @param {import('node:http').IncomingMessage} req request.
 * @param {import('node:http').ServerResponse} res response.
 * @param {{ basePath: string, lastOpenAt: number }} state mounted-router state.
 * @returns {Promise<number>} the cooldown timestamp to keep.
 */
async function handleOpenDashboard(req, res, state) {
  const now = Date.now()
  const target = openTargetUrl(req, state.basePath)
  req.resume()
  if (now - state.lastOpenAt < OPEN_COOLDOWN_MS) {
    writeJson(res, 200, { ok: true, url: target, opened: false, throttled: true })
    return state.lastOpenAt
  }
  try {
    await launchBrowser(target)
  } catch (error) {
    writeJson(res, 500, errorPayload('open-failed', errorMessage(error)))
    return state.lastOpenAt
  }
  writeJson(res, 200, { ok: true, url: target, opened: true })
  return now
}

/**
 * Build the only URL this router will ever open: the dashboard on the exact
 * origin that served the request.
 *
 * @param {import('node:http').IncomingMessage} req request.
 * @param {string} basePath normalized route prefix.
 * @returns {string} absolute loopback dashboard URL.
 */
function openTargetUrl(req, basePath) {
  const authority = assertLoopbackRequest(req)
  const protocol = req.socket?.encrypted === true ? 'https' : 'http'
  return `${protocol}://${authority}${basePath}/`
}

/**
 * Refuse a mutating request unless it came from this machine's loopback
 * interface, addressed a loopback authority, and did not cross an origin
 * boundary. The JSON content type on top of this forces a CORS preflight for
 * any cross-site browser caller, which this router never answers.
 *
 * @param {import('node:http').IncomingMessage} req request.
 * @returns {string} the validated `host[:port]` authority.
 */
function assertLoopbackRequest(req) {
  if (!isLoopbackPeer(req)) {
    throw new HttpRequestError(403, 'forbidden', 'this action is restricted to loopback clients')
  }
  const site = String(req.headers['sec-fetch-site'] ?? '').toLowerCase()
  if (site === 'cross-site' || site === 'same-site') {
    throw new HttpRequestError(403, 'forbidden', 'cross-origin requests cannot control this plugin')
  }
  const rawHost = typeof req.headers.host === 'string' ? req.headers.host.trim() : ''
  if (rawHost === '') throw new HttpRequestError(400, 'bad-request', 'the request has no Host header')
  let authority
  try {
    authority = new URL(`http://${rawHost}`)
  } catch {
    throw new HttpRequestError(400, 'bad-request', 'the Host header is not a valid authority')
  }
  if (!isLoopbackHostname(authority.hostname)) {
    throw new HttpRequestError(403, 'forbidden', 'the Host header must address loopback')
  }
  const origin = req.headers.origin
  if (typeof origin === 'string' && origin !== '' && origin !== 'null') {
    let pageOrigin
    try {
      pageOrigin = new URL(origin)
    } catch {
      throw new HttpRequestError(403, 'forbidden', 'the Origin header is not a valid URL')
    }
    if (!isLoopbackHostname(pageOrigin.hostname)) {
      throw new HttpRequestError(403, 'forbidden', 'only same-machine page origins may control this plugin')
    }
  }
  return authority.host
}

/**
 * Answer `POST <basePath>/api/kill`: stop one process with SIGTERM, escalating
 * to SIGKILL when it does not exit within {@link KILL_GRACE_MS}.
 *
 * @param {import('node:http').IncomingMessage} req request.
 * @param {import('node:http').ServerResponse} res response.
 */
async function handleKillProcess(req, res) {
  assertLoopbackRequest(req)
  if (String(req.headers['x-dsh-systeminfo-action'] ?? '').toLowerCase() !== 'kill') {
    throw new HttpRequestError(400, 'missing-action', 'requests must carry the x-dsh-systeminfo-action: kill header')
  }
  const payload = await readJsonBody(req, ACTION_BODY_MAX_BYTES)
  const pid = Number(payload?.pid)
  if (!Number.isInteger(pid) || pid < 1 || pid > 2_147_483_647) {
    throw new HttpRequestError(400, 'invalid-pid', 'body.pid must be a positive integer process id')
  }
  if (isProtectedPid(pid)) {
    throw new HttpRequestError(
      403,
      'protected-process',
      `refusing to stop pid ${pid}: it is a system process, this dashboard's host, or one of its ancestors`,
    )
  }
  const state = processState(pid)
  if (state === 'missing') throw new HttpRequestError(404, 'process-not-found', `no process with pid ${pid}`)
  if (state === 'forbidden') throw new HttpRequestError(403, 'not-permitted', `not permitted to stop pid ${pid}`)

  try {
    process.kill(pid, 'SIGTERM')
  } catch (error) {
    throw new HttpRequestError(500, 'kill-failed', errorMessage(error))
  }
  let exited = await waitForProcessExit(pid, KILL_GRACE_MS)
  let signal = 'SIGTERM'
  if (!exited) {
    try {
      process.kill(pid, 'SIGKILL')
      signal = 'SIGKILL'
    } catch (error) {
      // The target may have exited between the poll and the escalation.
      if (error?.code !== 'ESRCH') throw new HttpRequestError(500, 'kill-failed', errorMessage(error))
    }
    exited = await waitForProcessExit(pid, KILL_SETTLE_MS)
  }
  writeJson(res, 200, { ok: true, pid, signal, exited })
}

/**
 * Whether a process id is off-limits: init, the host process, or an ancestor
 * whose death would take the dashboard down with it.
 *
 * @param {number} pid candidate process id.
 * @returns {boolean}
 */
function isProtectedPid(pid) {
  const protectedPids = new Set([0, 1, process.pid])
  if (Number.isInteger(process.ppid) && process.ppid > 0) protectedPids.add(process.ppid)
  return protectedPids.has(pid)
}

/**
 * Signal-0 probe: does the process exist, and may this process signal it?
 *
 * @param {number} pid process id.
 * @returns {'alive' | 'missing' | 'forbidden'}
 */
function processState(pid) {
  try {
    process.kill(pid, 0)
    return 'alive'
  } catch (error) {
    if (error?.code === 'ESRCH') return 'missing'
    return 'forbidden'
  }
}

/**
 * Poll until the process disappears or the timeout elapses.
 *
 * @param {number} pid process id.
 * @param {number} timeoutMs maximum wait.
 * @returns {Promise<boolean>} whether the process is gone.
 */
async function waitForProcessExit(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    if (processState(pid) === 'missing') return true
    if (Date.now() >= deadline) return false
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

/**
 * Read and parse a small JSON request body.
 *
 * @param {import('node:http').IncomingMessage} req request.
 * @param {number} maxBytes body ceiling.
 * @returns {Promise<Record<string, unknown>>} parsed object.
 */
async function readJsonBody(req, maxBytes) {
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
  if (!contentType.includes('application/json')) {
    throw new HttpRequestError(415, 'unsupported-media-type', 'content-type must be application/json')
  }
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBytes) {
      throw new HttpRequestError(413, 'payload-too-large', `request body must be at most ${maxBytes} bytes`)
    }
    chunks.push(chunk)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (text === '') return {}
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new HttpRequestError(400, 'invalid-json', 'request body must be valid JSON')
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpRequestError(400, 'invalid-json', 'request body must be a JSON object')
  }
  return parsed
}

/**
 * Whether a URL hostname denotes the local machine.
 *
 * @param {string} hostname URL hostname (IPv6 keeps its brackets).
 * @returns {boolean}
 */
function isLoopbackHostname(hostname) {
  const name = hostname.toLowerCase()
  return name === 'localhost' || name === '::1' || name === '[::1]' || /^127(?:\.\d{1,3}){3}$/u.test(name)
}

/**
 * Launch an OS browser for one loopback URL, detached from the host process.
 * Resolves once the launcher exists; a missing launcher rejects.
 *
 * @param {string} url absolute dashboard URL.
 * @returns {Promise<void>}
 */
function launchBrowser(url) {
  const command = process.platform === 'darwin'
    ? '/usr/bin/open'
    : process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : 'xdg-open'
  if (process.platform !== 'darwin' && process.platform !== 'win32' && process.platform !== 'linux') {
    return Promise.reject(new Error(`opening a browser is not supported on ${process.platform}`))
  }
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url]
  return new Promise((resolvePromise, rejectPromise) => {
    let child
    try {
      child = spawn(command, args, { stdio: 'ignore', detached: true })
    } catch (error) {
      rejectPromise(error)
      return
    }
    const timer = setTimeout(() => {
      child.unref()
      resolvePromise()
    }, LAUNCH_CONFIRM_MS)
    child.once('error', (error) => {
      clearTimeout(timer)
      rejectPromise(error)
    })
    child.once('spawn', () => {
      clearTimeout(timer)
      child.unref()
      resolvePromise()
    })
  })
}

/**
 * Whether the request's peer address is loopback.
 *
 * @param {import('node:http').IncomingMessage} req request.
 * @returns {boolean}
 */
function isLoopbackPeer(req) {
  const address = req.socket?.remoteAddress ?? ''
  return (
    address === '127.0.0.1' ||
    address === '::1' ||
    address === '::ffff:127.0.0.1' ||
    address.startsWith('127.')
  )
}

/**
 * Read the plugin's package version from `package.json` once, for `/api/health`.
 *
 * @returns {string | null} semver string, or null when unreadable.
 */
function packageVersion() {
  if (packageVersionCache !== undefined) return packageVersionCache
  try {
    const manifest = JSON.parse(readFileSync(join(PACKAGE_ROOT, 'package.json'), 'utf8'))
    packageVersionCache = typeof manifest.version === 'string' ? manifest.version : null
  } catch {
    packageVersionCache = null
  }
  return packageVersionCache
}

/** Walk up from `startDir` to the nearest directory holding `package.json`. */
function findPackageRoot(startDir) {
  let current = resolve(startDir)
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(join(current, 'package.json'))) return current
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  return resolve(startDir, '..')
}

/** Error carrying an HTTP status and stable code, mapped to a 4xx JSON body. */
class HttpRequestError extends Error {
  /**
   * @param {number} status HTTP status.
   * @param {string} code stable error code.
   * @param {string} message human-readable message.
   */
  constructor(status, code, message) {
    super(message)
    this.name = 'HttpRequestError'
    this.status = status
    this.code = code
  }
}
