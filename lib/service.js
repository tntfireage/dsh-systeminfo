/**
 * `ctx.systemInfo` — the host service other DSH plugins consume.
 *
 * `createSystemInfoService(ctx, options)` builds a collector set, keeps a ~1s
 * result cache with in-flight de-duplication, and runs background sampling so an
 * HTTP/dashboard request is normally served from memory (<300 ms) instead of
 * waiting on `ps` / `top` / `system_profiler`. `snapshot()` never rejects: a
 * failed source becomes `null` in its field plus an `errors[]` entry, and `ok`
 * stays `true` because the service itself is available.
 *
 * @example
 * export const inject = ['systemInfo']
 * export function apply(ctx) {
 *   ctx.effect(() => {
 *     const id = setInterval(async () => {
 *       const snap = await ctx.systemInfo.snapshot({ processLimit: 10, processSort: 'cpu' })
 *       console.log(snap.cpu.usagePercent, snap.memory.usedPercent)
 *     }, 5000)
 *     return () => clearInterval(id)
 *   })
 * }
 */

import os from 'node:os'

import { createCollectors, normalizeInteger, normalizeSort } from './collectors.js'
import { createCache, errorMessage, round } from './util.js'

/** Service contract version, exposed as `ctx.systemInfo.version`. */
export const SERVICE_VERSION = 1

/** Cache window for assembled results (contract: same data reused within 1s). */
const RESULT_TTL_MS = 1000

/** Stop background sampling when nobody has called the service for this long. */
const IDLE_STOP_MS = 60_000

/** GPU probes refresh less often than CPU/memory; the ioreg call is cheap but not free. */
const GPU_WARM_INTERVAL_MS = 10_000

/** Defaults for every configurable option (see docs/ARCHITECTURE.md section 3). */
export const SERVICE_DEFAULTS = Object.freeze({
  sampleMs: 1000,
  energySampleMs: 5000,
  maxProcesses: 200,
})

/**
 * Create the `systemInfo` service.
 *
 * @param {unknown} ctx cordis host context (accepted for API parity; timers are
 *   owned by the service and released by {@link SystemInfoService.dispose}).
 * @param {{
 *   sampleMs?: number,
 *   energySampleMs?: number,
 *   maxProcesses?: number,
 * }} [options] service options.
 * @returns {SystemInfoService} the service implementation registered via
 *   `ctx.provide('systemInfo', …)`.
 */
export function createSystemInfoService(ctx, options = {}) {
  void ctx
  const config = normalizeServiceOptions(options)
  const collectors = createCollectors(config)
  const cache = createCache()

  let disposed = false
  let lastAccessAt = Date.now()
  let lastEnergyWarmAt = 0
  let lastGpuWarmAt = 0
  /** @type {NodeJS.Timeout[]} */
  const timers = []

  /** Mark the service as recently used so background sampling keeps running. */
  function touch() {
    lastAccessAt = Date.now()
  }

  /**
   * Read through the ~1s result cache; concurrent identical calls share one
   * collection.
   *
   * @template T
   * @param {string} key cache key.
   * @param {() => Promise<T>} load result builder.
   * @returns {Promise<T>}
   */
  function cached(key, load) {
    return cache.get(key, RESULT_TTL_MS, load)
  }

  /**
   * Build a snapshot, converting an unexpected collector failure into a valid
   * (mostly empty) snapshot with an `errors[]` entry — `snapshot()` must never
   * reject.
   *
   * @param {{ processLimit: number, processSort: 'cpu' | 'memory' | 'power' }} settings
   * @returns {Promise<Record<string, unknown>>}
   */
  async function buildSnapshot(settings) {
    try {
      const result = await collectors.snapshot(settings)
      return result.value
    } catch (error) {
      return emptySnapshot(error)
    }
  }

  /**
   * Background tick: warm the cheap sources every `sampleMs`, the slow power
   * sources every `energySampleMs`, and the GPU probes every 10s — but only while
   * the service is being used (an abandoned dashboard must not burn CPU).
   *
   * Each warm source is fired independently instead of awaited in sequence: the
   * collectors de-duplicate in-flight work through their own caches, and a slow
   * `top` / `system_profiler` must not delay the next cheap sample.
   */
  function backgroundTick() {
    if (disposed) return
    if (Date.now() - lastAccessAt > IDLE_STOP_MS) return
    void collectors.warmCore().catch(() => {
      // Background warming is best-effort; the request path retries and reports.
    })
    const now = Date.now()
    if (now - lastGpuWarmAt >= GPU_WARM_INTERVAL_MS) {
      lastGpuWarmAt = now
      void collectors.warmGpu().catch(() => {})
    }
    if (now - lastEnergyWarmAt >= config.energySampleMs) {
      lastEnergyWarmAt = now
      void collectors.warmEnergy().catch(() => {})
    }
  }

  /** Kick off every first collection immediately after the plugin is applied. */
  function prime() {
    lastAccessAt = Date.now()
    lastEnergyWarmAt = 0
    lastGpuWarmAt = 0
    backgroundTick()
  }

  const sampleMs = Math.max(250, config.sampleMs)
  const interval = setInterval(() => {
    backgroundTick()
  }, sampleMs)
  interval.unref?.()
  timers.push(interval)
  const primer = setTimeout(prime, 0)
  primer.unref?.()
  timers.push(primer)

  /** @type {SystemInfoService} */
  const service = {
    version: SERVICE_VERSION,

    /**
     * Full system snapshot. Never rejects.
     *
     * @param {{ processLimit?: number, processSort?: 'cpu' | 'memory' | 'power' }} [opts]
     * @returns {Promise<Record<string, unknown>>} SystemSnapshot.
     */
    async snapshot(opts = {}) {
      touch()
      const settings = normalizeSnapshotOptions(opts, config.maxProcesses)
      return cached(`snapshot:${settings.processSort}:${settings.processLimit}`, () => buildSnapshot(settings))
    },

    /**
     * Process rows sorted by `sort` (default cpu) and limited to `limit`
     * (default 50, capped by `maxProcesses`).
     *
     * @param {{ sort?: 'cpu' | 'memory' | 'power', limit?: number }} [opts]
     * @returns {Promise<Array<Record<string, unknown>>>} ProcessRow[].
     */
    async processes(opts = {}) {
      touch()
      const page = await service.processPage(opts)
      return page.rows
    },

    /**
     * Additive helper for the HTTP `/api/processes` endpoint: rows plus the
     * pre-limit total and summary. Not required by the service contract, but
     * `processes()` returns only the rows, so the page needs this for `total`.
     *
     * @param {{ sort?: 'cpu' | 'memory' | 'power', limit?: number }} [opts]
     * @returns {Promise<{ rows: Array<Record<string, unknown>>, total: number,
     *   summary: Record<string, number> }>}
     */
    async processPage(opts = {}) {
      touch()
      const sort = normalizeSort(opts.sort)
      const limit = normalizeInteger(opts.limit, 50, 1, config.maxProcesses)
      return cached(`processes:${sort}:${limit}`, async () => {
        const result = await collectors.processes({ sort, limit })
        return result.value
      })
    },

    /**
     * Detailed view of one process (identity, command line, resource sample).
     * Not cached: a detail dialog is opened on demand and should show a fresh
     * sample; `collectProcessDetail` is a single fast `ps -p` call.
     *
     * @param {number} pid process id.
     * @returns {Promise<Record<string, unknown> | null>} ProcessDetail, or null
     *   when the process does not exist.
     */
    async processDetail(pid) {
      touch()
      const target = Number(pid)
      if (!Number.isInteger(target) || target <= 0) return null
      if (typeof collectors.processDetail !== 'function') return null
      const result = await collectors.processDetail(target)
      return result.value
    },

    /**
     * Energy snapshot (battery/mains state, watts) plus the top per-process
     * power rows.
     *
     * @param {{ limit?: number }} [opts]
     * @returns {Promise<Record<string, unknown>>} EnergySnapshot.
     */
    async energy(opts = {}) {
      touch()
      const limit = normalizeInteger(opts.limit, 20, 1, 500)
      return cached(`energy:${limit}`, async () => {
        const result = await collectors.energy({ limit })
        return result.value
      })
    },

    /**
     * Disk rows from `df -k -P` (bytes are `blocks * 1024`).
     * @returns {Promise<Array<Record<string, unknown>>>}
     */
    async disks() {
      touch()
      return cached('disks', async () => (await collectors.disks()).value)
    },

    /**
     * CPU snapshot (per core + aggregate + load average).
     * @returns {Promise<Record<string, unknown>>}
     */
    async cpu() {
      touch()
      return cached('cpu', async () => (await collectors.cpu()).value)
    },

    /**
     * Memory snapshot (bytes, swap, pressure).
     * @returns {Promise<Record<string, unknown>>}
     */
    async memory() {
      touch()
      return cached('memory', async () => (await collectors.memory()).value)
    },

    /**
     * GPU snapshot (devices, utilization, displays).
     * @returns {Promise<Record<string, unknown>>}
     */
    async gpu() {
      touch()
      return cached('gpu', async () => (await collectors.gpu()).value)
    },

    /**
     * Login sessions from `who`.
     * @returns {Promise<Array<Record<string, unknown>>>}
     */
    async users() {
      touch()
      return cached('users', async () => (await collectors.users()).value)
    },

    /** Stop background sampling and drop every cached result. */
    dispose() {
      if (disposed) return
      disposed = true
      for (const timer of timers.splice(0)) {
        clearInterval(timer)
        clearTimeout(timer)
      }
      cache.clear()
      collectors.dispose()
    },
  }

  return service
}

/**
 * Validate/normalize the service options.
 *
 * @param {{ sampleMs?: number, energySampleMs?: number, maxProcesses?: number }} options
 * @returns {{ sampleMs: number, energySampleMs: number, maxProcesses: number }}
 */
export function normalizeServiceOptions(options = {}) {
  const source = options !== null && typeof options === 'object' ? options : {}
  return {
    sampleMs: normalizeInteger(source.sampleMs, SERVICE_DEFAULTS.sampleMs, 250, 60_000),
    energySampleMs: normalizeInteger(source.energySampleMs, SERVICE_DEFAULTS.energySampleMs, 1000, 300_000),
    maxProcesses: normalizeInteger(source.maxProcesses, SERVICE_DEFAULTS.maxProcesses, 1, 1000),
  }
}

/**
 * Normalize the `snapshot()` argument bag.
 *
 * @param {{ processLimit?: number, processSort?: 'cpu' | 'memory' | 'power' }} [opts]
 * @param {number} maxProcesses cap from configuration.
 * @returns {{ processLimit: number, processSort: 'cpu' | 'memory' | 'power' }}
 */
export function normalizeSnapshotOptions(opts = {}, maxProcesses = SERVICE_DEFAULTS.maxProcesses) {
  const source = opts !== null && typeof opts === 'object' ? opts : {}
  return {
    processLimit: normalizeInteger(source.processLimit, 20, 1, maxProcesses),
    processSort: normalizeSort(source.processSort),
  }
}

/**
 * Minimal but contract-shaped snapshot used when collection itself throws.
 *
 * @param {unknown} error the unexpected failure.
 * @returns {Record<string, unknown>} SystemSnapshot.
 */
function emptySnapshot(error) {
  const cpus = os.cpus()
  const totalBytes = os.totalmem()
  const freeBytes = os.freemem()
  return {
    ok: true,
    generatedAt: new Date().toISOString(),
    durationMs: 0,
    host: {
      hostname: os.hostname(),
      platform: os.platform(),
      release: os.release(),
      arch: os.arch(),
      model: null,
      modelIdentifier: null,
      uptimeSec: Math.round(os.uptime()),
      bootTime: new Date(Date.now() - os.uptime() * 1000).toISOString(),
      nodeVersion: process.version,
      cpuModel: cpus[0]?.model ?? 'unknown',
      cpuCount: cpus.length,
      physicalCpuCount: null,
    },
    cpu: {
      usagePercent: 0,
      userPercent: 0,
      systemPercent: 0,
      idlePercent: 100,
      nicePercent: 0,
      loadAvg: [0, 0, 0],
      loadPercent: 0,
      perCore: [],
      temperatureC: null,
      source: 'unavailable',
    },
    memory: {
      totalBytes,
      usedBytes: Math.max(0, totalBytes - freeBytes),
      freeBytes,
      availableBytes: freeBytes,
      usedPercent: totalBytes > 0 ? round(((totalBytes - freeBytes) / totalBytes) * 100) : 0,
      wiredBytes: null,
      activeBytes: null,
      inactiveBytes: null,
      compressedBytes: null,
      cachedBytes: null,
      swapTotalBytes: null,
      swapUsedBytes: null,
      swapFreeBytes: null,
      pressurePercent: null,
      source: 'unavailable',
    },
    gpu: { available: false, utilizationPercent: null, devices: [], displays: [] },
    energy: {
      available: false,
      powerSource: 'Unknown',
      batteryPercent: null,
      charging: null,
      timeRemainingMin: null,
      batteryWatts: null,
      systemPowerWatts: null,
      systemLoadWatts: null,
      thermalPressure: null,
      processes: [],
      source: 'unavailable',
    },
    processes: [],
    processSummary: { total: 0, running: 0, sleeping: 0, threads: 0 },
    users: [],
    disks: [],
    errors: [{ source: 'snapshot', message: errorMessage(error) }],
  }
}
