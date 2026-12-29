/**
 * Shared helpers for the dsh-systeminfo test suite.
 *
 * Not a test file itself (`node scripts/test.mjs` only picks up `*.test.mjs`).
 * Everything here is dependency-free: node built-ins only, matching the
 * plugin's own runtime constraint (docs/ARCHITECTURE.md §2).
 */

import { fileURLToPath } from 'node:url'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'

/** Absolute project root (the directory containing package.json). */
export const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** Frequently used absolute paths. */
export const PATHS = {
  root: ROOT,
  srcHost: path.join(ROOT, 'src', 'host'),
  srcWeb: path.join(ROOT, 'src', 'web'),
  lib: path.join(ROOT, 'lib'),
  packageJson: path.join(ROOT, 'package.json'),
  cordisPatch: path.join(ROOT, 'cordis.patch.yml'),
  clientSrc: path.join(ROOT, 'src', 'client.js'),
  clientLib: path.join(ROOT, 'lib', 'client.js'),
}

/** Contract §5: the only supported methods. */
export const ALLOWED_METHODS = 'GET, HEAD'

/* ------------------------------------------------------------------------- */
/* Validation helpers (ARCHITECTURE.md §6 data model)                        */
/* ------------------------------------------------------------------------- */

/** True when `value` is a finite number. */
export function isNumber(value) {
  return typeof value === 'number' && Number.isFinite(value)
}

/** True when `value` is a non-negative safe integer (a byte/count field). */
export function isByte(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

/** True when `value` is null or a non-negative safe integer. */
export function isNullableByte(value) {
  return value === null || isByte(value)
}

/** True when `value` is null or a finite number in `[0, 100]`. */
export function isNullablePercent(value) {
  return value === null || (isNumber(value) && value >= 0 && value <= 100)
}

/** True when `value` is a finite number in `[0, 100]`. */
export function isPercent(value) {
  return isNumber(value) && value >= 0 && value <= 100
}

/** True when `value` is a parseable ISO-8601 timestamp string. */
export function isIsoTimestamp(value) {
  return typeof value === 'string' && value.length > 0 && !Number.isNaN(Date.parse(value))
}

/**
 * Validate one `ProcessRow` from ARCHITECTURE.md §6.
 * @param {Record<string, unknown>} row candidate row.
 * @param {string} label location label for error messages.
 * @param {string[]} errors error sink.
 */
export function validateProcessRow(row, label, errors) {
  if (row === null || typeof row !== 'object') {
    errors.push(`${label}: not an object`)
    return
  }
  if (!isNumber(row.pid) || !Number.isInteger(row.pid)) errors.push(`${label}.pid: expected integer, got ${String(row.pid)}`)
  if (!(row.ppid === null || (isNumber(row.ppid) && Number.isInteger(row.ppid)))) {
    errors.push(`${label}.ppid: expected integer|null, got ${String(row.ppid)}`)
  }
  if (typeof row.user !== 'string' || row.user.length === 0) errors.push(`${label}.user: expected non-empty string`)
  if (typeof row.command !== 'string' || row.command.length === 0) errors.push(`${label}.command: expected non-empty string`)
  if (typeof row.name !== 'string' || row.name.length === 0) errors.push(`${label}.name: expected non-empty string`)
  // ps/top %CPU is a per-process percentage that legitimately exceeds 100 for
  // multi-threaded processes (e.g. 187.7 on this host); the §6 "0–100" blanket
  // rule is interpreted per-field, so only the non-negative bound is enforced.
  if (!(isNumber(row.cpuPercent) && row.cpuPercent >= 0)) errors.push(`${label}.cpuPercent: expected number >= 0`)
  if (!(isNumber(row.memoryPercent) && row.memoryPercent >= 0)) errors.push(`${label}.memoryPercent: expected number >= 0`)
  if (!isByte(row.rssBytes)) errors.push(`${label}.rssBytes: expected non-negative safe integer`)
  if (!isNullableByte(row.vsizeBytes)) errors.push(`${label}.vsizeBytes: expected safe integer|null`)
  if (!(row.powerImpact === null || isNumber(row.powerImpact))) errors.push(`${label}.powerImpact: expected number|null`)
  if (!isNullableByte(row.diskReadBytes)) errors.push(`${label}.diskReadBytes: expected safe integer|null`)
  if (!isNullableByte(row.diskWriteBytes)) errors.push(`${label}.diskWriteBytes: expected safe integer|null`)
  if (!(row.threads === null || (isNumber(row.threads) && Number.isInteger(row.threads) && row.threads >= 0))) {
    errors.push(`${label}.threads: expected integer|null`)
  }
  if (!(row.state === null || typeof row.state === 'string')) errors.push(`${label}.state: expected string|null`)
  if (!(row.elapsed === null || typeof row.elapsed === 'string')) errors.push(`${label}.elapsed: expected string|null`)
}

/**
 * Validate a full `SystemSnapshot` against ARCHITECTURE.md §6.
 * Extra (non-contract) fields are tolerated; missing/wrong-typed contract
 * fields are not.
 *
 * @param {Record<string, any>} snapshot candidate.
 * @param {{ processLimit?: number }} [options]
 * @returns {string[]} list of contract violations (empty = valid).
 */
export function validateSnapshot(snapshot, options = {}) {
  const errors = []
  if (snapshot === null || typeof snapshot !== 'object') return ['snapshot: not an object']
  if (snapshot.ok !== true) errors.push(`snapshot.ok: expected true, got ${String(snapshot.ok)}`)
  if (!isIsoTimestamp(snapshot.generatedAt)) errors.push(`snapshot.generatedAt: expected ISO timestamp`)
  if (!isNumber(snapshot.durationMs) || snapshot.durationMs < 0) errors.push('snapshot.durationMs: expected number >= 0')

  const host = snapshot.host
  if (host === null || typeof host !== 'object') {
    errors.push('snapshot.host: missing')
  } else {
    for (const key of ['hostname', 'platform', 'release', 'arch', 'nodeVersion', 'cpuModel']) {
      if (typeof host[key] !== 'string') errors.push(`host.${key}: expected string`)
    }
    if (!(host.model === null || typeof host.model === 'string')) errors.push('host.model: expected string|null')
    if (!isNumber(host.uptimeSec) || host.uptimeSec < 0) errors.push('host.uptimeSec: expected number >= 0')
    if (!(host.bootTime === null || isIsoTimestamp(host.bootTime))) errors.push('host.bootTime: expected ISO string|null')
    if (!(isNumber(host.cpuCount) && Number.isInteger(host.cpuCount) && host.cpuCount > 0)) {
      errors.push('host.cpuCount: expected positive integer')
    }
    if (!(host.physicalCpuCount === null || (isNumber(host.physicalCpuCount) && host.physicalCpuCount > 0))) {
      errors.push('host.physicalCpuCount: expected positive number|null')
    }
  }

  const cpu = snapshot.cpu
  if (cpu === null || typeof cpu !== 'object') {
    errors.push('snapshot.cpu: missing')
  } else {
    for (const key of ['usagePercent', 'userPercent', 'systemPercent', 'idlePercent', 'nicePercent']) {
      if (!isPercent(cpu[key])) errors.push(`cpu.${key}: expected 0..100, got ${String(cpu[key])}`)
    }
    if (cpu.loadAvg !== null && (!Array.isArray(cpu.loadAvg) || cpu.loadAvg.length !== 3 || !cpu.loadAvg.every(isNumber))) {
      errors.push('cpu.loadAvg: expected [number, number, number] or null')
    }
    if (!isNumber(cpu.loadPercent)) errors.push('cpu.loadPercent: expected number')
    if (!Array.isArray(cpu.perCore)) {
      errors.push('cpu.perCore: expected array')
    } else {
      cpu.perCore.forEach((core, index) => {
        if (core === null || typeof core !== 'object') {
          errors.push(`cpu.perCore[${index}]: not an object`)
          return
        }
        if (core.index !== index) errors.push(`cpu.perCore[${index}].index: expected ${index}, got ${String(core.index)}`)
        for (const key of ['usagePercent', 'userPercent', 'systemPercent', 'idlePercent', 'nicePercent']) {
          if (!isPercent(core[key])) errors.push(`cpu.perCore[${index}].${key}: expected 0..100`)
        }
      })
      if (host && isNumber(host.cpuCount) && cpu.perCore.length !== host.cpuCount) {
        errors.push(`cpu.perCore.length: expected host.cpuCount (${host.cpuCount}), got ${cpu.perCore.length}`)
      }
    }
    if (!(cpu.temperatureC === null || isNumber(cpu.temperatureC))) errors.push('cpu.temperatureC: expected number|null')
    if (typeof cpu.source !== 'string' || cpu.source.length === 0) errors.push('cpu.source: expected non-empty string')
  }

  const memory = snapshot.memory
  if (memory === null || typeof memory !== 'object') {
    errors.push('snapshot.memory: missing')
  } else {
    for (const key of ['totalBytes', 'usedBytes', 'freeBytes', 'availableBytes']) {
      if (!isByte(memory[key])) errors.push(`memory.${key}: expected non-negative safe integer`)
    }
    if (isByte(memory.totalBytes) && memory.totalBytes <= 0) errors.push('memory.totalBytes: expected > 0')
    if (isByte(memory.usedBytes) && isByte(memory.totalBytes) && memory.usedBytes > memory.totalBytes) {
      errors.push('memory.usedBytes: expected <= totalBytes')
    }
    if (!isPercent(memory.usedPercent)) errors.push(`memory.usedPercent: expected 0..100, got ${String(memory.usedPercent)}`)
    for (const key of [
      'wiredBytes',
      'activeBytes',
      'inactiveBytes',
      'compressedBytes',
      'cachedBytes',
      'swapTotalBytes',
      'swapUsedBytes',
      'swapFreeBytes',
    ]) {
      if (!isNullableByte(memory[key])) errors.push(`memory.${key}: expected safe integer|null`)
    }
    if (!isNullablePercent(memory.pressurePercent)) errors.push('memory.pressurePercent: expected 0..100|null')
    if (typeof memory.source !== 'string' || memory.source.length === 0) errors.push('memory.source: expected non-empty string')
  }

  const gpu = snapshot.gpu
  if (gpu === null || typeof gpu !== 'object') {
    errors.push('snapshot.gpu: missing')
  } else {
    if (typeof gpu.available !== 'boolean') errors.push('gpu.available: expected boolean')
    if (!isNullablePercent(gpu.utilizationPercent)) errors.push('gpu.utilizationPercent: expected 0..100|null')
    if (!Array.isArray(gpu.devices)) {
      errors.push('gpu.devices: expected array')
    } else {
      gpu.devices.forEach((device, index) => {
        const label = `gpu.devices[${index}]`
        if (!device || typeof device !== 'object') {
          errors.push(`${label}: not an object`)
          return
        }
        if (typeof device.name !== 'string' || device.name.length === 0) errors.push(`${label}.name: expected non-empty string`)
        if (!(device.coreCount === null || (isNumber(device.coreCount) && device.coreCount > 0))) {
          errors.push(`${label}.coreCount: expected positive number|null`)
        }
        for (const key of [
          'utilizationPercent',
          'rendererUtilizationPercent',
          'tilerUtilizationPercent',
          'temperatureC',
        ]) {
          if (!(device[key] === null || isNumber(device[key]))) errors.push(`${label}.${key}: expected number|null`)
        }
        for (const key of ['memoryUsedBytes', 'memoryAllocatedBytes', 'memoryTotalBytes']) {
          if (!isNullableByte(device[key])) errors.push(`${label}.${key}: expected safe integer|null`)
        }
        if (typeof device.source !== 'string') errors.push(`${label}.source: expected string`)
      })
    }
    if (!Array.isArray(gpu.displays)) {
      errors.push('gpu.displays: expected array')
    } else {
      gpu.displays.forEach((display, index) => {
        const label = `gpu.displays[${index}]`
        if (!display || typeof display !== 'object') {
          errors.push(`${label}: not an object`)
          return
        }
        if (typeof display.name !== 'string') errors.push(`${label}.name: expected string`)
        if (!(display.resolution === null || typeof display.resolution === 'string')) {
          errors.push(`${label}.resolution: expected string|null`)
        }
        if (!(display.refreshHz === null || (isNumber(display.refreshHz) && display.refreshHz >= 0))) {
          errors.push(`${label}.refreshHz: expected number|null`)
        }
      })
    }
  }

  const energy = snapshot.energy
  if (energy === null || typeof energy !== 'object') {
    errors.push('snapshot.energy: missing')
  } else {
    if (typeof energy.available !== 'boolean') errors.push('energy.available: expected boolean')
    if (!['AC', 'Battery', 'UPS', 'Unknown'].includes(energy.powerSource)) {
      errors.push(`energy.powerSource: expected AC|Battery|UPS|Unknown, got ${String(energy.powerSource)}`)
    }
    if (!isNullablePercent(energy.batteryPercent)) errors.push('energy.batteryPercent: expected 0..100|null')
    if (!(energy.charging === null || typeof energy.charging === 'boolean')) errors.push('energy.charging: expected boolean|null')
    if (!(energy.timeRemainingMin === null || (isNumber(energy.timeRemainingMin) && energy.timeRemainingMin >= 0))) {
      errors.push('energy.timeRemainingMin: expected number|null')
    }
    for (const key of ['batteryWatts', 'systemPowerWatts', 'systemLoadWatts']) {
      if (!(energy[key] === null || (isNumber(energy[key]) && energy[key] >= 0))) {
        errors.push(`energy.${key}: expected number >= 0|null`)
      }
    }
    const thermal = ['nominal', 'fair', 'serious', 'critical']
    if (!(energy.thermalPressure === null || thermal.includes(energy.thermalPressure))) {
      errors.push('energy.thermalPressure: expected nominal|fair|serious|critical|null')
    }
    if (!Array.isArray(energy.processes)) {
      errors.push('energy.processes: expected array')
    } else {
      energy.processes.forEach((row, index) => validateProcessRow(row, `energy.processes[${index}]`, errors))
    }
    if (typeof energy.source !== 'string' || energy.source.length === 0) errors.push('energy.source: expected non-empty string')
  }

  if (!Array.isArray(snapshot.processes)) {
    errors.push('snapshot.processes: expected array')
  } else {
    if (isNumber(options.processLimit) && snapshot.processes.length > options.processLimit) {
      errors.push(`snapshot.processes: expected <= ${options.processLimit} rows, got ${snapshot.processes.length}`)
    }
    snapshot.processes.forEach((row, index) => validateProcessRow(row, `processes[${index}]`, errors))
  }

  const summary = snapshot.processSummary
  if (summary === null || typeof summary !== 'object') {
    errors.push('snapshot.processSummary: missing')
  } else {
    for (const key of ['total', 'running', 'sleeping', 'threads']) {
      const value = summary[key]
      if (!(isNumber(value) && Number.isInteger(value) && value >= 0)) {
        errors.push(`processSummary.${key}: expected non-negative integer`)
      }
    }
  }

  if (!Array.isArray(snapshot.users)) {
    errors.push('snapshot.users: expected array')
  } else {
    snapshot.users.forEach((user, index) => {
      const label = `users[${index}]`
      if (!user || typeof user !== 'object') {
        errors.push(`${label}: not an object`)
        return
      }
      if (typeof user.name !== 'string' || user.name.length === 0) errors.push(`${label}.name: expected non-empty string`)
      if (typeof user.terminal !== 'string') errors.push(`${label}.terminal: expected string`)
      if (!(user.loginTime === null || isIsoTimestamp(user.loginTime))) errors.push(`${label}.loginTime: expected ISO string|null`)
      if (!(user.idle === null || typeof user.idle === 'string')) errors.push(`${label}.idle: expected string|null`)
      if (!(user.host === null || typeof user.host === 'string')) errors.push(`${label}.host: expected string|null`)
    })
  }

  if (!Array.isArray(snapshot.disks)) {
    errors.push('snapshot.disks: expected array')
  } else {
    snapshot.disks.forEach((disk, index) => {
      const label = `disks[${index}]`
      if (!disk || typeof disk !== 'object') {
        errors.push(`${label}: not an object`)
        return
      }
      for (const key of ['mount', 'device', 'filesystem']) {
        if (typeof disk[key] !== 'string') errors.push(`${label}.${key}: expected string`)
      }
      if (typeof disk.mount === 'string' && disk.mount.length === 0) errors.push(`${label}.mount: expected non-empty string`)
      for (const key of ['totalBytes', 'usedBytes', 'freeBytes']) {
        if (!isByte(disk[key])) errors.push(`${label}.${key}: expected non-negative safe integer`)
      }
      if (!isPercent(disk.usedPercent)) errors.push(`${label}.usedPercent: expected 0..100, got ${String(disk.usedPercent)}`)
      if (typeof disk.removable !== 'boolean') errors.push(`${label}.removable: expected boolean`)
      if (!(disk.internal === null || typeof disk.internal === 'boolean')) errors.push(`${label}.internal: expected boolean|null`)
    })
  }

  if (!Array.isArray(snapshot.errors)) {
    errors.push('snapshot.errors: expected array')
  } else {
    snapshot.errors.forEach((entry, index) => {
      if (!entry || typeof entry !== 'object') errors.push(`errors[${index}]: not an object`)
      else {
        if (typeof entry.source !== 'string') errors.push(`errors[${index}].source: expected string`)
        if (typeof entry.message !== 'string') errors.push(`errors[${index}].message: expected string`)
      }
    })
  }

  return errors
}

/**
 * Assert that `rows` is sorted by `field` in non-increasing order.
 * @param {Array<Record<string, any>>} rows rows.
 * @param {string} field numeric field.
 * @returns {boolean}
 */
export function isDescending(rows, field) {
  let previous = Infinity
  for (const row of rows) {
    const value = row[field]
    if (!isNumber(value)) continue
    if (value > previous) return false
    previous = value
  }
  return true
}

/* ------------------------------------------------------------------------- */
/* Fixtures                                                                  */
/* ------------------------------------------------------------------------- */

/**
 * Deterministic §6-shaped process rows for fake services.
 * @param {number} count row count.
 * @param {boolean} withPower whether to set powerImpact.
 * @returns {Array<Record<string, any>>} rows.
 */
export function fixtureProcesses(count, withPower = true) {
  const rows = []
  for (let index = 0; index < count; index += 1) {
    rows.push({
      pid: 1000 + index,
      ppid: 1,
      user: 'tester',
      command: `/usr/local/bin/proc-${index}`,
      name: `proc-${index}`,
      cpuPercent: Math.max(0, 37 - index * 1.5),
      memoryPercent: Math.max(0, 9 - index * 0.5),
      rssBytes: (count - index) * 1024 * 1024,
      vsizeBytes: (count - index) * 2 * 1024 * 1024,
      powerImpact: withPower ? Math.max(0, 12 - index * 0.75) : null,
      threads: 4 + index,
      state: 'S',
      elapsed: '01:02:03',
      diskReadBytes: (index + 1) * 64 * 1024 * 1024,
      diskWriteBytes: (count - index) * 32 * 1024 * 1024,
    })
  }
  return rows
}

/**
 * Build a contract-shaped `SystemSnapshot` fixture (used by fake-service tests).
 * @param {{ processLimit?: number, processSort?: string, processCount?: number }} [options]
 * @returns {Record<string, any>} snapshot.
 */
export function fixtureSnapshot(options = {}) {
  const processLimit = options.processLimit ?? 20
  const rows = fixtureProcesses(Math.max(processLimit, 3))
  const perCore = []
  for (let index = 0; index < 8; index += 1) {
    perCore.push({
      index,
      usagePercent: 10 + index,
      userPercent: 6 + index / 2,
      systemPercent: 4 + index / 2,
      idlePercent: 90 - index,
      nicePercent: 0,
    })
  }
  return {
    ok: true,
    generatedAt: '2026-11-09T12:00:00.000Z',
    durationMs: 12,
    host: {
      hostname: 'test-host',
      platform: 'darwin',
      release: '25.0.0',
      arch: 'arm64',
      model: 'MacBook Pro',
      uptimeSec: 3600,
      bootTime: '2026-11-09T11:00:00.000Z',
      nodeVersion: 'v22.0.0',
      cpuModel: 'Apple M5 Pro',
      cpuCount: 8,
      physicalCpuCount: 8,
    },
    cpu: {
      usagePercent: 17.3,
      userPercent: 9.4,
      systemPercent: 7.9,
      idlePercent: 82.7,
      nicePercent: 0,
      loadAvg: [1.25, 1.5, 1.75],
      loadPercent: 15.6,
      perCore,
      temperatureC: null,
      source: 'os.cpus',
    },
    memory: {
      totalBytes: 32 * 1024 ** 3,
      usedBytes: 20 * 1024 ** 3,
      freeBytes: 4 * 1024 ** 3,
      availableBytes: 12 * 1024 ** 3,
      usedPercent: 62.5,
      wiredBytes: 8 * 1024 ** 3,
      activeBytes: 10 * 1024 ** 3,
      inactiveBytes: 3 * 1024 ** 3,
      compressedBytes: 1024 ** 3,
      cachedBytes: 2 * 1024 ** 3,
      swapTotalBytes: 2 * 1024 ** 3,
      swapUsedBytes: 512 * 1024 ** 2,
      swapFreeBytes: 1536 * 1024 ** 2,
      pressurePercent: 12,
      source: 'os.totalmem+vm_stat',
    },
    gpu: {
      available: true,
      utilizationPercent: 42,
      devices: [
        {
          name: 'Apple M5 Pro',
          coreCount: 16,
          utilizationPercent: 42,
          rendererUtilizationPercent: 30,
          tilerUtilizationPercent: 12,
          memoryUsedBytes: 4 * 1024 ** 3,
          memoryAllocatedBytes: 6 * 1024 ** 3,
          memoryTotalBytes: null,
          temperatureC: null,
          source: 'ioreg',
        },
      ],
      displays: [{ name: 'Color LCD', resolution: '1512 x 982', refreshHz: 120 }],
    },
    energy: {
      available: true,
      powerSource: 'AC',
      batteryPercent: 88,
      charging: false,
      timeRemainingMin: 120,
      batteryWatts: 12.5,
      systemPowerWatts: 45.2,
      systemLoadWatts: 31.4,
      thermalPressure: null,
      processes: rows.slice(0, Math.min(processLimit, 20)),
      source: 'pmset+ioreg',
    },
    processes: rows.slice(0, processLimit),
    processSummary: { total: rows.length, running: 2, sleeping: rows.length - 2, threads: 128 },
    users: [
      { name: 'tester', terminal: 'ttys000', loginTime: '2026-11-09T09:54:00.000Z', idle: '01:23', host: null },
    ],
    disks: [
      {
        mount: '/',
        device: '/dev/disk3s1s1',
        filesystem: 'apfs',
        totalBytes: 994610155520,
        usedBytes: 500000000000,
        freeBytes: 494610155520,
        usedPercent: 50.3,
        removable: false,
        internal: true,
      },
    ],
    errors: [],
  }
}

/**
 * Build a fake `systemInfo` service for HTTP router tests.
 * Each method records its call and returns deterministic data.
 * @param {Record<string, any>} [overrides] optional method overrides.
 * @returns {{ service: Record<string, any>, calls: Array<{ method: string, args: any }> }}
 */
export function makeFakeService(overrides = {}) {
  const calls = []
  const service = {
    version: 1,
    async snapshot(options = {}) {
      calls.push({ method: 'snapshot', args: options })
      const snapshot = fixtureSnapshot({ processLimit: options.processLimit ?? 20, processSort: options.processSort ?? 'cpu' })
      snapshot.processes = sortFixtureRows(
        fixtureProcesses(200),
        options.processSort ?? 'cpu',
      ).slice(0, options.processLimit ?? 20)
      snapshot.processSummary.total = 200
      return snapshot
    },
    async processPage(options = {}) {
      calls.push({ method: 'processPage', args: options })
      const limit = options.limit ?? 50
      const sort = options.sort ?? 'cpu'
      return {
        rows: sortFixtureRows(fixtureProcesses(200), sort).slice(0, limit),
        total: 200,
        summary: { total: 200, running: 2, sleeping: 198, threads: 512 },
      }
    },
    async processes(options = {}) {
      calls.push({ method: 'processes', args: options })
      return sortFixtureRows(fixtureProcesses(200), options.sort ?? 'cpu').slice(0, options.limit ?? 50)
    },
    async energy(options = {}) {
      calls.push({ method: 'energy', args: options })
      const snapshot = fixtureSnapshot()
      return { ...snapshot.energy, processes: snapshot.energy.processes.slice(0, options.limit ?? 20) }
    },
    async disks() {
      calls.push({ method: 'disks', args: {} })
      return fixtureSnapshot().disks
    },
    async cpu() {
      calls.push({ method: 'cpu', args: {} })
      return fixtureSnapshot().cpu
    },
    async memory() {
      calls.push({ method: 'memory', args: {} })
      return fixtureSnapshot().memory
    },
    async gpu() {
      calls.push({ method: 'gpu', args: {} })
      return fixtureSnapshot().gpu
    },
    async users() {
      calls.push({ method: 'users', args: {} })
      return fixtureSnapshot().users
    },
    ...overrides,
  }
  return { service, calls }
}

/**
 * Sort fixture rows the way the real collector sorts (contract §6).
 * @param {Array<Record<string, any>>} rows rows.
 * @param {string} sort sort key.
 * @returns {Array<Record<string, any>>} sorted copy.
 */
export function sortFixtureRows(rows, sort) {
  const copy = rows.slice()
  if (sort === 'memory') copy.sort((left, right) => right.rssBytes - left.rssBytes)
  else if (sort === 'power') {
    const ranked = copy.filter((row) => row.powerImpact !== null)
    if (ranked.length > 0) return ranked.sort((left, right) => right.powerImpact - left.powerImpact)
    copy.sort((left, right) => right.cpuPercent - left.cpuPercent)
  } else if (sort === 'diskWrite' || sort === 'diskRead') {
    const field = sort === 'diskWrite' ? 'diskWriteBytes' : 'diskReadBytes'
    if (copy.some((row) => typeof row[field] === 'number')) {
      return copy.sort((left, right) => (right[field] ?? 0) - (left[field] ?? 0) || right.cpuPercent - left.cpuPercent)
    }
    copy.sort((left, right) => right.cpuPercent - left.cpuPercent)
  } else copy.sort((left, right) => right.cpuPercent - left.cpuPercent)
  return copy
}

/* ------------------------------------------------------------------------- */
/* HTTP test doubles                                                         */
/* ------------------------------------------------------------------------- */

/**
 * Minimal `IncomingMessage` double.
 * @param {{ method?: string, url?: string, remoteAddress?: string }} [options]
 * @returns {Record<string, any>}
 */
export function fakeRequest(options = {}) {
  return {
    method: options.method ?? 'GET',
    url: options.url ?? '/',
    socket: { remoteAddress: options.remoteAddress ?? '127.0.0.1' },
  }
}

/**
 * Minimal `ServerResponse` double that records status, headers and body.
 * @returns {{ res: Record<string, any>, done: Promise<void>, result: () => { status: number, headers: Record<string, string>, body: string } }}
 */
export function fakeResponse() {
  let resolveEnd
  const done = new Promise((resolve) => { resolveEnd = resolve })
  let finished = false
  const res = {
    statusCode: 0,
    headers: {},
    headersSent: false,
    destroyed: false,
    writeHead(status, headers) {
      this.statusCode = status
      this.headers = { ...(headers ?? {}) }
      this.headersSent = true
      return this
    },
    end(body) {
      this.chunks = body === undefined || body === null ? [] : [Buffer.isBuffer(body) ? body : Buffer.from(String(body))]
      if (!finished) {
        finished = true
        resolveEnd()
      }
    },
    destroy() {
      this.destroyed = true
      if (!finished) {
        finished = true
        resolveEnd()
      }
    },
  }
  return {
    res,
    done,
    result() {
      const body = res.chunks === undefined ? '' : Buffer.concat(res.chunks).toString('utf8')
      return { status: res.statusCode, headers: res.headers, body }
    },
  }
}

/**
 * Start a real HTTP server that forwards every request to `handler`.
 * @param {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => unknown} handler
 * @returns {Promise<{ port: number, origin: string, close: () => Promise<void> }>}
 */
export async function startServer(handler) {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(() => {
      if (!res.headersSent) res.writeHead(500)
      res.end()
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    port,
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(() => resolve())),
  }
}

/**
 * Send a raw HTTP/1.1 request over a socket so the path is not normalized
 * client-side (used for path-traversal probes).
 * @param {number} port server port.
 * @param {string} rawPath request target, sent verbatim.
 * @returns {Promise<string>} the raw response head+body.
 */
export function rawSocketRequest(port, rawPath) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => {
      socket.write(`GET ${rawPath} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n`)
    })
    let data = ''
    socket.setEncoding('utf8')
    socket.on('data', (chunk) => { data += chunk })
    socket.on('end', () => resolve(data))
    socket.on('error', reject)
  })
}
