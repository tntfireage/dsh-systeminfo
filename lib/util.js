/**
 * Shared helpers for the dsh-systeminfo host half: timeout-guarded external
 * command execution with output caps, small TTL caches with in-flight
 * de-duplication, and the parsers shared by more than one platform collector
 * (`ps`, `df`, `who`, `ioreg`-style `"key"=value` blobs).
 *
 * Only `node:*` built-ins are used; the plugin has no third-party runtime deps.
 * Everything here is read-only and never uses `sudo`: a command that is missing,
 * too slow, or fails degrades to `null`/a fallback via {@link fromCache} and the
 * caller's fallback value, never to a thrown error escaping a collector. A
 * timeout is distinguishable from a definitive failure through
 * {@link isTimeoutError}.
 */

import { execFile } from 'node:child_process'
import { accessSync, constants as fsConstants } from 'node:fs'

/** Default timeout for a short diagnostic command (ms). */
export const DEFAULT_TIMEOUT_MS = 2000
/** Default stdout ceiling handed to `execFile` (bytes). */
export const DEFAULT_MAX_BUFFER = 8 * 1024 * 1024
/** Default cap applied to a command's stdout before parsing (characters). */
export const DEFAULT_OUTPUT_CAP = 2 * 1024 * 1024

/** `ps` arguments shared by macOS and Linux: header-less, one process per line. */
export const PS_ARGS = Object.freeze([
  '-A',
  '-o',
  'pid=,ppid=,user=,%cpu=,%mem=,rss=,vsz=,etime=,state=,comm=',
])

/** Whether the host uses Windows path rules and executable suffixes. */
const IS_WINDOWS = process.platform === 'win32'

/**
 * Directories searched for external commands on Windows: the system directory
 * tree (PowerShell, `quser`), then the NVIDIA driver directory. The plugin may
 * be started by Electron with a PATH that contains none of these.
 *
 * @param {Record<string, string | undefined>} [env] environment (tests pass a fake one).
 * @returns {string[]} absolute directories, without a trailing separator.
 */
export function windowsSearchDirectories(env = process.env) {
  const systemRoot = env.SystemRoot || env.windir || 'C:\\Windows'
  const system32 = `${systemRoot}\\System32`
  const programFiles = env.ProgramFiles || 'C:\\Program Files'
  const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)'
  return [
    system32,
    `${system32}\\WindowsPowerShell\\v1.0`,
    `${system32}\\Wbem`,
    `${system32}\\OpenSSH`,
    `${programFiles}\\NVIDIA Corporation\\NVSMI`,
    `${programFilesX86}\\NVIDIA Corporation\\NVSMI`,
  ]
}

/** Directories searched for external commands; a GUI-launched host may have a short PATH. */
const COMMAND_DIRS = IS_WINDOWS
  ? windowsSearchDirectories()
  : process.platform === 'darwin'
    ? ['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/opt/homebrew/bin', '/usr/local/bin']
    : ['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/usr/local/bin', '/usr/local/sbin']

/** Executable name suffixes tried when a Windows command has no extension. */
const WINDOWS_SUFFIXES = ['.exe', '.com']

/** Absolute path resolved for a command name, memoized for the process lifetime. */
const resolvedCommands = new Map()

/**
 * Resolve a command name to an absolute path so the plugin does not depend on
 * the host process's `PATH` (Electron main processes often have a short one).
 * A name containing a path separator (`/` or `\`) is returned unchanged.
 *
 * @param {string} command command name such as `ps`, `powershell.exe` or `nvidia-smi`.
 * @returns {string} an executable path when one is found, else the bare name.
 */
export function resolveCommand(command) {
  if (command.includes('/') || command.includes('\\')) return command
  const cached = resolvedCommands.get(command)
  if (cached !== undefined) return cached
  const separator = IS_WINDOWS ? '\\' : '/'
  const names = IS_WINDOWS && !/\.[a-z0-9]+$/i.test(command) ? [command, ...WINDOWS_SUFFIXES.map((s) => command + s)] : [command]
  for (const dir of COMMAND_DIRS) {
    for (const name of names) {
      const candidate = `${dir}${separator}${name}`
      try {
        accessSync(candidate, fsConstants.X_OK)
        resolvedCommands.set(command, candidate)
        return candidate
      } catch {
        // try the next name/directory
      }
    }
  }
  resolvedCommands.set(command, command)
  return command
}

/**
 * Run a command with a timeout, a `maxBuffer`, and an output cap. Rejects with
 * a descriptive error on timeout/failure; callers turn that into an `errors[]`
 * entry, never a broken snapshot.
 *
 * @param {string} command command name or path.
 * @param {string[]} [args] arguments, passed as an array (no shell splitting).
 * @param {{ timeout?: number, maxBuffer?: number, outputCap?: number }} [options]
 *   timeout in ms (default 2000), execFile buffer (default 8MB), stdout cap in
 *   characters (default 2MB; 0 disables the cap).
 * @returns {Promise<string>} stdout text.
 */
export function execCommand(command, args = [], options = {}) {
  const {
    timeout = DEFAULT_TIMEOUT_MS,
    maxBuffer = DEFAULT_MAX_BUFFER,
    outputCap = DEFAULT_OUTPUT_CAP,
  } = options
  const file = resolveCommand(command)
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout, maxBuffer, encoding: 'utf8', windowsHide: true }, (error, stdout) => {
      if (error !== null) {
        const timedOut = error.killed === true
        const detail = timedOut ? `timed out after ${timeout}ms` : error.message
        const failure = new Error(`\`${command} ${args.join(' ')}\` failed: ${detail}`)
        // Callers must tell a transient timeout from a definitive failure (for
        // example a rejected command-line flag): a timeout must never disable a
        // capability for the rest of the process lifetime.
        failure.timedOut = timedOut
        failure.command = command
        reject(failure)
        return
      }
      const text = typeof stdout === 'string' ? stdout : String(stdout ?? '')
      resolve(outputCap > 0 && text.length > outputCap ? text.slice(0, outputCap) : text)
    })
  })
}

/**
 * Create a tiny TTL cache with in-flight de-duplication. Concurrent callers of
 * the same key share one load; a failed load is not cached, so the next call
 * retries and can report its own error.
 *
 * `get()` waits for a stale load (used for cheap commands), `getStale()` serves
 * the previous value immediately and refreshes in the background (used for the
 * slow `top -o power` sample so an HTTP request never blocks on it).
 *
 * @returns {{
 *   get: <T>(key: string, ttlMs: number, load: () => Promise<T>) => Promise<T>,
 *   getStale: <T>(key: string, ttlMs: number, load: () => Promise<T>) => Promise<T>,
 *   peek: (key: string) => { value: unknown, at: number } | undefined,
 *   refresh: (key: string, load: () => Promise<unknown>) => void,
 *   delete: (key: string) => void,
 *   clear: () => void,
 *   size: () => number,
 * }}
 */
export function createCache() {
  /** @type {Map<string, { value: unknown, at: number, pending: Promise<unknown> | null }>} */
  const entries = new Map()

  async function load(key, ttlMs, loader) {
    const now = Date.now()
    const entry = entries.get(key)
    if (entry !== undefined && entry.pending !== null) return entry.pending
    if (entry !== undefined && entry.at !== 0 && now - entry.at < ttlMs) return entry.value
    const pending = Promise.resolve().then(loader)
    const record = { value: entry?.value, at: entry?.at ?? 0, pending }
    entries.set(key, record)
    try {
      const value = await pending
      record.value = value
      record.at = Date.now()
      record.pending = null
      return value
    } catch (error) {
      record.pending = null
      if (record.at === 0) entries.delete(key)
      throw error
    }
  }

  return {
    get: load,
    async getStale(key, ttlMs, loader) {
      const entry = entries.get(key)
      if (entry === undefined || entry.at === 0) return load(key, ttlMs, loader)
      if (entry.pending !== null) return entry.pending
      if (Date.now() - entry.at >= ttlMs) {
        // Refresh in the background; a stale value is better than a blocked request.
        load(key, 0, loader).catch(() => {})
      }
      return entry.value
    },
    /**
     * Read a cached entry without loading or refreshing anything.
     *
     * @param {string} key cache key.
     * @returns {{ value: unknown, at: number } | undefined} the last successful
     *   value and its timestamp, or undefined when the key was never loaded.
     */
    peek(key) {
      const entry = entries.get(key)
      if (entry === undefined || entry.at === 0) return undefined
      return { value: entry.value, at: entry.at }
    },
    /**
     * Start (or join) a background load without waiting for it. Used to prime a
     * slow source that must never block a request on first use.
     *
     * @param {string} key cache key.
     * @param {() => Promise<unknown>} loader loader used on a miss.
     */
    refresh(key, loader) {
      const entry = entries.get(key)
      if (entry !== undefined && entry.pending !== null) return
      load(key, 0, loader).catch(() => {})
    },
    delete(key) {
      entries.delete(key)
    },
    clear() {
      entries.clear()
    },
    size() {
      return entries.size
    },
  }
}

/**
 * Read through a cache, turning a load failure into an `errors[]` entry plus
 * the caller's fallback value.
 *
 * @template T
 * @param {ReturnType<typeof createCache>} cache cache instance.
 * @param {string} key cache key.
 * @param {number} ttlMs freshness window in ms.
 * @param {Array<{ source: string, message: string }>} errors error sink.
 * @param {string} source data source label for `errors[]`.
 * @param {() => Promise<T>} loader loader used on a miss.
 * @param {T} fallback value returned when the load fails.
 * @returns {Promise<T>}
 */
export async function fromCache(cache, key, ttlMs, errors, source, loader, fallback) {
  try {
    return await cache.get(key, ttlMs, loader)
  } catch (error) {
    errors.push({ source, message: errorMessage(error) })
    return fallback
  }
}

/**
 * Whether a command failure was a timeout (transient) rather than a definitive
 * rejection such as an unsupported flag.
 *
 * @param {unknown} error whatever `execCommand` rejected with.
 * @returns {boolean}
 */
export function isTimeoutError(error) {
  return error !== null && typeof error === 'object' && /** @type {{ timedOut?: boolean }} */ (error).timedOut === true
}

/**
 * Message of an unknown thrown value.
 *
 * @param {unknown} error whatever was thrown.
 * @returns {string}
 */
export function errorMessage(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

/**
 * Sleep for the given number of milliseconds. The timer is intentionally not
 * `unref()`d: it is a short in-call wait (a CPU delta window), so the process
 * must not be allowed to exit while a collector is still sampling.
 *
 * @param {number} ms delay.
 * @returns {Promise<void>}
 */
export function sleep(ms) {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/**
 * Round to `digits` decimal places; `null`/non-finite input becomes `null` so
 * optional fields stay JSON `null` instead of `NaN`.
 *
 * @param {number | null | undefined} value input number.
 * @param {number} [digits] decimal places, default 1.
 * @returns {number | null}
 */
export function round(value, digits = 1) {
  if (value === null || value === undefined) return null
  const number = Number(value)
  if (!Number.isFinite(number)) return null
  const factor = 10 ** digits
  return Math.round(number * factor) / factor
}

/**
 * Parse the header-less `ps -A -o pid=,ppid=,user=,%cpu=,%mem=,rss=,vsz=,etime=,state=,comm=`
 * output. `comm` (the full executable path) is the last column and may contain
 * spaces, so the leading columns are matched by shape rather than split blindly.
 *
 * @param {string} text `ps` stdout.
 * @returns {{ rows: Array<Record<string, unknown>>, running: number, sleeping: number }}
 */
export function parseProcessList(text) {
  const rows = []
  let running = 0
  let sleeping = 0
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    const match = PS_LINE.exec(line)
    if (match === null) continue
    const pid = Number(match[1])
    let command = (match[10] ?? '').trim()
    if (command === '') command = `pid ${pid}`
    const state = match[9]
    const name = command.split('/').pop()?.trim() || command
    if (state.startsWith('R')) running += 1
    if (state.startsWith('S') || state.startsWith('I')) sleeping += 1
    rows.push({
      pid,
      ppid: Number(match[2]),
      user: match[3],
      command,
      name,
      cpuPercent: round(Number(match[4])),
      memoryPercent: round(Number(match[5])),
      rssBytes: Number(match[6]) * 1024,
      vsizeBytes: Number(match[7]) * 1024,
      powerImpact: null,
      threads: null,
      state,
      elapsed: match[8],
    })
  }
  return { rows, running, sleeping }
}

/** One `ps -Ao ... comm` line: nine fixed columns then the free-form command. */
const PS_LINE =
  /^\s*(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+)(?:\s+(.*?))?\s*$/

/** `df -k -P` data line; the filesystem and mount columns may contain spaces. */
const DF_LINE = /^(.+?)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(.+?)\s*$/

/**
 * Parse `df -k -P` into contract-shaped disk rows. Blocks are 1024-byte units,
 * so byte fields are `blocks * 1024`.
 *
 * @param {string} text `df` stdout.
 * @returns {Array<{ mount: string, device: string, filesystem: string, totalBytes: number,
 *   usedBytes: number, freeBytes: number, usedPercent: number, removable: boolean,
 *   internal: boolean | null }>}
 */
export function parseDfOutput(text) {
  const disks = []
  for (const line of text.split('\n')) {
    if (line.trim() === '' || line.startsWith('Filesystem')) continue
    const match = DF_LINE.exec(line)
    if (match === null) continue
    const device = match[1].trim()
    const totalBytes = Number(match[2]) * 1024
    const usedBytes = Number(match[3]) * 1024
    const freeBytes = Number(match[4]) * 1024
    const mount = match[6].trim()
    if (mount === '') continue
    disks.push({
      mount,
      device,
      filesystem: device,
      totalBytes,
      usedBytes,
      freeBytes,
      usedPercent: round(Number(match[5])),
      removable: mount.startsWith('/Volumes/'),
      internal: mount === '/' || mount.startsWith('/System/Volumes') ? true : null,
    })
  }
  return disks
}

/**
 * Parse `who` / `who -u` output. Handles both the BSD date form
 * (`Nov  9 09:54`) and the GNU ISO form (`2026-11-09 09:54`), plus the optional
 * idle time and pid that `who -u` appends and the optional `(host)` suffix.
 *
 * @param {string} text `who` stdout.
 * @param {Date} [now] reference instant used to infer the login year (BSD form).
 * @returns {Array<{ name: string, terminal: string, loginTime: string | null,
 *   idle: string | null, host: string | null }>}
 */
export function parseWhoOutput(text, now = new Date()) {
  const users = []
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue
    const match = /^(\S+)\s+(\S+)\s+(.+)$/.exec(line)
    if (match === null) continue
    const name = match[1]
    const terminal = match[2]
    let rest = match[3].trim()
    let host = null
    const hostMatch = /\(([^()]*)\)\s*$/.exec(rest)
    if (hostMatch !== null) {
      host = hostMatch[1].trim()
      rest = rest.slice(0, hostMatch.index).trim()
    }
    let loginTime = null
    const bsd = /^([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{2}):(\d{2})\s*(.*)$/.exec(rest)
    const iso = bsd === null ? /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})\s*(.*)$/.exec(rest) : null
    if (bsd !== null) {
      loginTime = bsdLoginIso(bsd[1], Number(bsd[2]), Number(bsd[3]), Number(bsd[4]), now)
      rest = bsd[5]
    } else if (iso !== null) {
      const date = new Date(
        Number(iso[1]),
        Number(iso[2]) - 1,
        Number(iso[3]),
        Number(iso[4]),
        Number(iso[5]),
        0,
        0,
      )
      if (!Number.isNaN(date.getTime())) loginTime = date.toISOString()
      rest = iso[6]
    }
    // who -u appends "<idle> <pid>"; who appends nothing.
    const tokens = rest.trim().split(/\s+/).filter(Boolean)
    if (tokens.length > 0 && /^\d+$/.test(tokens[tokens.length - 1])) tokens.pop()
    const idle = tokens.length > 0 ? tokens[tokens.length - 1] : null
    users.push({ name, terminal, loginTime, idle, host })
  }
  return users
}

/**
 * Convert a BSD `who` date (month name, day, hh, mm) into an ISO string in the
 * local time zone. The year is inferred: a date far in the future belongs to the
 * previous year.
 *
 * @param {string} monthName three-letter English month.
 * @param {number} day day of month.
 * @param {number} hours hours.
 * @param {number} minutes minutes.
 * @param {Date} now reference instant.
 * @returns {string | null} ISO timestamp, or null for an unparseable month.
 */
function bsdLoginIso(monthName, day, hours, minutes, now) {
  const month = MONTHS.indexOf(monthName)
  if (month === -1) return null
  let date = new Date(now.getFullYear(), month, day, hours, minutes, 0, 0)
  if (date.getTime() > now.getTime() + 24 * 60 * 60 * 1000) {
    date = new Date(now.getFullYear() - 1, month, day, hours, minutes, 0, 0)
  }
  return date.toISOString()
}

/** English month names as printed by BSD `who`. */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/**
 * Parse a flat `ioreg`-style object literal body such as
 * `"Device Utilization %"=100,"Alloc system memory"=21340864512`.
 * `ioreg -w 0` prints these compactly, with quoted keys and either quoted
 * strings or bare numbers as values. Nested `{...}`/`(...)` values are kept as
 * raw text (the collectors only read flat performance/telemetry objects).
 *
 * @param {string} body object body without the surrounding braces.
 * @returns {Record<string, string | number>} parsed key/value pairs.
 */
export function parseKeyValueObject(body) {
  /** @type {Record<string, string | number>} */
  const parsed = {}
  const parts = []
  let depth = 0
  let inString = false
  let start = 0
  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]
    if (char === '"' && body[index - 1] !== '\\') {
      inString = !inString
      continue
    }
    if (inString) continue
    if (char === '{' || char === '(') depth += 1
    else if (char === '}' || char === ')') depth -= 1
    else if (char === ',' && depth === 0) {
      parts.push(body.slice(start, index))
      start = index + 1
    }
  }
  parts.push(body.slice(start))
  for (const part of parts) {
    const equalsAt = part.indexOf('=')
    if (equalsAt === -1) continue
    const key = part
      .slice(0, equalsAt)
      .trim()
      .replace(/^"|"$/g, '')
    const raw = part.slice(equalsAt + 1).trim()
    if (raw === '') continue
    if (raw.startsWith('"') && raw.endsWith('"')) {
      parsed[key] = raw.slice(1, -1)
    } else if (/^-?\d+$/.test(raw)) {
      parsed[key] = Number(raw)
    } else if (raw === 'Yes' || raw === 'No') {
      parsed[key] = raw
    } else {
      parsed[key] = raw
    }
  }
  return parsed
}

/** Size string as printed by `top` (e.g. `9156M+`, `4000K`, `1.2G`, `0B`). */
const HUMAN_SIZE = /^([\d.]+)\s*([KMGTPE])?i?B?[+-]?$/i
/** Binary multiplier per size unit. */
const SIZE_UNITS = { '': 0, K: 1, M: 2, G: 3, T: 4, P: 5, E: 6 }

/**
 * Convert a human size string (as printed by `top`, or a `sysctl` swap value)
 * into bytes.
 *
 * @param {string | number} text size text such as `9156M`, `4000K`, `1.2G`.
 * @returns {number | null} bytes, or null when unparseable.
 */
export function parseHumanBytes(text) {
  const match = HUMAN_SIZE.exec(String(text).trim())
  if (match === null) return null
  const value = Number(match[1])
  if (!Number.isFinite(value)) return null
  const exponent = SIZE_UNITS[(match[2] ?? '').toUpperCase()] ?? 0
  return Math.round(value * 1024 ** exponent)
}
