/**
 * Linux collectors: procfs (/proc/stat, /proc/meminfo, /proc/pressure/memory),
 * sysfs (/sys/class/thermal, /sys/class/power_supply), plus the generic
 * `ps` / `df -k -P` / `who` sources for processes, disks and sessions.
 * Optional probes (`nvidia-smi`, powercap, battery sysfs) are best-effort: their
 * absence never becomes an `errors[]` entry and never blocks a snapshot.
 */

import { readdir, readFile } from 'node:fs/promises'
import os from 'node:os'

import {
  basicHostInfo,
  basicMemorySnapshot,
  createGenericCollectors,
  emptyCpuSnapshot,
  emptyGpuSnapshot,
  unavailableEnergy,
} from './generic.js'
import { createCache, execCommand, fromCache, round, sleep } from '../util.js'

/** Minimum window for a per-core CPU delta; shorter windows are too noisy. */
const CPU_DELTA_WINDOW_MS = 150

/** Cache windows for sysfs/procfs probes that do not need per-request freshness. */
const CACHE_TTL = {
  thermal: 5000,
  model: 60_000,
  nvidia: 5000,
  powerSupply: 2000,
}

/**
 * Create the Linux collector set. Methods resolve (never reject) and push
 * failures into the caller's `errors` array as `{ source, message }`.
 *
 * @param {{ maxProcesses?: number }} [options] collector options.
 * @returns {Record<string, unknown>} Linux collector object.
 */
export function createLinuxCollectors(options = {}) {
  const generic = createGenericCollectors(options)
  const cache = createCache()
  const cpuSampler = createProcStatSampler()

  return {
    name: 'linux',

    /**
     * Host identity: `node:os` plus DMI product name and physical core count
     * from procfs (both optional, both degrade to null).
     * @param {Array<Record<string, string>>} errors
     */
    async collectHost(errors) {
      void errors
      const host = basicHostInfo()
      const product = await fromCache(
        cache,
        'dmi-product',
        CACHE_TTL.model,
        [],
        'dmi',
        async () => (await readFile('/sys/class/dmi/id/product_name', 'utf8')).trim(),
        null,
      )
      host.model = product === '' ? null : product
      host.modelIdentifier = host.model
      host.physicalCpuCount = await physicalCpuCount(cache)
      return host
    },

    /**
     * Per-core and aggregate CPU from `/proc/stat` deltas, with the hottest
     * readable thermal zone as `temperatureC`.
     * @param {Array<Record<string, string>>} errors
     */
    async collectCpu(errors) {
      const [cpu, temperature] = await Promise.all([
        cpuSampler.sample(),
        fromCache(
          cache,
          'thermal',
          CACHE_TTL.thermal,
          errors,
          'sysfs thermal',
          async () => readHottestThermalZone(),
          null,
        ),
      ])
      return { ...cpu, temperatureC: temperature }
    },

    /**
     * Memory from `/proc/meminfo` (+ optional `/proc/pressure/memory`).
     * @param {Array<Record<string, string>>} errors
     */
    async collectMemory(errors) {
      void errors
      return readLinuxMemory()
    },

    /**
     * GPU devices from `nvidia-smi` when present (AMD/Intel GPUs have no cheap
     * dependency-free probe here and stay unavailable).
     * @param {Array<Record<string, string>>} errors
     */
    async collectGpu(errors) {
      void errors
      const text = await fromCache(
        cache,
        'nvidia-smi',
        CACHE_TTL.nvidia,
        [],
        'nvidia-smi',
        async () =>
          execCommand(
            'nvidia-smi',
            [
              '--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu',
              '--format=csv,noheader,nounits',
            ],
            { timeout: 2000 },
          ),
        null,
      )
      if (text === null) return emptyGpuSnapshot('none')
      const devices = []
      for (const line of text.split('\n')) {
        if (line.trim() === '') continue
        const [name, utilization, used, total, temperature] = line.split(',').map((part) => part.trim())
        if (name === undefined || name === '') continue
        devices.push({
          name,
          coreCount: null,
          utilizationPercent: numericOrNull(utilization),
          rendererUtilizationPercent: null,
          tilerUtilizationPercent: null,
          memoryUsedBytes: megabytesToBytes(numericOrNull(used)),
          memoryAllocatedBytes: null,
          memoryTotalBytes: megabytesToBytes(numericOrNull(total)),
          temperatureC: numericOrNull(temperature),
          source: 'nvidia-smi',
        })
      }
      const utilizations = devices.map((device) => device.utilizationPercent).filter((value) => value !== null)
      return {
        available: devices.length > 0,
        utilizationPercent: utilizations.length > 0 ? Math.max(...utilizations) : null,
        devices,
        displays: [],
      }
    },

    /** @param {Array<Record<string, string>>} errors */
    collectProcesses(errors) {
      return generic.collectProcesses(errors)
    },

    /** Linux has no free per-process power source in this plugin (top has no POWER). */
    async collectPower(errors) {
      void errors
      return { rows: [], summary: null }
    },

    /** No per-process cumulative I/O source in this plugin yet; rows stay `null`. */
    async collectProcDiskIo(errors) {
      // `/proc/<pid>/io` holds the kernel's per-process cumulative I/O
      // accounting: `read_bytes` / `write_bytes` are the bytes that actually
      // reached/went to the storage layer (matching "累计读取/写入字节").
      // Other processes' files are world-readable since Linux 2.6.20; a pid
      // that exits mid-scan is simply skipped.
      /** @type {Array<Record<string, unknown>>} */
      const rows = []
      /** @type {string[]} */
      let entries
      try {
        entries = await readdir('/proc')
      } catch (error) {
        errors.push({ source: '/proc/<pid>/io', message: String(error) })
        return { rows }
      }
      await Promise.all(
        entries.map(async (entry) => {
          if (!/^\d+$/.test(entry)) return
          try {
            const text = await readFile(`/proc/${entry}/io`, 'utf8')
            const read = /^read_bytes:\s*(\d+)/m.exec(text)
            const write = /^write_bytes:\s*(\d+)/m.exec(text)
            if (read === null && write === null) return
            rows.push({
              pid: Number(entry),
              diskReadBytes: read === null ? 0 : Number(read[1]),
              diskWriteBytes: write === null ? 0 : Number(write[1]),
            })
          } catch {
            // Process exited between readdir and read (or is inaccessible).
          }
        }),
      )
      return { rows }
    },

    /**
     * Battery / mains state from `/sys/class/power_supply` (desktop and VM hosts
     * report `available: false` rather than an error).
     * @param {Array<Record<string, string>>} errors
     */
    async collectBattery(errors) {
      void errors
      return fromCache(
        cache,
        'power-supply',
        CACHE_TTL.powerSupply,
        [],
        'sysfs power_supply',
        async () => readLinuxPowerSupply(),
        unavailableEnergy('none'),
      )
    },

    /** @param {Array<Record<string, string>>} errors */
    collectDisks(errors) {
      return generic.collectDisks(errors)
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
 * Create a `/proc/stat` delta sampler mirroring the `os.cpus()` one: the first
 * call primes a baseline and very short windows reuse the last result.
 *
 * @returns {{ sample: () => Promise<Record<string, unknown>> }}
 */
function createProcStatSampler() {
  let previous = null
  let previousAt = 0
  let last = null
  return {
    async sample() {
      let text
      try {
        text = await readFile('/proc/stat', 'utf8')
      } catch {
        return emptyCpuSnapshot('procfs')
      }
      let now = Date.now()
      if (previous === null) {
        previous = parseProcStat(text)
        previousAt = now
        await sleep(CPU_DELTA_WINDOW_MS)
        text = await readFile('/proc/stat', 'utf8')
        now = Date.now()
      } else if (now - previousAt < CPU_DELTA_WINDOW_MS && last !== null) {
        return last
      }
      const current = parseProcStat(text)
      const snapshot = buildProcStatSnapshot(previous, current)
      previous = current
      previousAt = now
      last = snapshot
      return snapshot
    },
  }
}

/**
 * Parse `/proc/stat` into an aggregate times row plus one row per `cpuN`.
 *
 * @param {string} text `/proc/stat` contents.
 * @returns {{ aggregate: number[], cores: number[][] }}
 */
function parseProcStat(text) {
  let aggregate = [0, 0, 0, 0, 0, 0, 0, 0]
  const cores = []
  for (const line of text.split('\n')) {
    if (!line.startsWith('cpu')) continue
    const parts = line.trim().split(/\s+/)
    const values = parts.slice(1, 9).map((part) => Number(part) || 0)
    while (values.length < 8) values.push(0)
    if (parts[0] === 'cpu') aggregate = values
    else if (/^cpu\d+$/.test(parts[0])) cores.push(values)
  }
  return { aggregate, cores }
}

/**
 * Build a contract-shaped CPU snapshot from two `/proc/stat` parses.
 *
 * @param {{ aggregate: number[], cores: number[][] }} previous
 * @param {{ aggregate: number[], cores: number[][] }} current
 * @returns {Record<string, unknown>} CpuSnapshot with `source: 'procfs'`.
 */
function buildProcStatSnapshot(previous, current) {
  const percentages = (before, after) => {
    const delta = [0, 1, 2, 3, 4, 5, 6].map((index) => Math.max(0, (after[index] ?? 0) - (before[index] ?? 0)))
    const user = delta[0]
    const nice = delta[1]
    const system = delta[2] + delta[5] + delta[6]
    const idle = delta[3] + delta[4]
    const total = user + nice + system + idle
    if (total <= 0) return { usagePercent: 0, userPercent: 0, systemPercent: 0, idlePercent: 100, nicePercent: 0 }
    const userPercent = (user / total) * 100
    const nicePercent = (nice / total) * 100
    const systemPercent = (system / total) * 100
    const idlePercent = (idle / total) * 100
    return {
      usagePercent: round(userPercent + nicePercent + systemPercent),
      userPercent: round(userPercent),
      systemPercent: round(systemPercent),
      idlePercent: round(idlePercent),
      nicePercent: round(nicePercent),
    }
  }
  const perCore = current.cores.map((times, index) => ({
    index,
    ...percentages(previous.cores[index] ?? [0, 0, 0, 0, 0, 0, 0, 0], times),
  }))
  const aggregate = percentages(previous.aggregate, current.aggregate)
  const cpuCount = current.cores.length || 1
  const loadAvg = os.loadavg().map((value) => round(value, 2))
  return {
    ...aggregate,
    loadAvg,
    loadPercent: round((loadAvg[0] / cpuCount) * 100),
    perCore,
    temperatureC: null,
    source: 'procfs',
  }
}

/**
 * Read `/proc/meminfo` into a MemorySnapshot (bytes). `/proc/meminfo` values are
 * in kB, so byte fields are `value * 1024`.
 *
 * @returns {Record<string, unknown>} MemorySnapshot with `source: 'procfs'`.
 */
async function readLinuxMemory() {
  let text
  try {
    text = await readFile('/proc/meminfo', 'utf8')
  } catch {
    return basicMemorySnapshot()
  }
  /** @type {Record<string, number>} */
  const values = {}
  for (const line of text.split('\n')) {
    const match = /^(\w+):\s+(\d+)(?:\s+kB)?\s*$/.exec(line.trim())
    if (match === null) continue
    values[match[1]] = Number(match[2]) * 1024
  }
  const totalBytes = values.MemTotal ?? 0
  const freeBytes = values.MemFree ?? 0
  const availableBytes = values.MemAvailable ?? freeBytes + (values.Buffers ?? 0) + (values.Cached ?? 0)
  const usedBytes = Math.max(0, totalBytes - availableBytes)
  const swapTotalBytes = values.SwapTotal ?? null
  const swapFreeBytes = values.SwapFree ?? null
  const pressure = await readMemoryPressure()
  return {
    totalBytes,
    usedBytes,
    freeBytes,
    availableBytes,
    usedPercent: totalBytes > 0 ? round((usedBytes / totalBytes) * 100) : 0,
    wiredBytes: null,
    activeBytes: values.Active ?? null,
    inactiveBytes: values.Inactive ?? null,
    compressedBytes: null,
    cachedBytes: values.Cached ?? null,
    swapTotalBytes,
    swapUsedBytes: swapTotalBytes === null || swapFreeBytes === null ? null : Math.max(0, swapTotalBytes - swapFreeBytes),
    swapFreeBytes,
    pressurePercent: pressure,
    source: 'procfs',
  }
}

/**
 * Read PSI memory pressure (`some avg10`) when the kernel exposes it; returns a
 * 0–100 percentage or null.
 *
 * @returns {Promise<number | null>}
 */
async function readMemoryPressure() {
  try {
    const text = await readFile('/proc/pressure/memory', 'utf8')
    const match = /^some\s+avg10=([\d.]+)/m.exec(text)
    return match === null ? null : round(Number(match[1]))
  } catch {
    return null
  }
}

/**
 * Read every readable `/sys/class/thermal/thermal_zoneN/temp` and return the
 * hottest value in °C, or null when no zone is readable.
 *
 * @returns {Promise<number | null>}
 */
async function readHottestThermalZone() {
  let names
  try {
    names = await readdir('/sys/class/thermal')
  } catch {
    return null
  }
  const zones = names.filter((name) => /^thermal_zone\d+$/.test(name))
  const temperatures = []
  for (const zone of zones) {
    try {
      const raw = await readFile(`/sys/class/thermal/${zone}/temp`, 'utf8')
      const value = Number(raw.trim())
      if (Number.isFinite(value)) temperatures.push(value / 1000)
    } catch {
      // unreadable zone: skip
    }
  }
  if (temperatures.length === 0) return null
  return round(Math.max(...temperatures))
}

/**
 * Build a battery/mains snapshot from `/sys/class/power_supply`. Values are
 * micro-units (`power_now` µW, `current_now` µA, `voltage_now` µV) on Linux.
 *
 * @returns {Promise<Record<string, unknown>>} EnergySnapshot without `processes`.
 */
async function readLinuxPowerSupply() {
  let names
  try {
    names = await readdir('/sys/class/power_supply')
  } catch {
    return unavailableEnergy('none')
  }
  /** @type {string | null} */
  let mainsOnline = null
  /** @type {Record<string, string> | null} */
  let battery = null
  for (const name of names) {
    const base = `/sys/class/power_supply/${name}`
    const type = (await readText(`${base}/type`))?.trim()
    if (type === 'Mains' || type === 'USB' || type === 'AC') {
      const online = (await readText(`${base}/online`))?.trim()
      if (online === '1') mainsOnline = name
    } else if (type === 'Battery' && battery === null) {
      battery = {
        capacity: (await readText(`${base}/capacity`)) ?? '',
        status: (await readText(`${base}/status`)) ?? '',
        powerNow: (await readText(`${base}/power_now`)) ?? '',
        currentNow: (await readText(`${base}/current_now`)) ?? '',
        voltageNow: (await readText(`${base}/voltage_now`)) ?? '',
        energyNow: (await readText(`${base}/energy_now`)) ?? '',
        energyFull: (await readText(`${base}/energy_full`)) ?? '',
      }
    }
  }
  if (battery === null) {
    return {
      ...unavailableEnergy('sysfs'),
      available: false,
      powerSource: mainsOnline === null ? 'Unknown' : 'AC',
    }
  }
  const capacity = numericOrNull(battery.capacity)
  const status = battery.status.trim()
  const charging = status === 'Charging' ? true : status === 'Discharging' ? false : status === 'Full' ? false : null
  const powerNow = numericOrNull(battery.powerNow)
  const currentNow = numericOrNull(battery.currentNow)
  const voltageNow = numericOrNull(battery.voltageNow)
  let watts = null
  if (powerNow !== null) watts = round(powerNow / 1_000_000, 2)
  else if (currentNow !== null && voltageNow !== null) watts = round((currentNow * voltageNow) / 1_000_000_000_000, 2)
  const energyNow = numericOrNull(battery.energyNow)
  const energyFull = numericOrNull(battery.energyFull)
  let timeRemainingMin = null
  if (charging === false && energyNow !== null && energyFull !== null && powerNow !== null && powerNow > 0) {
    const remaining = Math.max(0, energyFull - energyNow)
    timeRemainingMin = Math.round((remaining / powerNow) * 60)
  }
  return {
    available: true,
    powerSource: charging === false ? 'Battery' : mainsOnline === null ? 'Battery' : 'AC',
    batteryPercent: capacity,
    charging,
    timeRemainingMin,
    batteryWatts: watts === null ? null : Math.abs(watts),
    systemPowerWatts: null,
    systemLoadWatts: null,
    thermalPressure: null,
    source: 'sysfs',
  }
}

/**
 * Read a sysfs text file, returning null when unreadable.
 *
 * @param {string} path file path.
 * @returns {Promise<string | null>}
 */
async function readText(path) {
  try {
    return await readFile(path, 'utf8')
  } catch {
    return null
  }
}

/**
 * Physical core count from `/proc/cpuinfo` (sum of `cpu cores` over unique
 * physical ids, or the maximum `cpu cores` value for the usual single-socket
 * case), or null when procfs exposes nothing usable.
 *
 * @param {ReturnType<typeof createCache>} cache cache instance.
 * @returns {Promise<number | null>}
 */
async function physicalCpuCount(cache) {
  const text = await fromCache(
    cache,
    'cpuinfo',
    CACHE_TTL.model,
    [],
    'procfs cpuinfo',
    async () => readText('/proc/cpuinfo'),
    null,
  )
  if (text === null) return null
  const cores = [...text.matchAll(/^cpu cores\s*:\s*(\d+)/gm)].map((match) => Number(match[1]))
  if (cores.length === 0) return null
  const physicalIds = new Set([...text.matchAll(/^physical id\s*:\s*(\d+)/gm)].map((match) => match[1]))
  if (physicalIds.size > 1) return cores.reduce((total, value) => total + value, 0)
  return Math.max(...cores)
}

/**
 * Coerce a sysfs string to a finite number, or null.
 *
 * @param {string | number | null | undefined} value candidate.
 * @returns {number | null}
 */
function numericOrNull(value) {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

/**
 * Convert a megabyte count to bytes.
 *
 * @param {number | null} megabytes value in MiB, or null.
 * @returns {number | null}
 */
function megabytesToBytes(megabytes) {
  return megabytes === null ? null : Math.round(megabytes * 1024 * 1024)
}
