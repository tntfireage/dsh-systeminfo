/**
 * macOS collectors — the fully-featured platform implementation.
 *
 * Data sources (all without `sudo`, every command timeout-guarded):
 * - CPU per core / aggregate: `node:os` `os.cpus()` deltas + `os.loadavg()`;
 * - memory: `os.totalmem()` + `vm_stat` + `sysctl -n vm.swapusage` + `memory_pressure -Q`;
 * - GPU: `ioreg -r -d 1 -w 0 -c IOAccelerator` (`PerformanceStatistics`) and the
 *   slow `system_profiler SPDisplaysDataType -json` (cached 60s, stale-while-revalidate);
 * - processes: `ps -A -o ...` (cached ~1.5s, see generic collectors);
 * - per-process power: `top -l 2 -n 40 -o power -stats ...` (cached 5s). `top -l 1`
 *   always reports POWER 0.0 because the power counter needs a sampling window,
 *   so the second sample is the only source of real values;
 * - battery / system power: `pmset -g batt` + `ioreg -rn AppleSmartBattery`
 *   (`PowerTelemetryData` in mW);
 * - disks: `df -k -P`, users: `who` (both from the generic collectors).
 */

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { basicHostInfo, basicMemorySnapshot, createGenericCollectors } from './generic.js'
import {
  createCache,
  errorMessage,
  execCommand,
  fromCache,
  isTimeoutError,
  parseHumanBytes,
  parseKeyValueObject,
  round,
} from '../util.js'

/** Cache windows, tuned to how volatile each source is. */
const CACHE_TTL = {
  mountTable: 5000,
  sysctl: 60_000,
  vmstat: 1000,
  swapon: 1000,
  pressure: 5000,
  ioregGpu: 2000,
  topPower: 5000,
  battery: 2000,
  procDiskIo: 2000,
}

/** `top` column sets: the thread column is a bonus and has a fallback. */
const TOP_STATS_BASE = 'pid,command,power,cpu,mem,user'
const TOP_STATS_WITH_THREADS = `${TOP_STATS_BASE},th`
/**
 * Cleared only when this `top` build *definitively* rejects the `th` stat (a
 * non-timeout failure). A timeout must never disable the richer layout: the next
 * attempt tries it again.
 */
let topThreadsSupported = true
/** How long a failed `top` sample is remembered before a cold request retries. */
const TOP_POWER_RETRY_BACKOFF_MS = 2000
/** How long a background `top` failure keeps being reported in `errors[]`. */
const TOP_POWER_FAILURE_REPORT_MS = 60_000
/** Empty power sample returned while `top` is unavailable. */
const EMPTY_TOP_POWER = Object.freeze({ rows: [], summary: null })
/** Empty disk I/O sample returned while `top` is unavailable. */
const EMPTY_TOP_DISK_IO = Object.freeze({ rows: [] })

/**
 * The combined `system_profiler` probe (hardware overview + displays) is the
 * slowest source on the box: it can exceed 3s on a cold machine under load, so it
 * gets a long timeout, a 60s success cache, a 10s failure cache, and is always
 * fetched in the background — it may never block a snapshot.
 */
const SLOW_PROBE_TIMEOUT_MS = 15_000
const SLOW_PROBE_SUCCESS_TTL_MS = 60_000
const SLOW_PROBE_FAILURE_TTL_MS = 10_000

/** Filesystem types that are kernel/VM pseudo filesystems, never real disks. */
const PSEUDO_FILESYSTEMS = new Set(['devfs', 'autofs', 'map', 'fdesc', 'none', 'nullfs'])

/**
 * APFS helper volumes that back the boot volume; `df` reports each of them as a
 * separate row with the same container size, which reads as a disk alarm in the
 * dashboard. They are dropped; `/` and `/System/Volumes/Data` are kept.
 */
const SYSTEM_HELPER_MOUNTS = new Set([
  '/System/Volumes/VM',
  '/System/Volumes/Preboot',
  '/System/Volumes/Update',
  '/System/Volumes/xarts',
  '/System/Volumes/iSCPreboot',
  '/System/Volumes/Hardware',
  '/System/Volumes/Data/home',
])

/** Timeouts: short commands fail fast; the two slow macOS probes get longer. */
const TIMEOUT = {
  sysctl: 2000,
  memory: 2000,
  gpu: 3000,
  // Documented exception to the contract's 1.5–3s rule: two-sample `top` runs
  // 2.1–4.45s on this box (measured over 13 runs), so 3s killed real samples and
  // 8s leaves room for load spikes without hanging a request (it is cached and
  // background/primed, never on the steady-state request path).
  topPower: 8000,
  battery: 2000,
  procDiskIo: 3000,
  compile: 2000,
}

/**
 * Create the macOS collector set. Methods resolve (never reject) and push
 * failures into the caller's `errors` array as `{ source, message }`.
 *
 * @param {{ maxProcesses?: number }} [options] collector options.
 * @returns {Record<string, unknown>} macOS collector object.
 */
export function createMacosCollectors(options = {}) {
  const generic = createGenericCollectors(options)
  const cache = createCache()
  /**
   * Persistent `top` failure state for THIS collector instance (not the first
   * caller's `errors[]` closure): a background refresh failure must still surface
   * in `errors[]` on later snapshots, and a cold request must not block on a
   * freshly failing source every time.
   */
  const topPowerState = { lastFailure: null, nextAttemptAt: 0 }

  /**
   * One `top` attempt: prefer the #TH layout, fall back to the base columns only
   * on a definitive (non-timeout) rejection of the richer layout.
   *
   * @returns {Promise<{ rows: Array<Record<string, unknown>>, summary: Record<string, number> | null }>}
   */
  async function loadTopPowerOnce() {
    if (topThreadsSupported) {
      try {
        return parseTopPower(await runTop(TOP_STATS_WITH_THREADS), true)
      } catch (error) {
        // A timeout is transient: keep the #TH layout for the next attempt.
        if (isTimeoutError(error)) throw error
        // Definitive failure (this `top` build does not know the `th` stat):
        // remember it, then fall back to the base column set in this same call.
        topThreadsSupported = false
      }
    }
    return parseTopPower(await runTop(TOP_STATS_BASE), false)
  }

  /**
   * Load one power sample, retrying once immediately on a timeout and recording a
   * persistent failure (plus a short cold-retry backoff) when it ultimately fails.
   *
   * @returns {Promise<{ rows: Array<Record<string, unknown>>, summary: Record<string, number> | null }>}
   */
  async function loadTopPowerSample() {
    let lastError = null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const sample = await loadTopPowerOnce()
        topPowerState.lastFailure = null
        topPowerState.nextAttemptAt = 0
        return sample
      } catch (error) {
        lastError = error
        // Only a timeout is worth an immediate retry; a definitive rejection is
        // already handled inside loadTopPowerOnce (base-layout fallback).
        if (!isTimeoutError(error)) break
      }
    }
    topPowerState.lastFailure = {
      message: errorMessage(lastError),
      at: Date.now(),
    }
    topPowerState.nextAttemptAt = Date.now() + TOP_POWER_RETRY_BACKOFF_MS
    throw lastError
  }

  return {
    name: 'macos',

    /**
     * Host identity: `node:os`, `hw.model` / `hw.physicalcpu` from sysctl, and the
     * friendly machine name from the shared slow `system_profiler` hardware probe.
     * `host.model` is the friendly name when known (e.g. `MacBook Pro`);
     * `host.modelIdentifier` always carries the hardware identifier (`Mac17,9`).
     *
     * @param {Array<Record<string, string>>} errors error sink.
     */
    async collectHost(errors) {
      const [text, slow] = await Promise.all([
        fromCache(
          cache,
          'sysctl-hw',
          CACHE_TTL.sysctl,
          errors,
          'sysctl hw',
          async () => execCommand('sysctl', ['-n', 'hw.model', 'hw.physicalcpu'], { timeout: TIMEOUT.sysctl }),
          '',
        ),
        readSlowProbes(cache, errors),
      ])
      const lines = text
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '')
      const host = basicHostInfo()
      host.modelIdentifier = lines[0] ?? null
      host.model = slow.hardware?.name ?? host.modelIdentifier
      const physical = Number(lines[1])
      host.physicalCpuCount = Number.isInteger(physical) && physical > 0 ? physical : null
      return host
    },

    /**
     * Per-core and aggregate CPU from `os.cpus()` deltas.
     * @param {Array<Record<string, string>>} errors
     */
    async collectCpu(errors) {
      const snapshot = await generic.collectCpu(errors)
      return { ...snapshot, temperatureC: null, source: 'os.cpus' }
    },

    /**
     * Memory from `os.totalmem()`, `vm_stat`, `vm.swapusage` and the system-wide
     * memory-pressure percentage.
     * @param {Array<Record<string, string>>} errors
     */
    async collectMemory(errors) {
      const [vmstat, swapusage, pressure] = await Promise.all([
        fromCache(
          cache,
          'vmstat',
          CACHE_TTL.vmstat,
          errors,
          'vm_stat',
          async () => execCommand('vm_stat', [], { timeout: TIMEOUT.memory }),
          '',
        ),
        fromCache(
          cache,
          'swapusage',
          CACHE_TTL.swapon,
          errors,
          'sysctl vm.swapusage',
          async () => execCommand('sysctl', ['-n', 'vm.swapusage'], { timeout: TIMEOUT.memory }),
          '',
        ),
        fromCache(
          cache,
          'pressure',
          CACHE_TTL.pressure,
          errors,
          'memory_pressure',
          async () => execCommand('memory_pressure', ['-Q'], { timeout: TIMEOUT.memory }),
          '',
        ),
      ])
      return buildMacMemory(vmstat, swapusage, pressure)
    },

    /**
     * GPU devices / utilization from ioreg plus display descriptions and GPU
     * names from the shared slow `system_profiler` probe. The slow probe is
     * stale-while-revalidate: a cached success is served for 60s, a cached
     * failure is retried after 10s, and a cold first use only triggers the probe
     * in the background — it never blocks this call (displays stay empty until
     * the probe lands, then appear on the next request).
     *
     * @param {Array<Record<string, string>>} errors
     */
    async collectGpu(errors) {
      const [ioreg, slow] = await Promise.all([
        fromCache(
          cache,
          'ioreg-gpu',
          CACHE_TTL.ioregGpu,
          errors,
          'ioreg IOAccelerator',
          async () =>
            execCommand('ioreg', ['-r', '-d', '1', '-w', '0', '-c', 'IOAccelerator'], { timeout: TIMEOUT.gpu }),
          '',
        ),
        readSlowProbes(cache, errors),
      ])
      return buildMacGpu(ioreg, slow)
    },

    /** @param {Array<Record<string, string>>} errors */
    collectProcesses(errors) {
      return generic.collectProcesses(errors)
    },

    /**
     * Per-process cumulative disk I/O (bytes read / written) from `top`'s
     * `DISK READ` / `DISK WRITTEN` columns (`-o pid` keeps the listing in pid
     * order and is a plain one-sample command). Like POWER, these counters need
     * a sampling window, so `top -l 1` may report zero for every process; the
     * values are still the cumulative per-process counters requested by the
     * dashboard. Cached briefly; a failure yields an empty sample and is
     * reported in `errors[]`.
     *
     * @param {Array<Record<string, string>>} errors
     */
    async collectProcDiskIo(errors) {
      try {
        return await cache.get('proc-disk-io', CACHE_TTL.procDiskIo, loadProcDiskIo)
      } catch (error) {
        errors.push({ source: 'proc_pid_rusage (DISK I/O counters)', message: errorMessage(error) })
        return EMPTY_TOP_DISK_IO
      }
    },

    /**
     * Per-process POWER (and thread count) from `top` — two samples, because
     * `top -l 1` always reports POWER 0.0 (the counter needs a sampling window).
     * Cached 5s with stale-while-revalidate so an API request is never held for
     * the 2–4.5s the command takes.
     *
     * The `th` (#TH) column also yields per-process thread counts, merged by pid
     * without a second command. A timeout keeps that layout for the next attempt;
     * only a definitive (non-timeout) rejection falls back to the base columns.
     * A failed sample is never cached as a success: the last failure is kept in a
     * persistent sink so later snapshots still report it in `errors[]`.
     *
     * @param {Array<Record<string, string>>} errors
     */
    async collectPower(errors) {
      const source = 'top -o power'
      const cached = cache.peek('top-power')

      if (cached === undefined) {
        const failure = topPowerState.lastFailure
        if (failure !== null && Date.now() < topPowerState.nextAttemptAt) {
          // Back off briefly instead of blocking every request on a failing probe.
          errors.push({ source, message: failure.message })
          return EMPTY_TOP_POWER
        }
        try {
          const sample = await cache.get('top-power', CACHE_TTL.topPower, loadTopPowerSample)
          topPowerState.lastFailure = null
          topPowerState.nextAttemptAt = 0
          return sample
        } catch (error) {
          errors.push({ source, message: errorMessage(error) })
          return EMPTY_TOP_POWER
        }
      }

      try {
        const value = await cache.getStale('top-power', CACHE_TTL.topPower, loadTopPowerSample)
        const failure = topPowerState.lastFailure
        if (failure !== null && Date.now() - failure.at <= TOP_POWER_FAILURE_REPORT_MS) {
          errors.push({ source, message: failure.message })
        }
        return value ?? EMPTY_TOP_POWER
      } catch (error) {
        // The in-flight cold load another caller started rejected; report it.
        errors.push({ source, message: errorMessage(error) })
        return EMPTY_TOP_POWER
      }
    },

    /**
     * Battery state (`pmset -g batt`) and system/battery watts
     * (`ioreg -rn AppleSmartBattery` `PowerTelemetryData`, values in mW).
     * @param {Array<Record<string, string>>} errors
     */
    async collectBattery(errors) {
      const [pmset, ioreg] = await Promise.all([
        fromCache(
          cache,
          'pmset-batt',
          CACHE_TTL.battery,
          errors,
          'pmset -g batt',
          async () => execCommand('pmset', ['-g', 'batt'], { timeout: TIMEOUT.battery }),
          '',
        ),
        fromCache(
          cache,
          'smart-battery',
          CACHE_TTL.battery,
          errors,
          'ioreg AppleSmartBattery',
          async () => execCommand('ioreg', ['-rn', 'AppleSmartBattery'], { timeout: TIMEOUT.battery }),
          '',
        ),
      ])
      return buildMacBattery(pmset, ioreg)
    },

    /**
     * Disk rows from `df -k -P`, enriched with the filesystem TYPE from `mount`
     * and filtered down to real volumes: pseudo filesystems (devfs/autofs/map)
     * and the APFS system helper volumes (`/System/Volumes/VM`, `Preboot`, …)
     * are dropped, `/`, `/System/Volumes/Data` and every `/Volumes/*` mount stay.
     *
     * @param {Array<Record<string, string>>} errors
     */
    async collectDisks(errors) {
      const [rows, mountText] = await Promise.all([
        generic.collectDisks(errors),
        fromCache(
          cache,
          'mount-table',
          CACHE_TTL.mountTable,
          errors,
          'mount',
          async () => execCommand('mount', [], { timeout: 2000 }),
          '',
        ),
      ])
      return refineMacDisks(rows, mountText)
    },

    /** @param {Array<Record<string, string>>} errors */
    collectUsers(errors) {
      return generic.collectUsers(errors)
    },

    dispose() {
      generic.dispose()
      cache.clear()
    },
  }
}

/**
 * Build a memory snapshot from `vm_stat`, `vm.swapusage` and `memory_pressure`
 * output. Sizes use the page size printed by `vm_stat` itself (16384 bytes on
 * this hardware) rather than a hard-coded constant.
 *
 * @param {string} vmstatText `vm_stat` stdout.
 * @param {string} swapText `sysctl -n vm.swapusage` stdout.
 * @param {string} pressureText `memory_pressure -Q` stdout.
 * @returns {Record<string, unknown>} MemorySnapshot.
 */
function buildMacMemory(vmstatText, swapText, pressureText) {
  const totalBytes = os.totalmem()
  const { pageSize, pages } = parseVmStat(vmstatText)
  const swap = parseSwapUsage(swapText)
  if (Object.keys(pages).length === 0) {
    const fallback = basicMemorySnapshot()
    return {
      ...fallback,
      swapTotalBytes: swap.total,
      swapUsedBytes: swap.used,
      swapFreeBytes: swap.free,
      source: 'os.totalmem',
    }
  }
  const bytesOf = (key) => (pages[key] ?? 0) * pageSize
  const freeBytes = bytesOf('pages_free')
  const inactiveBytes = bytesOf('pages_inactive')
  const speculativeBytes = bytesOf('pages_speculative')
  const purgeableBytes = bytesOf('pages_purgeable')
  const availableBytes = Math.min(totalBytes, freeBytes + inactiveBytes + speculativeBytes + purgeableBytes)
  const usedBytes = Math.max(0, totalBytes - availableBytes)
  const pressureMatch = /System-wide memory free percentage:\s*(\d+)%/.exec(pressureText)
  const pressurePercent = pressureMatch === null ? null : round(100 - Number(pressureMatch[1]))

  return {
    totalBytes,
    usedBytes,
    freeBytes,
    availableBytes,
    usedPercent: totalBytes > 0 ? round((usedBytes / totalBytes) * 100) : 0,
    wiredBytes: bytesOf('pages_wired_down'),
    activeBytes: bytesOf('pages_active'),
    inactiveBytes,
    compressedBytes: bytesOf('pages_occupied_by_compressor'),
    cachedBytes: bytesOf('file_backed_pages'),
    swapTotalBytes: swap.total,
    swapUsedBytes: swap.used,
    swapFreeBytes: swap.free,
    pressurePercent,
    source: 'os.totalmem+vm_stat',
  }
}

/**
 * Parse `vm_stat`: the page size from its header plus every `Pages ...` counter
 * (both the plain and the quoted variants), keyed with spaces normalized to `_`.
 *
 * @param {string} text `vm_stat` stdout.
 * @returns {{ pageSize: number, pages: Record<string, number> }}
 */
function parseVmStat(text) {
  const pageSizeMatch = /page size of (\d+) bytes/.exec(text)
  const pageSize = pageSizeMatch === null ? 16384 : Number(pageSizeMatch[1])
  /** @type {Record<string, number>} */
  const pages = {}
  for (const line of text.split('\n')) {
    const match = /^"?([^":]+?)"?:\s+(\d+)\.?\s*$/.exec(line)
    if (match === null) continue
    const key = match[1]
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '_')
    pages[key] = Number(match[2])
  }
  return { pageSize, pages }
}

/**
 * Parse `sysctl -n vm.swapusage` (`total = 6144.00M used = ... free = ...`).
 *
 * @param {string} text sysctl stdout.
 * @returns {{ total: number | null, used: number | null, free: number | null }}
 */
function parseSwapUsage(text) {
  const result = { total: null, used: null, free: null }
  const pattern = /\b(total|used|free)\s*=\s*([\d.]+)\s*([KMG]?)/g
  let match
  while ((match = pattern.exec(text)) !== null) {
    const exponent = { '': 0, K: 1, M: 2, G: 3 }[match[3]] ?? 0
    result[match[1]] = Math.round(Number(match[2]) * 1024 ** exponent)
  }
  return result
}

/**
 * Build the GPU snapshot from an ioreg accelerator listing plus the shared slow
 * `system_profiler` probe (GPU names / core counts / attached displays).
 *
 * @param {string} ioregText ioreg stdout.
 * @param {{ devices: Array<Record<string, unknown>>, displays: Array<Record<string, unknown>>,
 *   hardware: Record<string, string> | null } | null} slow slow-probe bundle.
 * @returns {Record<string, unknown>} GpuSnapshot.
 */
function buildMacGpu(ioregText, slow) {
  const profiler = slow ?? { devices: [], displays: [], hardware: null }
  const devices = []
  for (const node of parseAcceleratorNodes(ioregText)) {
    const stats = node.stats
    devices.push({
      name: node.model ?? profiler.devices[0]?.name ?? node.className ?? 'GPU',
      coreCount: node.coreCount ?? profiler.devices[0]?.coreCount ?? null,
      utilizationPercent: numeric(stats['Device Utilization %']),
      rendererUtilizationPercent: numeric(stats['Renderer Utilization %']),
      tilerUtilizationPercent: numeric(stats['Tiler Utilization %']),
      memoryUsedBytes: numeric(stats['In use system memory'] ?? stats['In use system memory (driver)']),
      memoryAllocatedBytes: numeric(stats['Alloc system memory']),
      memoryTotalBytes: null,
      temperatureC: null,
      source: 'ioreg',
    })
  }
  if (devices.length === 0) {
    for (const device of profiler.devices) {
      devices.push({
        name: device.name ?? 'GPU',
        coreCount: device.coreCount ?? null,
        utilizationPercent: null,
        rendererUtilizationPercent: null,
        tilerUtilizationPercent: null,
        memoryUsedBytes: null,
        memoryAllocatedBytes: null,
        memoryTotalBytes: null,
        temperatureC: null,
        source: 'system_profiler',
      })
    }
  }
  const utilizations = devices.map((device) => device.utilizationPercent).filter((value) => value !== null)
  return {
    available: devices.length > 0,
    utilizationPercent: utilizations.length > 0 ? Math.max(...utilizations) : null,
    devices,
    displays: profiler.displays,
  }
}

/**
 * Parse the top-level `+-o` accelerator nodes of an ioreg listing and, for each
 * node that carries `PerformanceStatistics`, its name / core count / stats.
 *
 * @param {string} text ioreg stdout.
 * @returns {Array<{ className: string | null, model: string | null,
 *   coreCount: number | null, stats: Record<string, string | number> }>}
 */
function parseAcceleratorNodes(text) {
  const nodes = []
  let current = null
  for (const line of text.split('\n')) {
    if (/^\+-o\s/.test(line)) {
      current = []
      nodes.push(current)
    }
    if (current !== null) current.push(line)
  }
  const accelerators = []
  for (const lines of nodes) {
    const body = lines.join('\n')
    const statsMatch = /"PerformanceStatistics"\s*=\s*\{([^}]*)\}/.exec(body)
    if (statsMatch === null) continue
    const nameMatch = /^\+-o\s+(\S+)\s+<class\s+([^,>]+)/.exec(body)
    const modelMatch = /"model"\s*=\s*"([^"]+)"/.exec(body)
    const coreMatch = /"gpu-core-count"\s*=\s*(\d+)/.exec(body)
    accelerators.push({
      className: nameMatch?.[2] ?? null,
      model: modelMatch?.[1] ?? null,
      coreCount: coreMatch === null ? null : Number(coreMatch[1]),
      stats: parseKeyValueObject(statsMatch[1]),
    })
  }
  return accelerators
}

/** Cap on one `system_profiler` JSON output (displays + hardware overview). */
const SLOW_PROBE_MAX_BUFFER = 8 * 1024 * 1024

/**
 * Fetch and parse the combined slow `system_profiler` probe
 * (`SPHardwareDataType SPDisplaysDataType -json`): the friendly machine name and
 * the attached displays. Never throws — a failure is a cached `{ failed: true }`
 * result with its message, so the caller can retry after a short TTL.
 *
 * @returns {Promise<{ failed: boolean, message?: string,
 *   devices: Array<{ name: string | null, coreCount: number | null }>,
 *   displays: Array<{ name: string, resolution: string | null, refreshHz: number | null }>,
 *   hardware: { name: string | null, identifier: string | null } | null }>}
 */
async function loadSlowProbes() {
  let text
  try {
    text = await execCommand('system_profiler', ['SPHardwareDataType', 'SPDisplaysDataType', '-json'], {
      timeout: SLOW_PROBE_TIMEOUT_MS,
      maxBuffer: SLOW_PROBE_MAX_BUFFER,
    })
  } catch (error) {
    return { failed: true, message: errorMessage(error), devices: [], displays: [], hardware: null }
  }
  let json
  try {
    json = JSON.parse(text)
  } catch {
    return { failed: true, message: 'system_profiler returned malformed JSON', devices: [], displays: [], hardware: null }
  }
  const displays = parseSpDisplays(json)
  return { failed: false, ...displays, hardware: parseSpHardware(json) }
}

/**
 * Read the shared slow probe without ever blocking on a cold fetch:
 * - cached success (fresh or stale) is returned immediately;
 * - a cached failure is returned immediately and retried after a 10s TTL;
 * - with no cached value at all the fetch starts in the background and empty
 *   data is returned, so the first snapshot is fast and the next one has it.
 *
 * @param {ReturnType<typeof createCache>} cache cache instance.
 * @param {Array<{ source: string, message: string }>} errors error sink.
 * @returns {Promise<{ devices: Array<Record<string, unknown>>,
 *   displays: Array<Record<string, unknown>>, hardware: Record<string, string> | null }>}
 */
async function readSlowProbes(cache, errors) {
  const key = 'slow-probes'
  const cached = cache.peek(key)
  if (cached === undefined) {
    cache.refresh(key, loadSlowProbes)
    return { devices: [], displays: [], hardware: null }
  }
  const ttl =
    cached.value !== null && typeof cached.value === 'object' && cached.value.failed === true
      ? SLOW_PROBE_FAILURE_TTL_MS
      : SLOW_PROBE_SUCCESS_TTL_MS
  const result = await cache.getStale(key, ttl, loadSlowProbes)
  if (result === undefined || result === null) return { devices: [], displays: [], hardware: null }
  if (result.failed === true) {
    errors.push({
      source: 'system_profiler (hardware/displays)',
      message: typeof result.message === 'string' ? result.message : 'probe failed',
    })
    return { devices: [], displays: [], hardware: null }
  }
  return result
}

/**
 * Parse the hardware overview entry of the combined system_profiler JSON.
 *
 * @param {Record<string, unknown>} json parsed system_profiler JSON.
 * @returns {{ name: string | null, identifier: string | null } | null}
 */
function parseSpHardware(json) {
  const entry = Array.isArray(json?.SPHardwareDataType) ? json.SPHardwareDataType[0] : null
  if (entry === null || typeof entry !== 'object') return null
  const name = typeof entry.machine_name === 'string' ? entry.machine_name : typeof entry.chip_type === 'string' ? entry.chip_type : null
  const identifier = typeof entry.machine_model === 'string' ? entry.machine_model : null
  return { name, identifier }
}

/**
 * Extract GPU-level entries and attached displays from the combined
 * `system_profiler` JSON. Malformed/empty data yields empty lists rather than an
 * error (the probe is decoration around the ioreg GPU data).
 *
 * @param {Record<string, unknown>} json parsed system_profiler JSON.
 * @returns {{ devices: Array<{ name: string | null, coreCount: number | null }>,
 *   displays: Array<{ name: string, resolution: string | null, refreshHz: number | null }> }}
 */
function parseSpDisplays(json) {
  const result = { devices: [], displays: [] }
  const entries = Array.isArray(json?.SPDisplaysDataType) ? json.SPDisplaysDataType : []
  for (const entry of entries) {
    if (entry === null || typeof entry !== 'object') continue
    const name =
      typeof entry._name === 'string' ? entry._name : typeof entry.sppci_model === 'string' ? entry.sppci_model : null
    result.devices.push({ name, coreCount: numeric(entry.sppci_cores) })
    const displays = Array.isArray(entry.spdisplays_ndrvs) ? entry.spdisplays_ndrvs : []
    for (const display of displays) {
      if (display === null || typeof display !== 'object') continue
      const resolution = parseDisplayResolution(display)
      result.displays.push({
        name: typeof display._name === 'string' ? display._name : 'Display',
        resolution: resolution.resolution,
        refreshHz: resolution.refreshHz,
      })
    }
  }
  return result
}

/**
 * Parse a display's resolution / refresh from `_spdisplays_resolution`
 * (`1512 x 982 @ 120.00Hz`) or fall back to `_spdisplays_pixels`.
 *
 * @param {Record<string, unknown>} display one `spdisplays_ndrvs` entry.
 * @returns {{ resolution: string | null, refreshHz: number | null }}
 */
function parseDisplayResolution(display) {
  const raw = typeof display._spdisplays_resolution === 'string' ? display._spdisplays_resolution : null
  const pixels = typeof display._spdisplays_pixels === 'string' ? display._spdisplays_pixels : null
  if (raw !== null) {
    const hertzMatch = /@\s*([\d.]+)\s*Hz/.exec(raw)
    const resolution = raw.split('@')[0].trim()
    return {
      resolution: resolution === '' ? pixels : resolution,
      refreshHz: hertzMatch === null ? null : round(Number(hertzMatch[1]), 2),
    }
  }
  return { resolution: pixels, refreshHz: null }
}

/**
 * Run the two-sample `top` power probe with the requested `-stats` columns.
 *
 * @param {string} stats comma-separated `top` stat names.
 * @returns {Promise<string>} `top` stdout.
 */
function runTop(stats) {
  return execCommand('top', ['-l', '2', '-n', '40', '-o', 'power', '-stats', stats], {
    timeout: TIMEOUT.topPower,
    maxBuffer: 4 * 1024 * 1024,
    outputCap: 512 * 1024,
  })
}

/**
 * Per-process cumulative disk I/O counters from `proc_pid_rusage(RUSAGE_INFO_V4)`:
 * `ri_diskio_bytesread` / `ri_diskio_byteswritten` are accounted by the kernel
 * per process, so this is exactly "bytes the process read/wrote" and follows the
 * process across its lifetime. (macOS `top` has no per-process disk columns, and
 * `iotop` needs dtrace privileges; the libproc call works without sudo.)
 *
 * The dd binary is compiled once per process into a private temp directory and
 * executed with `execCommand` (same timeout/output guards as every other probe).
 *
 * @type {{ dir: string, bin: string } | null}
 */
let procDiskIoBinary = null

/**
 * Compile the `proc_pid_rusage` probe, reusing the binary across samples.
 *
 * @returns {Promise<string>} absolute path of the probe executable.
 */
async function ensureProcDiskIoBinary() {
  if (procDiskIoBinary !== null) return procDiskIoBinary.bin
  const dir = await mkdtemp(path.join(os.tmpdir(), 'dsh-systeminfo-'))
  const source = path.join(dir, 'proc_disk_io.c')
  const bin = path.join(dir, 'proc_disk_io')
  await writeFile(source, PROC_DISK_IO_SOURCE, 'utf8')
  await execCommand('clang', ['-O2', '-o', bin, source], {
    timeout: TIMEOUT.compile,
    maxBuffer: 1024 * 1024,
    outputCap: 16 * 1024,
  })
  procDiskIoBinary = { dir, bin }
  return bin
}

/**
 * Run the probe and parse its stdout.
 *
 * @returns {Promise<{ rows: Array<Record<string, unknown>> }>}
 */
async function loadProcDiskIo() {
  const bin = await ensureProcDiskIoBinary()
  const text = await execCommand(bin, [], {
    timeout: TIMEOUT.procDiskIo,
    maxBuffer: 4 * 1024 * 1024,
    outputCap: 512 * 1024,
  })
  return { rows: parseProcDiskIo(text) }
}

/**
 * Parse `<pid> <readBytes> <writeBytes>` lines printed by the probe.
 *
 * @param {string} text probe stdout.
 * @returns {Array<{ pid: number, diskReadBytes: number, diskWriteBytes: number }>}
 */
function parseProcDiskIo(text) {
  const rows = []
  for (const line of text.split('\n')) {
    const tokens = line.trim().split(/\s+/)
    if (tokens.length !== 3) continue
    const pid = Number(tokens[0])
    const diskReadBytes = Number(tokens[1])
    const diskWriteBytes = Number(tokens[2])
    if (!Number.isInteger(pid) || pid < 0) continue
    if (!Number.isFinite(diskReadBytes) || diskReadBytes < 0) continue
    if (!Number.isFinite(diskWriteBytes) || diskWriteBytes < 0) continue
    rows.push({ pid, diskReadBytes, diskWriteBytes })
  }
  return rows
}

/** C source of the per-process disk I/O probe (`proc_pid_rusage`, no sudo). */
const PROC_DISK_IO_SOURCE = `#include <libproc.h>
#include <sys/resource.h>
#include <stdio.h>

int main(void) {
  int pids[8192];
  int n = proc_listallpids(pids, (int)sizeof(pids));
  if (n <= 0) return 1;
  for (int i = 0; i < n; i++) {
    struct rusage_info_v4 ri;
    if (proc_pid_rusage(pids[i], RUSAGE_INFO_V4, (rusage_info_t *)&ri) != 0) continue;
    printf("%d %llu %llu\\n", pids[i],
           (unsigned long long)ri.ri_diskio_bytesread,
           (unsigned long long)ri.ri_diskio_byteswritten);
  }
  return 0;
}
`

/**
 * `top`'s per-sample process summary line. The `N stuck` segment is only printed
 * when at least one process is stuck, so it must be optional — a required
 * "stuck" clause made the summary (and `processSummary.threads`) null/0 on a
 * healthy box with no stuck processes.
 */
const PROCESSES_SUMMARY_LINE =
  /^Processes:\s+(\d+) total,\s+(\d+) running,\s+(?:\d+ stuck,\s+)?(\d+) sleeping,\s+(\d+) threads/

/**
 * Parse the last process table of `top -l 2 -o power -stats ...`. `top` prints a
 * header per sample; the first sample's POWER column is always zero, so the last
 * table is the real one. Columns are matched from the right (`power cpu mem
 * user [#TH]` are the last columns) because the COMMAND column may contain
 * spaces.
 *
 * `#TH` prints either `N` or `total/running` (for example `29/3`); the total
 * thread count is the number before the slash.
 *
 * @param {string} text `top` stdout.
 * @param {boolean} [hasThreadColumn] whether the `th` stat was requested.
 * @returns {{ rows: Array<Record<string, unknown>>, summary: Record<string, number> | null }}
 */
function parseTopPower(text, hasThreadColumn = false) {
  const lines = text.split('\n')
  let headerIndex = -1
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (/^PID\s+/.test(lines[index]) && /POWER/.test(lines[index])) {
      headerIndex = index
      break
    }
  }
  if (headerIndex === -1) return { rows: [], summary: null }

  // The `Processes:` summary line sits above the process table of its sample; use
  // the LAST one in the whole output (not a backwards scan from the header, which
  // missed it when the header/table order was unusual or output was capped).
  let summary = null
  for (const line of lines) {
    const match = PROCESSES_SUMMARY_LINE.exec(line)
    if (match !== null) {
      summary = {
        total: Number(match[1]),
        running: Number(match[2]),
        sleeping: Number(match[3]),
        threads: Number(match[4]),
      }
    }
  }

  // Trailing columns after COMMAND, in `-stats` order:
  //   base:          power, cpu, mem, user          → POWER is token[len - 4]
  //   with threads:  power, cpu, mem, user, #TH     → POWER is token[len - 5]
  // Columns are read from the right because COMMAND may contain spaces; the
  // offset depends on the layout (a hard-coded #TH offset made the base layout
  // report POWER as cpuPercent and MEM as user).
  const trailingCount = hasThreadColumn ? 5 : 4
  const rows = []
  for (let index = headerIndex + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '') break
    const tokens = line.trim().split(/\s+/)
    if (tokens.length < trailingCount + 1) continue
    const pid = Number(tokens[0])
    if (!Number.isInteger(pid) || pid < 0) continue
    const powerIndex = tokens.length - trailingCount
    const powerImpact = numeric(tokens[powerIndex])
    const cpuPercent = numeric(tokens[powerIndex + 1])
    const memoryBytes = parseHumanBytes(tokens[powerIndex + 2])
    const user = tokens[powerIndex + 3]
    const threadsToken = hasThreadColumn ? tokens[powerIndex + 4] : null
    rows.push({
      pid,
      user,
      command: tokens.slice(1, powerIndex).join(' '),
      powerImpact: round(powerImpact),
      cpuPercent: round(cpuPercent),
      memoryBytes,
      threads: threadsToken === null ? null : parseThreadCount(threadsToken),
    })
  }
  return { rows, summary }
}

/**
 * Parse a `top` `#TH` cell: `N` or `total/running`.
 *
 * @param {string} token the `#TH` column text.
 * @returns {number | null} total thread count, or null when unparseable.
 */
function parseThreadCount(token) {
  const value = Number.parseInt(String(token).split('/')[0], 10)
  return Number.isInteger(value) && value >= 0 ? value : null
}

/**
 * Enrich `df` rows with the filesystem TYPE from `mount` output and drop the
 * rows that are not real volumes.
 *
 * `mount` prints `<device> on <mount> (<type>, <flags>…)`, so the type is joined
 * by the mount point. When the mount table is unavailable the device string is
 * kept as `filesystem` (the contract requires a string) and only the heuristic
 * pseudo-filesystem names are filtered.
 *
 * @param {Array<Record<string, unknown>>} rows rows from `df -k -P`.
 * @param {string} mountText `mount` stdout.
 * @returns {Array<Record<string, unknown>>} filtered rows with `filesystem` = fs type.
 */
function refineMacDisks(rows, mountText) {
  const types = parseMountTable(mountText)
  const refined = []
  for (const row of rows) {
    const mount = String(row.mount)
    // Drop APFS helper volumes and pseudo filesystems before touching df output.
    if (SYSTEM_HELPER_MOUNTS.has(mount)) continue
    const filesystem = types.get(mount) ?? String(row.device)
    if (isPseudoFilesystem(filesystem, row)) continue
    refined.push({ ...row, filesystem })
  }
  return refined
}

/**
 * Parse `mount` output into a mount-point → filesystem-type map.
 *
 * @param {string} text `mount` stdout.
 * @returns {Map<string, string>} mount point → lower-case filesystem type.
 */
function parseMountTable(text) {
  const types = new Map()
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (line === '') continue
    const match = /^(.+?)\s+on\s+(.+?)\s+\(([^)]*)\)\s*$/.exec(line)
    if (match === null) continue
    const type = match[3].split(',')[0].trim().toLowerCase()
    if (type !== '') types.set(match[2].trim(), type)
  }
  return types
}

/**
 * Whether a `df` row is a pseudo/virtual filesystem rather than a real volume.
 *
 * @param {string} filesystem filesystem type (or device fallback).
 * @param {Record<string, unknown>} row the df row.
 * @returns {boolean}
 */
function isPseudoFilesystem(filesystem, row) {
  const type = filesystem.toLowerCase()
  if (PSEUDO_FILESYSTEMS.has(type)) return true
  const device = String(row.device)
  if (device === 'devfs' || /^map\b/.test(device)) return true
  // `map auto_home` style automount stubs report zero blocks.
  if (Number(row.totalBytes) === 0 && (type === 'autofs' || type === 'map')) return true
  return false
}

/**
 * Build the energy snapshot from `pmset -g batt` and `ioreg -rn AppleSmartBattery`.
 * `PowerTelemetryData` values are milliwatts; the contract wants watts.
 * Battery power is reported as a magnitude (the contract wants the discharge
 * direction positive).
 *
 * @param {string} pmsetText `pmset -g batt` stdout.
 * @param {string} ioregText `ioreg -rn AppleSmartBattery` stdout.
 * @returns {Record<string, unknown>} EnergySnapshot without `processes`.
 */
function buildMacBattery(pmsetText, ioregText) {
  const pmset = parsePmsetBattery(pmsetText)
  const battery = parseIoregBattery(ioregText)
  const telemetry = battery.telemetry
  const batteryPercent = pmset.batteryPercent ?? battery.percent
  const charging = pmset.charging ?? battery.charging
  const batteryWatts = milliwattsToWatts(telemetry.BatteryPower, 2)
  const systemPowerWatts = milliwattsToWatts(telemetry.SystemPowerIn, 1)
  const systemLoadWatts = milliwattsToWatts(telemetry.SystemLoad, 1)
  const sources = []
  if (pmset.powerSource !== 'Unknown' || pmset.batteryPercent !== null) sources.push('pmset')
  if (Object.keys(telemetry).length > 0) sources.push('ioreg')
  return {
    available: sources.length > 0 || batteryPercent !== null,
    powerSource: pmset.powerSource,
    batteryPercent,
    charging,
    timeRemainingMin: pmset.timeRemainingMin,
    batteryWatts,
    systemPowerWatts,
    systemLoadWatts,
    thermalPressure: null,
    source: sources.length > 0 ? sources.join('+') : 'none',
  }
}

/**
 * Parse the single battery line of `pmset -g batt`:
 * `Now drawing from 'AC Power'` plus `-InternalBattery-0 (id=…) 84%; charging; 1:35 remaining present: true`.
 *
 * @param {string} text pmset stdout.
 * @returns {{ powerSource: 'AC' | 'Battery' | 'UPS' | 'Unknown', batteryPercent: number | null,
 *   charging: boolean | null, timeRemainingMin: number | null }}
 */
function parsePmsetBattery(text) {
  const result = {
    powerSource: /** @type {'AC' | 'Battery' | 'UPS' | 'Unknown'} */ ('Unknown'),
    batteryPercent: null,
    charging: null,
    timeRemainingMin: null,
  }
  const sourceMatch = /Now drawing from '([^']+)'/.exec(text)
  if (sourceMatch !== null) {
    const label = sourceMatch[1]
    if (/UPS/i.test(label)) result.powerSource = 'UPS'
    else if (/AC/i.test(label)) result.powerSource = 'AC'
    else if (/Battery/i.test(label)) result.powerSource = 'Battery'
  }
  const lineMatch = /-\S+\s+\(id=\d+\)\s+(\d+)%;\s*([^;]*);\s*(.*?)\s*present:\s*(?:true|false)/.exec(text)
  if (lineMatch === null) return result
  result.batteryPercent = Number(lineMatch[1])
  const state = lineMatch[2].trim().toLowerCase()
  if (state.includes('not charging') || state.includes('discharging')) result.charging = false
  else if (state.includes('charging')) result.charging = true
  else if (state === 'charged') result.charging = false
  const estimate = /(\d+):(\d{2})\s+remaining/.exec(lineMatch[3])
  if (estimate !== null) result.timeRemainingMin = Number(estimate[1]) * 60 + Number(estimate[2])
  return result
}

/**
 * Parse `ioreg -rn AppleSmartBattery`: the `PowerTelemetryData` object (mW /
 * mV counters) plus a percent/charging fallback from the battery's own keys.
 *
 * @param {string} text ioreg stdout.
 * @returns {{ telemetry: Record<string, number>, percent: number | null,
 *   charging: boolean | null }}
 */
function parseIoregBattery(text) {
  const telemetryMatch = /"PowerTelemetryData"\s*=\s*\{([^}]*)\}/.exec(text)
  /** @type {Record<string, number>} */
  const telemetry = {}
  if (telemetryMatch !== null) {
    for (const [key, value] of Object.entries(parseKeyValueObject(telemetryMatch[1]))) {
      const numericValue = numeric(value)
      if (numericValue !== null) telemetry[key] = numericValue
    }
  }
  const current = numericFromIoreg(text, 'CurrentCapacity')
  const maximum = numericFromIoreg(text, 'MaxCapacity')
  const percent = current === null ? null : maximum !== null && maximum > 0 ? round((current / maximum) * 100) : current
  const chargingFlag = booleanFromIoreg(text, 'IsCharging')
  return { telemetry, percent, charging: chargingFlag }
}

/**
 * Read an integer scalar key from ioreg text (`"Key" = 123`).
 *
 * @param {string} text ioreg stdout.
 * @param {string} key key name.
 * @returns {number | null}
 */
function numericFromIoreg(text, key) {
  const match = new RegExp(`"${key}"\\s*=\\s*(-?\\d+)`).exec(text)
  return match === null ? null : Number(match[1])
}

/**
 * Read a Yes/No scalar key from ioreg text.
 *
 * @param {string} text ioreg stdout.
 * @param {string} key key name.
 * @returns {boolean | null}
 */
function booleanFromIoreg(text, key) {
  const match = new RegExp(`"${key}"\\s*=\\s*(Yes|No)`).exec(text)
  if (match === null) return null
  return match[1] === 'Yes'
}

/**
 * Convert milliwatts to watts with a null guard.
 *
 * @param {number | null | undefined} milliwatts value in mW.
 * @param {number} digits decimal places.
 * @returns {number | null}
 */
function milliwattsToWatts(milliwatts, digits) {
  if (milliwatts === null || milliwatts === undefined) return null
  return round(Math.abs(milliwatts) / 1000, digits)
}

/**
 * Coerce a value to a finite number, or null.
 *
 * @param {unknown} value candidate.
 * @returns {number | null}
 */
function numeric(value) {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}
