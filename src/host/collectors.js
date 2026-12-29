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
import { collectProcessDetail, round } from './util.js'

/** Process sort keys accepted by the service and the HTTP API. */
export const PROCESS_SORTS = Object.freeze(['cpu', 'memory', 'power', 'diskWrite', 'diskRead'])
/** Process sort key -> cumulative I/O byte field on `ProcessRow`. */
const DISK_SORT_FIELDS = Object.freeze({ diskWrite: 'diskWriteBytes', diskRead: 'diskReadBytes' })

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
    const [processes, power, diskIo] = await Promise.all([
      platform.collectProcesses(errors),
      platform.collectPower(errors),
      platform.collectProcDiskIo(errors),
    ])
    const rows = mergePowerRows(processes.rows, power.rows, os.totalmem())
    mergeDiskIoRows(rows, diskIo.rows)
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
     * @param {{ processLimit?: number, processSort?: 'cpu' | 'memory' | 'power' | 'diskWrite' | 'diskRead' }} [options]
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
     * Detailed view of one process: identity, start time, command line, and
     * the latest resource sample (CPU, memory, disk I/O, power). Detail comes
     * from a single `ps -ww` lookup; resource fields come from the same merged
     * dataset the process list uses, so the numbers match the table.
     *
     * @param {number} pid process id (validated as a positive integer).
     * @returns {Promise<{ value: Record<string, unknown> | null,
     *   errors: Array<Record<string, string>> }>} `null` when the process is gone.
     */
    async processDetail(pid) {
      const target = Number(pid)
      if (!Number.isInteger(target) || target <= 0) return { value: null, errors: [] }
      const errors = []
      const [detail, dataset] = await Promise.all([
        collectProcessDetail(target).catch((error) => {
          errors.push({ source: 'ps', message: error instanceof Error ? error.message : String(error) })
          return null
        }),
        processDataset(errors),
      ])
      if (detail === null) return { value: null, errors }
      const row = dataset.rows.find((candidate) => Number(candidate.pid) === target)
      return {
        value: {
          ...detail,
          // Identity/resource fields the table already has take the merged
          // dataset's values; the ps-specific ones (start time, argv …) win.
          command: detail.command,
          name: detail.name ?? row?.name,
          user: row?.user ?? detail.user,
          state: row?.state ?? detail.state,
          cpuPercent: finiteOr(row?.cpuPercent, detail.cpuPercent),
          memoryPercent: finiteOr(row?.memoryPercent, detail.memoryPercent),
          rssBytes: finiteOr(row?.rssBytes, detail.rssBytes),
          vsizeBytes: finiteOr(row?.vsizeBytes, detail.vsizeBytes),
          powerImpact: finiteOr(row?.powerImpact, null),
          threads: finiteOr(row?.threads, null),
          diskReadBytes: finiteOr(row?.diskReadBytes, null),
          diskWriteBytes: finiteOr(row?.diskWriteBytes, null),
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
        platform.collectProcDiskIo(errors),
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
      diskReadBytes: null,
      diskWriteBytes: null,
    }
    rows.push(row)
    byPid.set(pid, row)
  }
  return rows
}

/**
 * Merge per-process cumulative disk I/O counters (bytes) into the merged rows
 * by pid. Rows without a sample keep `null` (rendered as `—`).
 *
 * @param {Array<Record<string, unknown>>} rows merged process rows (mutated).
 * @param {Array<Record<string, unknown>>} diskIoRows rows from `collectProcDiskIo`.
 */
function mergeDiskIoRows(rows, diskIoRows) {
  if (!Array.isArray(diskIoRows) || diskIoRows.length === 0) return
  /** @type {Map<number, Record<string, unknown>>} */
  const byPid = new Map(rows.map((row) => [Number(row.pid), row]))
  for (const entry of diskIoRows) {
    const pid = Number(entry.pid)
    if (!Number.isInteger(pid)) continue
    const row = byPid.get(pid)
    if (row === undefined) continue
    if (typeof entry.diskReadBytes === 'number' && Number.isFinite(entry.diskReadBytes)) {
      row.diskReadBytes = Math.max(0, Math.round(entry.diskReadBytes))
    }
    if (typeof entry.diskWriteBytes === 'number' && Number.isFinite(entry.diskWriteBytes)) {
      row.diskWriteBytes = Math.max(0, Math.round(entry.diskWriteBytes))
    }
  }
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
 * `diskWrite` / `diskRead` rank by the per-process cumulative I/O byte counters
 * (`diskWriteBytes` / `diskReadBytes`). Rows without data (non-macOS platforms,
 * or a process that performed no I/O) sort as `0`, so they always trail rows
 * that carry real counters; when no row has data the order degrades to `cpu`.
 *
 * @param {'cpu' | 'memory' | 'power' | 'diskWrite' | 'diskRead'} sort sort key.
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
  const diskField = DISK_SORT_FIELDS[sort]
  if (diskField !== undefined) {
    const hasDisk = rows.some((row) => typeof row[diskField] === 'number' && Number.isFinite(row[diskField]))
    if (!hasDisk) return sortRows(rows, 'cpu')
    return rows.slice().sort(
      (left, right) =>
        Number(right[diskField] ?? 0) - Number(left[diskField] ?? 0) ||
        Number(right.cpuPercent) - Number(left.cpuPercent),
    )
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
 * @returns {'cpu' | 'memory' | 'power' | 'diskWrite' | 'diskRead'}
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

/**
 * Return `value` when it is a finite number, else the fallback.
 *
 * @param {unknown} value candidate number.
 * @param {number | null} fallback value to use when `value` is not a number.
 * @returns {number | null}
 */
function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}
