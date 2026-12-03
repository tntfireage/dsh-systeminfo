/**
 * Collector facade: chooses the platform implementation, merges the `top`
 * per-process POWER sample into the `ps` process list, and assembles
 * contract-shaped snapshots.
 *
 * Every method resolves with `{ value, errors }`; `errors` is an array of
 * `{ source, message }` entries for sources that failed on this call. Collectors
 * never throw — a failed source degrades to `null`/an empty list instead of
 * rejecting a snapshot.
 */

import os from 'node:os'

import { createGenericCollectors } from './platform/generic.js'
import { createLinuxCollectors } from './platform/linux.js'
import { createMacosCollectors } from './platform/macos.js'
import { createWindowsCollectors } from './platform/windows.js'
import { round } from './util.js'

/** Process sort keys accepted by the service and the HTTP API. */
export const PROCESS_SORTS = Object.freeze(['cpu', 'memory', 'power'])

/**
 * Create the platform-dispatching collector set.
 *
 * @param {{ sampleMs?: number, energySampleMs?: number, maxProcesses?: number }} [options]
 *   collector options (currently only `maxProcesses` is used, as the hard cap
 *   for returned process rows).
 * @returns {Record<string, unknown>} collector facade.
 */
export function createCollectors(options = {}) {
  const maxProcesses = normalizeInteger(options.maxProcesses, 200, 1, 1000)
  const platform = createPlatformCollectors(options)

  /**
   * Collect both process sources and merge per-process POWER into the rows.
   *
   * @param {Array<{ source: string, message: string }>} errors error sink.
   * @returns {Promise<{ rows: Array<Record<string, unknown>>, summary: Record<string, number>,
   *   powerRows: Array<Record<string, unknown>> }>}
   */
  async function processDataset(errors) {
    const [processes, power] = await Promise.all([
      platform.collectProcesses(errors),
      platform.collectPower(errors),
    ])
    const rows = mergePowerRows(processes.rows, power.rows, os.totalmem())
    return {
      rows,
      powerRows: power.rows,
      summary: {
        total: rows.length,
        running: processes.running,
        sleeping: processes.sleeping,
        threads: power.summary?.threads ?? 0,
      },
    }
  }

  return {
    /** Platform label (`macos` / `linux` / `generic`) for diagnostics. */
    platform: platform.name,
    /** Hard cap on returned process rows. */
    maxProcesses,

    /**
     * Full `SystemSnapshot` assembled from every source in parallel.
     *
     * @param {{ processLimit?: number, processSort?: 'cpu' | 'memory' | 'power' }} [options]
     * @returns {Promise<{ value: Record<string, unknown>, errors: Array<Record<string, string>> }>}
     */
    async snapshot(options = {}) {
      const processLimit = normalizeInteger(options.processLimit, 20, 1, maxProcesses)
      const processSort = normalizeSort(options.processSort)
      const errors = []
      const startedAt = Date.now()
      const [host, cpu, memory, gpu, dataset, battery, disks, users] = await Promise.all([
        platform.collectHost(errors),
        platform.collectCpu(errors),
        platform.collectMemory(errors),
        platform.collectGpu(errors),
        processDataset(errors),
        platform.collectBattery(errors),
        platform.collectDisks(errors),
        platform.collectUsers(errors),
      ])
      const processes = sortRows(dataset.rows, processSort).slice(0, processLimit)
      const energyProcesses = sortRows(
        dataset.rows.filter((row) => row.powerImpact !== null && row.powerImpact !== undefined),
        'power',
      ).slice(0, Math.min(processLimit, 20))
      return {
        value: {
          ok: true,
          generatedAt: new Date().toISOString(),
          durationMs: Date.now() - startedAt,
          host,
          cpu,
          memory,
          gpu,
          energy: { ...battery, processes: energyProcesses },
          processes,
          processSummary: dataset.summary,
          users,
          disks,
          // Copy: a stale-while-revalidate refresh that fails later must not
          // mutate the `errors[]` of an already-assembled (possibly cached)
          // snapshot.
          errors: errors.slice(),
        },
        errors,
      }
    },

    /**
     * Sorted, limited process rows plus the pre-limit total and summary.
     *
     * @param {{ sort?: string, limit?: number }} [options]
     * @returns {Promise<{ value: { rows: Array<Record<string, unknown>>, total: number,
     *   summary: Record<string, number> }, errors: Array<Record<string, string>> }>}
     */
    async processes(options = {}) {
      const sort = normalizeSort(options.sort)
      const limit = normalizeInteger(options.limit, 50, 1, maxProcesses)
      const errors = []
      const dataset = await processDataset(errors)
      return {
        value: {
          rows: sortRows(dataset.rows, sort).slice(0, limit),
          total: dataset.rows.length,
          summary: dataset.summary,
        },
        errors,
      }
    },

    /**
     * `EnergySnapshot` plus the top per-process power rows.
     *
     * @param {{ limit?: number }} [options]
     * @returns {Promise<{ value: Record<string, unknown>, errors: Array<Record<string, string>> }>}
     */
    async energy(options = {}) {
      const limit = normalizeInteger(options.limit, 20, 1, maxProcesses)
      const errors = []
      const [battery, dataset] = await Promise.all([platform.collectBattery(errors), processDataset(errors)])
      const processes = sortRows(
        dataset.rows.filter((row) => row.powerImpact !== null && row.powerImpact !== undefined),
        'power',
      ).slice(0, limit)
      return { value: { ...battery, processes }, errors }
    },

    /** @returns {Promise<{ value: Array<Record<string, unknown>>, errors: Array<Record<string, string>> }>} */
    async disks() {
      const errors = []
      return { value: await platform.collectDisks(errors), errors }
    },

    /** @returns {Promise<{ value: Record<string, unknown>, errors: Array<Record<string, string>> }>} */
    async cpu() {
      const errors = []
      return { value: await platform.collectCpu(errors), errors }
    },

    /** @returns {Promise<{ value: Record<string, unknown>, errors: Array<Record<string, string>> }>} */
    async memory() {
      const errors = []
      return { value: await platform.collectMemory(errors), errors }
    },

    /** @returns {Promise<{ value: Record<string, unknown>, errors: Array<Record<string, string>> }>} */
    async gpu() {
      const errors = []
      return { value: await platform.collectGpu(errors), errors }
    },

    /** @returns {Promise<{ value: Array<Record<string, unknown>>, errors: Array<Record<string, string>> }>} */
    async users() {
      const errors = []
      return { value: await platform.collectUsers(errors), errors }
    },

    /**
     * Warm the cheap sources (CPU delta, memory, process list) off the request
     * path. The host block is included too: it is cheap itself but kicks off the
     * slow hardware/display probe at plugin start instead of first page view.
     */
    async warmCore() {
      const errors = []
      await Promise.all([
        platform.collectHost(errors),
        platform.collectCpu(errors),
        platform.collectMemory(errors),
        platform.collectProcesses(errors),
      ])
    },

    /** Warm the GPU probes (ioreg is fast; `system_profiler` is cached for 60s). */
    async warmGpu() {
      const errors = []
      await platform.collectGpu(errors)
    },

    /** Warm the slow energy sources (`top -o power`, battery telemetry). */
    async warmEnergy() {
      const errors = []
      await Promise.all([platform.collectPower(errors), platform.collectBattery(errors)])
    },

    /** Drop caches and per-platform state. */
    dispose() {
      platform.dispose()
    },
  }
}

/**
 * Pick the platform collector implementation for the running host.
 *
 * @param {{ maxProcesses?: number }} options collector options.
 * @returns {Record<string, unknown>} platform collector object.
 */
function createPlatformCollectors(options) {
  if (process.platform === 'darwin') return createMacosCollectors(options)
  if (process.platform === 'linux') return createLinuxCollectors(options)
  if (process.platform === 'win32') return createWindowsCollectors(options)
  return createGenericCollectors(options)
}

/**
 * Merge the `top -o power` rows into the `ps` rows by pid. Rows that exist only
 * in the `top` sample (kernel tasks or processes `ps` misses) are appended so
 * the energy list is not silently truncated.
 *
 * @param {Array<Record<string, unknown>>} processRows rows from `ps`.
 * @param {Array<Record<string, unknown>>} powerRows rows from `top`.
 * @param {number} totalMemoryBytes host memory, used to derive `memoryPercent`
 *   for top-only rows.
 * @returns {Array<Record<string, unknown>>} merged rows (copies, safe to sort).
 */
function mergePowerRows(processRows, powerRows, totalMemoryBytes) {
  const rows = processRows.map((row) => ({ ...row }))
  /** @type {Map<number, Record<string, unknown>>} */
  const byPid = new Map(rows.map((row) => [Number(row.pid), row]))
  for (const power of powerRows) {
    const pid = Number(power.pid)
    if (!Number.isInteger(pid)) continue
    const existing = byPid.get(pid)
    if (existing !== undefined) {
      existing.powerImpact = power.powerImpact ?? null
      if ((existing.cpuPercent === null || existing.cpuPercent === 0) && typeof power.cpuPercent === 'number') {
        existing.cpuPercent = power.cpuPercent
      }
      // `top`'s #TH column is the only cheap per-process thread count on macOS;
      // merge it for the ranked rows so ProcessRow.threads is filled.
      if (typeof power.threads === 'number') existing.threads = power.threads
      continue
    }
    const command =
      typeof power.command === 'string' && power.command.trim() !== '' ? power.command : `pid ${String(pid)}`
    const rssBytes = typeof power.memoryBytes === 'number' ? power.memoryBytes : 0
    const row = {
      pid,
      ppid: null,
      user: typeof power.user === 'string' ? power.user : 'unknown',
      command,
      name: command.split('/').pop()?.trim() || command,
      cpuPercent: power.cpuPercent ?? 0,
      memoryPercent:
        totalMemoryBytes > 0 && rssBytes > 0 ? round((rssBytes / totalMemoryBytes) * 100) : 0,
      rssBytes,
      vsizeBytes: null,
      powerImpact: power.powerImpact ?? null,
      threads: typeof power.threads === 'number' ? power.threads : null,
      state: null,
      elapsed: null,
    }
    rows.push(row)
    byPid.set(pid, row)
  }
  return rows
}

/**
 * Sort rows without mutating the input.
 *
 * `power` ranks only rows that actually carry a `powerImpact`: a process the
 * `top -o power` sample does not rank cannot be ordered meaningfully against
 * ranked ones, and mixing them would break the strict descending ranking the
 * dashboard draws. When no row has power data at all (non-macOS platform, or the
 * `top` sample failed) the sort degrades to `cpu`, as the contract requires.
 *
 * @param {Array<Record<string, unknown>>} rows process rows.
 * @param {'cpu' | 'memory' | 'power'} sort sort key.
 * @returns {Array<Record<string, unknown>>} a sorted copy.
 */
function sortRows(rows, sort) {
  if (sort === 'power') {
    const ranked = rows.filter((row) => row.powerImpact !== null && row.powerImpact !== undefined)
    if (ranked.length > 0) {
      return ranked.sort(
        (left, right) =>
          Number(right.powerImpact) - Number(left.powerImpact) || Number(right.cpuPercent) - Number(left.cpuPercent),
      )
    }
    return sortRows(rows, 'cpu')
  }
  const copy = rows.slice()
  if (sort === 'memory') {
    copy.sort((left, right) => Number(right.rssBytes) - Number(left.rssBytes))
  } else {
    copy.sort((left, right) => Number(right.cpuPercent) - Number(left.cpuPercent))
  }
  return copy
}

/**
 * Normalize a process sort value, defaulting to `cpu`.
 *
 * @param {unknown} value requested sort.
 * @returns {'cpu' | 'memory' | 'power'}
 */
export function normalizeSort(value) {
  return PROCESS_SORTS.includes(/** @type {string} */ (value)) ? /** @type {'cpu'} */ (value) : 'cpu'
}

/**
 * Clamp an integer option into `[min, max]`, falling back when absent/invalid.
 *
 * @param {unknown} value requested value.
 * @param {number} fallback default.
 * @param {number} min lower bound.
 * @param {number} max upper bound.
 * @returns {number}
 */
export function normalizeInteger(value, fallback, min, max) {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number) || !Number.isInteger(number)) return fallback
  return Math.min(Math.max(number, min), max)
}
