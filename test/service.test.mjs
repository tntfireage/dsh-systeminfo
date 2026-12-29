/**
 * Contract tests for `ctx.systemInfo` (`src/host/service.js` +
 * `src/host/collectors.js`): ARCHITECTURE.md §4 and §6.
 *
 * These run the *real* collectors (read-only `node:os` / `ps` / `df` / `who` /
 * `top` probes) so the snapshot shape and type/nullability rules are validated
 * against actual host data. No HTTP, no network, no writes.
 */

import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import {
  SERVICE_DEFAULTS,
  SERVICE_VERSION,
  createSystemInfoService,
  normalizeServiceOptions,
  normalizeSnapshotOptions,
} from '../src/host/service.js'
import {
  PROCESS_SORTS,
  normalizeInteger,
  normalizeSort,
} from '../src/host/collectors.js'
import { isDescending, isNumber, isPercent, PATHS, validateSnapshot } from './helpers.mjs'

/** Service under test; disposed once the file's tests finish. */
const service = createSystemInfoService({}, { sampleMs: 250, energySampleMs: 1000, maxProcesses: 50 })
after(() => service.dispose())

/** Assert a snapshot validates against §6 and return it. */
function assertValidSnapshot(snapshot, label, options = {}) {
  assert.equal(snapshot.ok, true, `${label}: ok`)
  const errors = validateSnapshot(snapshot, options)
  assert.deepEqual(errors, [], `${label}: contract violations:\n${errors.join('\n')}`)
  return snapshot
}

/* ------------------------------------------------------------------------- */
/* Identity and option normalization                                         */
/* ------------------------------------------------------------------------- */

test('service version is 1 and the defaults match the contract table', () => {
  assert.equal(SERVICE_VERSION, 1)
  assert.equal(service.version, 1)
  assert.equal(SERVICE_DEFAULTS.sampleMs, 1000)
  assert.equal(SERVICE_DEFAULTS.energySampleMs, 5000)
  assert.equal(SERVICE_DEFAULTS.maxProcesses, 200)
  assert.deepEqual([...PROCESS_SORTS], ['cpu', 'memory', 'power', 'diskWrite', 'diskRead'])
})

test('normalizeServiceOptions clamps and falls back', () => {
  assert.deepEqual(normalizeServiceOptions({}), {
    sampleMs: 1000,
    energySampleMs: 5000,
    maxProcesses: 200,
  })
  assert.deepEqual(normalizeServiceOptions({ sampleMs: 10, energySampleMs: 10, maxProcesses: 0 }), {
    sampleMs: 250,
    energySampleMs: 1000,
    maxProcesses: 1,
  })
  assert.deepEqual(normalizeServiceOptions({ sampleMs: 10_000_000, energySampleMs: 10_000_000, maxProcesses: 10_000 }), {
    sampleMs: 60_000,
    energySampleMs: 300_000,
    maxProcesses: 1000,
  })
  // Invalid / non-numeric values fall back to defaults.
  // null coerces to 0 and is clamped to the documented lower bound, whereas a
  // non-numeric string / fractional number falls back to the default.
  assert.deepEqual(normalizeServiceOptions({ sampleMs: 'fast', energySampleMs: null, maxProcesses: 2.5 }), {
    sampleMs: 1000,
    energySampleMs: 1000,
    maxProcesses: 200,
  })
  assert.deepEqual(normalizeServiceOptions(null), {
    sampleMs: 1000,
    energySampleMs: 5000,
    maxProcesses: 200,
  })
})

test('normalizeSnapshotOptions clamps processLimit/sort', () => {
  assert.deepEqual(normalizeSnapshotOptions({}, 50), { processLimit: 20, processSort: 'cpu' })
  assert.deepEqual(normalizeSnapshotOptions({ processLimit: 1000, processSort: 'power' }, 20), {
    processLimit: 20,
    processSort: 'power',
  })
  assert.deepEqual(normalizeSnapshotOptions({ processLimit: 0, processSort: 'bogus' }, 20), {
    processLimit: 1,
    processSort: 'cpu',
  })
  assert.deepEqual(normalizeSnapshotOptions(null, 20), { processLimit: 20, processSort: 'cpu' })
})

test('normalizeSort / normalizeInteger helpers', () => {
  assert.equal(normalizeSort('memory'), 'memory')
  assert.equal(normalizeSort('power'), 'power')
  assert.equal(normalizeSort('MEMORY'), 'cpu')
  assert.equal(normalizeSort(undefined), 'cpu')
  assert.equal(normalizeInteger(5, 1, 1, 10), 5)
  assert.equal(normalizeInteger(0, 4, 1, 10), 1)
  assert.equal(normalizeInteger(99, 4, 1, 10), 10)
  assert.equal(normalizeInteger('abc', 4, 1, 10), 4)
})

/* ------------------------------------------------------------------------- */
/* Snapshot contract                                                         */
/* ------------------------------------------------------------------------- */

test('snapshot() returns a full §6-shaped, type-valid SystemSnapshot', async () => {
  const snapshot = await service.snapshot({ processLimit: 5, processSort: 'cpu' })
  assertValidSnapshot(snapshot, 'snapshot', { processLimit: 5 })

  // Host identity sanity.
  assert.ok(snapshot.host.cpuCount > 0)
  assert.equal(snapshot.cpu.perCore.length, snapshot.host.cpuCount, 'one perCore entry per CPU')
  assert.ok(Date.parse(snapshot.generatedAt) <= Date.now() + 1000, 'generatedAt is not in the future')

  // Percentages are round-tripped to 0..100 with 1 decimal place at most.
  for (const value of [
    snapshot.cpu.usagePercent,
    snapshot.cpu.userPercent,
    snapshot.cpu.systemPercent,
    snapshot.cpu.idlePercent,
    snapshot.memory.usedPercent,
  ]) {
    assert.ok(isNumber(value) && isPercent(value))
    assert.ok(Math.abs(value * 10 - Math.round(value * 10)) < 1e-9, `${value} has at most 1 decimal place`)
  }

  // Aggregate CPU percentages are internally consistent (rounding tolerance).
  const summed = snapshot.cpu.userPercent + snapshot.cpu.systemPercent + snapshot.cpu.idlePercent + snapshot.cpu.nicePercent
  assert.ok(Math.abs(summed - 100) <= 1.5, `cpu percentages sum to ~100, got ${summed}`)

  // Memory accounting is coherent.
  const memory = snapshot.memory
  assert.ok(memory.availableBytes <= memory.totalBytes)
  assert.ok(memory.usedBytes <= memory.totalBytes)
  assert.ok(memory.freeBytes <= memory.totalBytes)

  // Process rows obey the CPU ranking and the limit.
  assert.ok(snapshot.processes.length > 0, 'a live macOS host reports processes')
  assert.ok(isDescending(snapshot.processes, 'cpuPercent'), 'snapshot processes are CPU-descending')
  assert.ok(snapshot.processes.length <= 5)

  // processSummary is actually populated.
  assert.ok(snapshot.processSummary.total >= snapshot.processes.length)
  assert.equal(snapshot.processSummary.running + snapshot.processSummary.sleeping <= snapshot.processSummary.total, true)

  // A failed optional source is allowed to surface in errors[] (contract §4);
  // a healthy host normally reports none, but collector contention/timeouts
  // must never break the snapshot shape.
  for (const entry of snapshot.errors) {
    assert.equal(typeof entry.source, 'string')
    assert.equal(typeof entry.message, 'string')
  }
  if (snapshot.errors.length > 0) {
    console.log(`# transient collector errors on this run: ${snapshot.errors.map((entry) => entry.source).join(', ')}`)
  }
  assert.ok(snapshot.durationMs >= 0)
})

test('ProcessRow.cpuPercent is non-negative but may exceed 100 on multi-threaded hosts (§6 wording check)', async (t) => {
  const rows = await service.processes({ sort: 'cpu', limit: 200 })
  assert.ok(rows.length > 0)
  for (const row of rows) {
    assert.ok(row.cpuPercent >= 0, `cpuPercent must not be negative (pid ${row.pid})`)
  }
  // `ps`/`top` report >100% for multi-threaded processes; ARCHITECTURE.md §6 has
  // a blanket "百分比 0–100" sentence that this field violates literally. This
  // is reported to the Lead as a contract-clarification item (not a hard fail):
  // either the doc should call ProcessRow.cpuPercent out as ps %CPU, or the
  // collector should clamp it.
  const above100 = rows.filter((row) => row.cpuPercent > 100)
  if (above100.length > 0) {
    t.diagnostic(`ProcessRow.cpuPercent > 100 observed (${above100.length} rows, max ${above100[0].cpuPercent})`)
  }
})

test('snapshot() is cached for ~1s (identical concurrent/sequential reads share one object)', async () => {
  const [first, second] = await Promise.all([
    service.snapshot({ processLimit: 4, processSort: 'memory' }),
    service.snapshot({ processLimit: 4, processSort: 'memory' }),
  ])
  assert.equal(first, second, 'concurrent identical snapshots share one in-flight result')
  const third = await service.snapshot({ processLimit: 4, processSort: 'memory' })
  assert.equal(third, first, 'a read inside the 1s window is served from cache')
  assert.ok(isDescending(third.processes, 'rssBytes'), 'processSort=memory ranks by rssBytes')
})

test('snapshot() never rejects on malformed options', async () => {
  for (const options of [undefined, null, {}, { processLimit: -3 }, { processSort: 'bogus' }, { processLimit: 'x' }]) {
    const snapshot = await service.snapshot(options)
    assert.equal(snapshot.ok, true)
    assert.ok(Array.isArray(snapshot.processes))
    assert.ok(Array.isArray(snapshot.errors))
    assert.equal(typeof snapshot.cpu.usagePercent, 'number')
  }
})

test('snapshot processLimit is clamped by the configured maxProcesses', async () => {
  const capped = await service.snapshot({ processLimit: 1000, processSort: 'power' })
  const errors = validateSnapshot(capped, { processLimit: 50 })
  assert.deepEqual(errors, [], errors.join('\n'))
  assert.ok(capped.processes.length <= 50)
})

/* ------------------------------------------------------------------------- */
/* Per-source methods and sorting                                            */
/* ------------------------------------------------------------------------- */

test('processes() honours cpu / memory / power ranking and limits', async () => {
  const cpuRows = await service.processes({ sort: 'cpu', limit: 10 })
  assert.ok(cpuRows.length > 0 && cpuRows.length <= 10)
  assert.ok(isDescending(cpuRows, 'cpuPercent'), 'sort=cpu is cpuPercent-descending')

  const memoryRows = await service.processes({ sort: 'memory', limit: 10 })
  assert.ok(memoryRows.length > 0)
  assert.ok(isDescending(memoryRows, 'rssBytes'), 'sort=memory is rssBytes-descending')

  const powerRows = await service.processes({ sort: 'power', limit: 10 })
  assert.ok(powerRows.length > 0)
  const ranked = powerRows.filter((row) => row.powerImpact !== null && row.powerImpact !== undefined)
  if (ranked.length > 0) {
    assert.ok(isDescending(powerRows, 'powerImpact'), 'sort=power is powerImpact-descending')
  } else {
    // Documented fallback: no per-process power data on this platform/sample.
    assert.ok(isDescending(powerRows, 'cpuPercent'), 'sort=power degrades to cpu ordering without power data')
  }

  const limited = await service.processes({ sort: 'cpu', limit: 1000 })
  assert.ok(limited.length <= 50, 'limit is clamped by maxProcesses')
})

test('processes() honours diskWrite / diskRead ranking and exposes cumulative byte fields', async () => {
  for (const [sort, field] of [['diskWrite', 'diskWriteBytes'], ['diskRead', 'diskReadBytes']]) {
    const rows = await service.processes({ sort, limit: 10 })
    assert.ok(rows.length > 0, `sort=${sort} returns rows`)
    for (const row of rows) {
      assert.ok(row[field] === null || row[field] === undefined || (Number.isInteger(row[field]) && row[field] >= 0), `${sort}: ${field} is a non-negative integer or null`)
    }
    const withData = rows.filter((row) => typeof row[field] === 'number')
    if (withData.length > 0) {
      assert.ok(isDescending(rows, field), `sort=${sort} is ${field}-descending`)
    } else {
      // Documented fallback: no per-process disk I/O data on this platform/sample.
      assert.ok(isDescending(rows, 'cpuPercent'), `sort=${sort} degrades to cpu ordering without ${field}`)
    }
  }
})

test('single-source methods return §6-shaped values', async () => {
  const cpu = await service.cpu()
  assert.ok(isPercent(cpu.usagePercent))
  assert.equal(cpu.perCore.length, cpu.perCore.length) // array
  assert.ok(Array.isArray(cpu.perCore) && cpu.perCore.length > 0)
  assert.ok(cpu.loadAvg === null || (Array.isArray(cpu.loadAvg) && cpu.loadAvg.length === 3))
  assert.equal(typeof cpu.source, 'string')

  const memory = await service.memory()
  assert.ok(memory.totalBytes > 0)
  assert.ok(isPercent(memory.usedPercent))
  assert.equal(typeof memory.source, 'string')

  const gpu = await service.gpu()
  assert.equal(typeof gpu.available, 'boolean')
  assert.ok(Array.isArray(gpu.devices) && Array.isArray(gpu.displays))

  const energy = await service.energy({ limit: 7 })
  assert.equal(typeof energy.available, 'boolean')
  assert.ok(['AC', 'Battery', 'UPS', 'Unknown'].includes(energy.powerSource))
  assert.ok(Array.isArray(energy.processes))
  assert.ok(energy.processes.length <= 7)
  if (energy.processes.some((row) => row.powerImpact !== null)) {
    assert.ok(isDescending(energy.processes, 'powerImpact'))
  }

  const disks = await service.disks()
  assert.ok(Array.isArray(disks) && disks.length > 0, 'a live host has mounted disks')
  for (const disk of disks) {
    assert.equal(typeof disk.mount, 'string')
    assert.ok(Number.isSafeInteger(disk.totalBytes) && disk.totalBytes >= 0)
    assert.ok(isPercent(disk.usedPercent))
  }

  const users = await service.users()
  assert.ok(Array.isArray(users))
  for (const user of users) {
    assert.equal(typeof user.name, 'string')
    assert.equal(typeof user.terminal, 'string')
    assert.ok(user.loginTime === null || typeof user.loginTime === 'string')
  }
})

test('processPage() adds the pre-limit total and summary for /api/processes', async () => {
  const page = await service.processPage({ sort: 'memory', limit: 3 })
  assert.ok(Array.isArray(page.rows))
  assert.ok(page.rows.length <= 3)
  assert.ok(isNumber(page.total) && page.total >= page.rows.length)
  for (const key of ['total', 'running', 'sleeping', 'threads']) {
    assert.ok(Number.isInteger(page.summary[key]) && page.summary[key] >= 0, `summary.${key}`)
  }
})

/* ------------------------------------------------------------------------- */
/* Lifecycle: timers must stop and no rejection may escape                   */
/* ------------------------------------------------------------------------- */

test('dispose() unref()s the sampling timer and clears it; no unhandled rejection', () => {
  // The child intercepts `setInterval` so it can inspect the exact timer the
  // service owns (Node's public process APIs omit unref()ed timers).
  const script = `
let unhandled = 0
process.on('unhandledRejection', () => { unhandled += 1 })
const intervals = []
const realSetInterval = globalThis.setInterval
globalThis.setInterval = function patchedSetInterval(...args) {
  const timer = realSetInterval(...args)
  intervals.push(timer)
  return timer
}
const { createSystemInfoService } = await import(${JSON.stringify(pathToFileURL(path.join(PATHS.srcHost, 'service.js')).href)})
const service = createSystemInfoService({}, { sampleMs: 250, energySampleMs: 1000, maxProcesses: 20 })
if (intervals.length !== 1) throw new Error('expected exactly one sampling interval, got ' + intervals.length)
const interval = intervals[0]
if (typeof interval.hasRef === 'function' && interval.hasRef()) throw new Error('sampling interval must be unref()ed')
await service.processes({ limit: 1 })
if (interval._destroyed === true) throw new Error('sampling interval stopped before dispose()')
service.dispose()
service.dispose()
if (interval._destroyed !== true) throw new Error('dispose() left the sampling interval active')
await new Promise((resolve) => setTimeout(resolve, 60))
if (unhandled !== 0) throw new Error('unhandled rejections: ' + unhandled)
console.log(JSON.stringify({ ok: true, unhandled, destroyed: interval._destroyed }))
process.exit(0)
`
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8',
    timeout: 40_000,
    cwd: PATHS.root,
  })
  assert.equal(result.status, 0, `dispose probe failed: ${result.stderr || result.stdout}`)
  const output = JSON.parse(result.stdout.trim().split('\n').pop())
  assert.equal(output.ok, true)
  assert.equal(output.unhandled, 0)
})
