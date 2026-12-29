/**
 * Generic POSIX collectors: the fallback used on any platform this plugin does
 * not specialize. It relies only on `node:os` plus the tools every POSIX system
 * ships (`ps`, `df -k -P`, `who`), and degrades to `null`/empty values for
 * everything it cannot measure (GPU, energy, per-process power).
 *
 * The two reusable pieces of this module — the `os.cpus()` delta sampler and
 * the cached `ps`/`df`/`who` loaders — are also what {@link file://./macos.js}
 * uses for its process/disk/user sections.
 */

import os from 'node:os'

import {
  createCache,
  execCommand,
  fromCache,
  parseDfOutput,
  parseProcessList,
  parseWhoOutput,
  PS_ARGS,
  round,
  sleep,
} from '../util.js'

/** Minimum window for a per-core CPU delta; shorter windows are too noisy. */
const CPU_DELTA_WINDOW_MS = 150

/**
 * Build a CPU snapshot with no measurable time delta (cold start fallback).
 *
 * @param {string} source the data source label written into `CpuSnapshot.source`.
 * @returns {Record<string, unknown>} a zeroed CPU snapshot.
 */
export function emptyCpuSnapshot(source) {
  return {
    usagePercent: 0,
    userPercent: 0,
    systemPercent: 0,
    idlePercent: 100,
    nicePercent: 0,
    loadAvg: [0, 0, 0],
    loadPercent: 0,
    perCore: [],
    temperatureC: null,
    source,
  }
}

/**
 * Build an empty GPU snapshot for platforms without a supported GPU probe.
 *
 * @param {string} source data source label.
 * @returns {Record<string, unknown>} `{ available: false, devices: [], displays: [] }`-shaped value.
 */
export function emptyGpuSnapshot(source) {
  return {
    available: false,
    utilizationPercent: null,
    devices: [],
    displays: [],
    source,
  }
}

/**
 * Build an "energy not available" snapshot (desktop / VM / no battery data).
 *
 * @param {string} source data source label.
 * @returns {Record<string, unknown>} EnergySnapshot without `processes`.
 */
export function unavailableEnergy(source) {
  return {
    available: false,
    powerSource: 'Unknown',
    batteryPercent: null,
    charging: null,
    timeRemainingMin: null,
    batteryWatts: null,
    systemPowerWatts: null,
    systemLoadWatts: null,
    thermalPressure: null,
    source,
  }
}

/**
 * Turn two `os.cpus()` samples into a contract-shaped `CpuSnapshot`: per-core
 * and aggregate percentages over the elapsed window, load average, and the
 * CPU count from the current sample.
 *
 * @param {import('node:os').CpuInfo[]} previous earlier sample.
 * @param {import('node:os').CpuInfo[]} current later sample.
 * @param {{ temperatureC?: number | null, source?: string }} [options]
 * @returns {Record<string, unknown>} CpuSnapshot.
 */
export function buildCpuSnapshot(previous, current, options = {}) {
  const perCore = current.map((core, index) => {
    const before = previous[index]?.times ?? { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 }
    return { index, ...percentages(timesDelta(before, core.times)) }
  })
  const aggregate = percentages(
    perCore.reduce(
      (total, core, index) => {
        const before = previous[index]?.times ?? { user: 0, nice: 0, sys: 0, idle: 0, irq: 0 }
        const delta = timesDelta(before, current[index].times)
        total.user += delta.user
        total.nice += delta.nice
        total.system += delta.system
        total.idle += delta.idle
        total.irq += delta.irq
        return total
      },
      { user: 0, nice: 0, system: 0, idle: 0, irq: 0 },
    ),
  )
  const cpuCount = current.length || 1
  const loadAvg = os.loadavg().map((value) => round(value, 2))
  return {
    usagePercent: aggregate.usagePercent,
    userPercent: aggregate.userPercent,
    systemPercent: aggregate.systemPercent,
    idlePercent: aggregate.idlePercent,
    nicePercent: aggregate.nicePercent,
    loadAvg,
    loadPercent: round((loadAvg[0] / cpuCount) * 100),
    perCore,
    temperatureC: options.temperatureC ?? null,
    source: options.source ?? 'os.cpus',
  }
}

/**
 * Create a stateful `os.cpus()` delta sampler. The first call primes a baseline;
 * a call sooner than {@link CPU_DELTA_WINDOW_MS} after the previous one reuses
 * the last result (or waits out the window on the very first call) so a burst
 * of requests cannot produce 0 ms deltas and divide-by-zero percentages.
 *
 * @returns {{ sample: () => Promise<Record<string, unknown>> }}
 */
export function createOsCpuSampler() {
  let previous = os.cpus()
  let previousAt = Date.now()
  let last = null
  return {
    async sample() {
      let current = os.cpus()
      let elapsed = Date.now() - previousAt
      if (elapsed < CPU_DELTA_WINDOW_MS) {
        if (last !== null) return last
        await sleep(CPU_DELTA_WINDOW_MS - elapsed)
        current = os.cpus()
        elapsed = Date.now() - previousAt
      }
      const snapshot = buildCpuSnapshot(previous, current)
      previous = current
      previousAt = Date.now()
      last = snapshot
      return snapshot
    },
  }
}

/**
 * Convert a process-times pair into percentages of the elapsed window.
 * `system` includes `irq` so the four reported percentages add up to ~100.
 *
 * @param {{ user: number, nice: number, system: number, idle: number, irq: number }} delta
 * @returns {{ usagePercent: number, userPercent: number, systemPercent: number,
 *   idlePercent: number, nicePercent: number }}
 */
function percentages(delta) {
  const total = delta.user + delta.nice + delta.system + delta.idle + delta.irq
  if (total <= 0) {
    return {
      usagePercent: 0,
      userPercent: 0,
      systemPercent: 0,
      idlePercent: 100,
      nicePercent: 0,
    }
  }
  const userPercent = (delta.user / total) * 100
  const nicePercent = (delta.nice / total) * 100
  const systemPercent = ((delta.system + delta.irq) / total) * 100
  const idlePercent = (delta.idle / total) * 100
  return {
    usagePercent: round(userPercent + nicePercent + systemPercent),
    userPercent: round(userPercent),
    systemPercent: round(systemPercent),
    idlePercent: round(idlePercent),
    nicePercent: round(nicePercent),
  }
}

/**
 * Difference of two `os.cpus()` time records, clamped at zero (counters are
 * monotonic; clamping only guards a clock/rounding anomaly).
 *
 * @param {{ user?: number, nice?: number, sys?: number, idle?: number, irq?: number }} before
 * @param {{ user?: number, nice?: number, sys?: number, idle?: number, irq?: number }} after
 * @returns {{ user: number, nice: number, system: number, idle: number, irq: number }}
 */
function timesDelta(before, after) {
  return {
    user: Math.max(0, (after.user ?? 0) - (before.user ?? 0)),
    nice: Math.max(0, (after.nice ?? 0) - (before.nice ?? 0)),
    system: Math.max(0, (after.sys ?? 0) - (before.sys ?? 0)),
    idle: Math.max(0, (after.idle ?? 0) - (before.idle ?? 0)),
    irq: Math.max(0, (after.irq ?? 0) - (before.irq ?? 0)),
  }
}

/**
 * Build a basic `host` block from `node:os` alone (model / physical CPU count
 * stay `null`; platform modules fill them in).
 *
 * @returns {Record<string, unknown>} SystemSnapshot.host.
 */
export function basicHostInfo() {
  const cpus = os.cpus()
  return {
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
  }
}

/**
 * Build a memory snapshot from `os.totalmem()`/`os.freemem()` only.
 *
 * @returns {Record<string, unknown>} MemorySnapshot with nulls for details.
 */
export function basicMemorySnapshot() {
  const totalBytes = os.totalmem()
  const freeBytes = os.freemem()
  const usedBytes = Math.max(0, totalBytes - freeBytes)
  return {
    totalBytes,
    usedBytes,
    freeBytes,
    availableBytes: freeBytes,
    usedPercent: totalBytes > 0 ? round((usedBytes / totalBytes) * 100) : 0,
    wiredBytes: null,
    activeBytes: null,
    inactiveBytes: null,
    compressedBytes: null,
    cachedBytes: null,
    swapTotalBytes: null,
    swapUsedBytes: null,
    swapFreeBytes: null,
    pressurePercent: null,
    source: 'os',
  }
}

/**
 * Create the generic collector set. Every method resolves (never rejects) and
 * reports failures through the caller's `errors` array.
 *
 * @param {{ maxProcesses?: number }} [options] collector options.
 * @returns {Record<string, unknown>} generic collector object.
 */
export function createGenericCollectors(options = {}) {
  void options
  const cache = createCache()
  const cpuSampler = createOsCpuSampler()

  return {
    name: 'generic',

    /** @param {Array<Record<string, string>>} errors error sink. */
    async collectHost(errors) {
      void errors
      return basicHostInfo()
    },

    /** @param {Array<Record<string, string>>} errors */
    async collectCpu(errors) {
      void errors
      return cpuSampler.sample()
    },

    /** @param {Array<Record<string, string>>} errors */
    async collectMemory(errors) {
      void errors
      return basicMemorySnapshot()
    },

    /** @param {Array<Record<string, string>>} errors */
    async collectGpu(errors) {
      void errors
      return emptyGpuSnapshot('none')
    },

    /**
     * Process list from `ps` (cached ~1.5s).
     * @param {Array<Record<string, string>>} errors
     */
    async collectProcesses(errors) {
      return fromCache(
        cache,
        'ps',
        1500,
        errors,
        'ps',
        async () => parseProcessList(await execCommand('ps', PS_ARGS, { timeout: 2500 })),
        { rows: [], running: 0, sleeping: 0 },
      )
    },

    /** @param {Array<Record<string, string>>} errors */
    async collectPower(errors) {
      void errors
      return { rows: [], summary: null }
    },

    /** No portable per-process cumulative I/O counters here; rows stay `null`. */
    async collectProcDiskIo(errors) {
      void errors
      return { rows: [] }
    },

    /** @param {Array<Record<string, string>>} errors */
    async collectBattery(errors) {
      void errors
      return unavailableEnergy('none')
    },

    /**
     * Disk rows from `df -k -P` (cached ~5s).
     * @param {Array<Record<string, string>>} errors
     */
    async collectDisks(errors) {
      return fromCache(
        cache,
        'df',
        5000,
        errors,
        'df',
        async () => parseDfOutput(await execCommand('df', ['-k', '-P'], { timeout: 3000 })),
        [],
      )
    },

    /**
     * Login sessions from `who -u` (falls back to plain `who`), cached ~5s.
     * @param {Array<Record<string, string>>} errors
     */
    async collectUsers(errors) {
      return fromCache(
        cache,
        'who',
        5000,
        errors,
        'who',
        async () => {
          let text
          try {
            text = await execCommand('who', ['-u'], { timeout: 2000 })
          } catch {
            // `who -u` is BSD/GNU-compatible, but a minimal coreutils build may
            // only ship plain `who`; the login time is the required part.
            text = await execCommand('who', [], { timeout: 2000 })
          }
          return parseWhoOutput(text)
        },
        [],
      )
    },

    dispose() {
      cache.clear()
    },
  }
}
