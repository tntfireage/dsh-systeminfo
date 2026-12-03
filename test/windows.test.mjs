/**
 * Unit tests for the Windows collectors (`src/host/platform/windows.js`) and
 * the Windows command resolution helpers in `src/host/util.js`.
 *
 * The collector tests run on any host: PowerShell and the optional commands are
 * injected, so the CIM bundle, `Get-Process` table, `quser` and `nvidia-smi`
 * outputs are fixtures rather than real commands. This is the only way to test
 * the Windows paths from macOS CI (and the parser tests double as the contract
 * for what the PowerShell scripts must emit).
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'

import {
  buildWindowsBattery,
  createWindowsCollectors,
  estimateProcessPower,
  parseNvidiaSmi,
  parseQuserOutput,
  parseWindowsBundleJson,
  parseWindowsDisks,
  parseWindowsProcessJson,
} from '../src/host/platform/windows.js'
import { resolveCommand, windowsSearchDirectories } from '../src/host/util.js'
import { validateProcessRow } from './helpers.mjs'

const MIB = 1024 * 1024
const GIB = 1024 * 1024 * 1024

/** CIM bundle fixture: one 16-thread CPU, 16 GiB RAM, one dGPU, two drives, a battery. */
const BUNDLE = {
  computerSystem: {
    Manufacturer: 'Dell Inc.',
    Model: 'XPS 15 9530',
    SystemFamily: 'XPS',
    UserName: 'DESKTOP-ABC\\alice',
  },
  processors: [
    { Name: 'Intel(R) Core(TM) i7-13700H', NumberOfCores: 8, NumberOfLogicalProcessors: 16 },
  ],
  operatingSystem: {
    TotalVisibleMemorySize: 16 * 1024 * 1024,
    FreePhysicalMemory: 8 * 1024 * 1024,
    SizeStoredInPagingFiles: 4 * 1024 * 1024,
    FreeSpaceInPagingFiles: 3 * 1024 * 1024,
  },
  videoControllers: [{ Name: 'NVIDIA GeForce RTX 4060 Laptop GPU', AdapterRAM: 8 * GIB }],
  logicalDisks: [
    {
      DeviceID: 'C:',
      VolumeName: 'OS',
      Size: 500 * GIB,
      FreeSpace: 200 * GIB,
      FileSystem: 'NTFS',
      DriveType: 3,
    },
    {
      DeviceID: 'D:',
      VolumeName: 'DATA',
      Size: 100 * GIB,
      FreeSpace: 0,
      FileSystem: 'NTFS',
      DriveType: 2,
    },
    { DeviceID: 'Z:', Size: 0, FreeSpace: 0, FileSystem: '', DriveType: 4 },
  ],
  battery: [{ EstimatedChargeRemaining: 80, BatteryStatus: 2, EstimatedRunTime: 95 }],
  batteryStatus: [{ DischargeRate: 12_000, ChargeRate: 0, PowerOnline: false }],
}

/** `quser` fixture, with the current session marked `>`. */
const QUSER = [
  ' USERNAME              SESSIONNAME        ID  STATE   IDLE TIME  LOGON TIME',
  '>alice                 console             1  Active      2:15  11/10/2026 9:23 AM',
  ' bob                  rdp-tcp#0           2  Disc           .  11/09/2026 18:02',
  ' USERNAME              SESSIONNAME        ID  STATE   IDLE TIME  LOGON TIME',
].join('\r\n')

/**
 * Build an injected collector harness.
 *
 * @param {{ bundle?: unknown, bundleText?: string, processTable?: (call: number) => unknown,
 *   quser?: string | Error, nvidia?: string | Error, failSystem?: boolean, failProcess?: boolean }} [options]
 */
function makeHarness(options = {}) {
  let systemCalls = 0
  let processCalls = 0
  const commands = []
  const runPowerShell = async (script) => {
    if (script.includes('dsh-systeminfo: system')) {
      systemCalls += 1
      if (options.failSystem === true) throw new Error('spawn powershell.exe ENOENT')
      if (typeof options.bundleText === 'string') return options.bundleText
      return JSON.stringify(options.bundle ?? BUNDLE)
    }
    if (script.includes('dsh-systeminfo: processes')) {
      processCalls += 1
      if (options.failProcess === true) throw new Error('Get-Process failed')
      const table =
        typeof options.processTable === 'function'
          ? options.processTable(processCalls)
          : {
              rows: [
                {
                  Id: 100,
                  Name: 'chrome',
                  CPU: processCalls === 1 ? 10 : 10.05,
                  WorkingSet64: 512 * MIB,
                  VirtualMemorySize64: 2048 * MIB,
                  User: 'DESKTOP-ABC\\alice',
                  Threads: 20,
                },
                {
                  Id: 4,
                  Name: 'System',
                  CPU: 1,
                  WorkingSet64: 1 * MIB,
                  VirtualMemorySize64: 1 * MIB,
                  User: null,
                  Threads: 100,
                },
              ],
            }
      return JSON.stringify(table)
    }
    throw new Error(`unexpected PowerShell script: ${script.slice(0, 40)}`)
  }
  const runCommand = async (command, args) => {
    commands.push({ command, args })
    if (command === 'quser') {
      if (options.quser instanceof Error) throw options.quser
      return options.quser ?? QUSER
    }
    if (command === 'nvidia-smi') {
      if (options.nvidia instanceof Error) throw options.nvidia
      return options.nvidia ?? 'NVIDIA GeForce RTX 4060 Laptop GPU, 55, 4096, 8192, 61'
    }
    throw new Error(`spawn ${command} ENOENT`)
  }
  return {
    collectors: createWindowsCollectors({ runPowerShell, runCommand }),
    calls: () => ({ systemCalls, processCalls, commands }),
  }
}

/* ------------------------------------------------------------------------- */
/* Parsers                                                                   */
/* ------------------------------------------------------------------------- */

test('parseWindowsBundleJson accepts a BOM, a single object and missing members', () => {
  const bundle = parseWindowsBundleJson(`\uFEFF${JSON.stringify(BUNDLE)}`)
  assert.equal(bundle.computerSystem.Model, 'XPS 15 9530')
  assert.equal(bundle.processors.length, 1)
  assert.equal(bundle.logicalDisks.length, 3)

  const sparse = parseWindowsBundleJson('{"videoControllers":{"Name":"Intel UHD"}}')
  assert.equal(sparse.videoControllers.length, 1)
  assert.deepEqual(sparse.processors, [])
  assert.equal(sparse.computerSystem, null)
  assert.deepEqual(parseWindowsBundleJson(''), {
    computerSystem: null,
    processors: [],
    operatingSystem: null,
    videoControllers: [],
    logicalDisks: [],
    battery: [],
    batteryStatus: [],
  })
})

test('parseWindowsBundleJson rejects malformed or non-object JSON', () => {
  assert.throws(() => parseWindowsBundleJson('not json'), /CIM bundle returned malformed JSON/)
  assert.throws(() => parseWindowsBundleJson('42'), /non-object JSON document/)
  assert.throws(() => parseWindowsBundleJson('null'), /non-object JSON document/)
})

test('parseWindowsProcessJson maps Get-Process rows and skips entries without an id', () => {
  const rows = parseWindowsProcessJson(
    JSON.stringify({
      rows: [
        { Id: 100, Name: 'chrome', CPU: 12.5, WorkingSet64: 123, VirtualMemorySize64: 456, User: 'alice', Threads: 20 },
        { Id: 'oops', Name: 'broken' },
        { Name: 'no-id' },
        { Id: 0, Name: 'System Idle Process', CPU: 0, Threads: 1 },
      ],
    }),
  )
  assert.equal(rows.length, 2)
  assert.deepEqual(rows[0], {
    pid: 100,
    name: 'chrome',
    cpuSeconds: 12.5,
    rssBytes: 123,
    vsizeBytes: 456,
    user: 'alice',
    threads: 20,
  })
  assert.equal(rows[1].pid, 0)
  assert.equal(rows[1].cpuSeconds, 0)
  assert.equal(rows[1].user, null)
})

test('parseWindowsProcessJson handles a bare array and a single object', () => {
  assert.equal(parseWindowsProcessJson(JSON.stringify([{ Id: 1, Name: 'a' }])).length, 1)
  assert.equal(parseWindowsProcessJson(JSON.stringify({ Id: 2, Name: 'b' })).length, 1)
  assert.deepEqual(parseWindowsProcessJson('{}'), [])
})

test('estimateProcessPower distributes an assumed package power over CPU shares', () => {
  const sample = {
    rows: [
      { pid: 1, name: 'a', command: 'a', user: 'alice', cpuPercent: 50, rssBytes: 10 },
      { pid: 2, name: 'b', command: 'b', user: 'alice', cpuPercent: 50, rssBytes: 20 },
      { pid: 3, name: 'c', command: 'c', user: 'alice', cpuPercent: 0, rssBytes: 30 },
    ],
  }
  const rows = estimateProcessPower(sample)
  assert.equal(rows.length, 2)
  assert.equal(rows.every((row) => row.powerEstimated === true), true)
  assert.equal(rows[0].powerImpact, rows[1].powerImpact)
  // 50% of one core on a many-core host is mostly idle: 4 W idle + a small
  // fraction of the 41 W range, split evenly between the two processes.
  const total = rows.reduce((sum, row) => sum + row.powerImpact, 0)
  assert.ok(total > 4 && total < 45.01)
  assert.ok(rows[0].powerImpact < 25)
  assert.deepEqual(estimateProcessPower({ rows: [] }), [])
  assert.deepEqual(estimateProcessPower(null), [])
  assert.deepEqual(estimateProcessPower({ rows: [{ pid: 1, cpuPercent: null }] }), [])
})

test('parseNvidiaSmi parses CSV rows and ignores blanks', () => {
  const devices = parseNvidiaSmi('RTX 4060, 55, 4096, 8192, 61\n\nRTX 4050, [N/A], [N/A], [N/A], 48\n')
  assert.equal(devices.length, 2)
  assert.equal(devices[0].name, 'RTX 4060')
  assert.equal(devices[0].utilizationPercent, 55)
  assert.equal(devices[0].memoryUsedBytes, 4096 * MIB)
  assert.equal(devices[0].memoryTotalBytes, 8192 * MIB)
  assert.equal(devices[0].temperatureC, 61)
  assert.equal(devices[1].utilizationPercent, null)
  assert.deepEqual(parseNvidiaSmi(null), [])
})

test('parseWindowsDisks builds contract rows and excludes empty drives', () => {
  const disks = parseWindowsDisks(BUNDLE.logicalDisks)
  assert.equal(disks.length, 2)
  assert.equal(disks[0].mount, 'C:\\')
  assert.equal(disks[0].totalBytes, 500 * GIB)
  assert.equal(disks[0].freeBytes, 200 * GIB)
  assert.equal(disks[0].usedBytes, 300 * GIB)
  assert.equal(disks[0].usedPercent, 60)
  assert.equal(disks[0].removable, false)
  assert.equal(disks[0].internal, true)
  assert.equal(disks[1].mount, 'D:\\')
  assert.equal(disks[1].freeBytes, 0)
  assert.equal(disks[1].removable, true)
  assert.equal(disks[1].internal, null)
})

test('buildWindowsBattery distinguishes charging, discharging and no battery', () => {
  const discharging = buildWindowsBattery({
    battery: [{ EstimatedChargeRemaining: 80, BatteryStatus: 2, EstimatedRunTime: 95 }],
    batteryStatus: [{ DischargeRate: 12_000, PowerOnline: false }],
  })
  assert.equal(discharging.available, true)
  assert.equal(discharging.powerSource, 'Battery')
  assert.equal(discharging.charging, false)
  assert.equal(discharging.batteryPercent, 80)
  assert.equal(discharging.timeRemainingMin, 95)
  assert.equal(discharging.batteryWatts, 12)
  assert.equal(discharging.systemPowerWatts, 12)

  const charging = buildWindowsBattery({
    battery: [{ EstimatedChargeRemaining: 40, BatteryStatus: 6, EstimatedRunTime: 71582788 }],
    batteryStatus: [{ ChargeRate: 30_000, PowerOnline: true }],
  })
  assert.equal(charging.powerSource, 'AC')
  assert.equal(charging.charging, true)
  assert.equal(charging.timeRemainingMin, null)
  assert.equal(charging.batteryWatts, null)

  const desktop = buildWindowsBattery({ battery: [], batteryStatus: [{ PowerOnline: true }] })
  assert.equal(desktop.available, false)
  assert.equal(desktop.powerSource, 'AC')
  assert.equal(desktop.source, 'win-cim')
})

test('parseQuserOutput parses active/disconnected sessions and skips the header', () => {
  const users = parseQuserOutput(QUSER)
  assert.equal(users.length, 2)
  assert.equal(users[0].name, 'alice')
  assert.equal(users[0].terminal, 'console')
  assert.equal(users[0].idle, '2:15')
  assert.match(users[0].loginTime ?? '', /^2026-11-10T/)
  assert.equal(users[1].name, 'bob')
  assert.equal(users[1].terminal, 'rdp-tcp#0')
  assert.equal(users[1].idle, '.')
  assert.match(users[1].loginTime ?? '', /^2026-11-09T/)
  assert.deepEqual(parseQuserOutput(''), [])
})

test('parseQuserOutput accepts localized session states', () => {
  const users = parseQuserOutput('alice   console   2  Aktiv   none  11/10/2026 9:23 AM')
  assert.equal(users.length, 1)
  assert.equal(users[0].name, 'alice')
  assert.equal(users[0].terminal, 'console')
})

test('parseQuserOutput tolerates a missing session name column', () => {
  const users = parseQuserOutput('alice   1  Active      none  11/10/2026 9:23 AM')
  assert.equal(users.length, 1)
  assert.equal(users[0].name, 'alice')
  assert.equal(users[0].terminal, 'console')
})

/* ------------------------------------------------------------------------- */
/* Collector behaviour with injected commands                                */
/* ------------------------------------------------------------------------- */

test('collectHost reads the CIM model, physical cores and logical count', async () => {
  const { collectors } = makeHarness()
  const errors = []
  const host = await collectors.collectHost(errors)
  assert.equal(host.model, 'XPS 15 9530')
  assert.equal(host.modelIdentifier, 'Dell Inc. XPS 15 9530')
  assert.equal(host.cpuModel, 'Intel(R) Core(TM) i7-13700H')
  assert.equal(host.cpuCount, os.cpus().length)
  assert.equal(host.physicalCpuCount, 8)
  assert.deepEqual(errors, [])
  collectors.dispose()
})

test('collectMemory reports CIM memory and page file', async () => {
  const { collectors } = makeHarness()
  const memory = await collectors.collectMemory([])
  assert.equal(memory.totalBytes, 16 * GIB)
  assert.equal(memory.usedBytes, 8 * GIB)
  assert.equal(memory.freeBytes, 8 * GIB)
  assert.equal(memory.usedPercent, 50)
  assert.equal(memory.swapTotalBytes, 4 * GIB)
  assert.equal(memory.swapUsedBytes, 1 * GIB)
  assert.equal(memory.source, 'win-cim')
  collectors.dispose()
})

test('collectCpu returns the os.cpus snapshot with an explicit Windows source', async () => {
  const { collectors } = makeHarness()
  const cpu = await collectors.collectCpu([])
  assert.equal(cpu.source, 'os.cpus')
  assert.equal(cpu.temperatureC, null)
  assert.equal(cpu.perCore.length, os.cpus().length)
  // Windows has no load average; the meter reuses the measured CPU share.
  assert.equal(cpu.loadAvg, null)
  assert.equal(cpu.loadPercent, cpu.usagePercent)
  collectors.dispose()
})

test('collectProcesses derives CPU percent from the Get-Process CPU delta', async () => {
  const { collectors, calls } = makeHarness()
  const errors = []
  const processes = await collectors.collectProcesses(errors)
  assert.equal(processes.rows.length, 2)
  assert.equal(processes.running, 1)
  assert.equal(processes.sleeping, 1)

  const chrome = processes.rows.find((row) => row.pid === 100)
  const system = processes.rows.find((row) => row.pid === 4)
  assert.ok(chrome.cpuPercent > 0)
  assert.equal(chrome.state, 'Running')
  assert.equal(chrome.user, 'DESKTOP-ABC\\alice')
  assert.equal(chrome.name, 'chrome')
  assert.equal(chrome.ppid, null)
  assert.equal(system.cpuPercent, 0)
  assert.equal(system.user, 'unknown')
  assert.equal(system.state, 'Sleeping')

  const contractErrors = []
  processes.rows.forEach((row, index) => validateProcessRow(row, `processes[${index}]`, contractErrors))
  assert.deepEqual(contractErrors, [])
  // First call samples twice (cold delta), and the second sample must reuse the
  // process cache — one snapshot never spends two PowerShell starts.
  assert.equal(calls().processCalls, 2)
  await collectors.collectPower([])
  assert.equal(calls().processCalls, 2)
  collectors.dispose()
})

test('collectPower exposes estimated per-process power and thread totals', async () => {
  const { collectors } = makeHarness()
  const power = await collectors.collectPower([])
  assert.ok(power.rows.length >= 1)
  const chrome = power.rows.find((row) => row.pid === 100)
  assert.ok(chrome.powerImpact > 0)
  assert.equal(chrome.powerEstimated, true)
  assert.equal(chrome.threads, 20)
  assert.equal(power.summary.threads, 120)
  collectors.dispose()
})

test('collectGpu pairs video controllers with nvidia-smi rows', async () => {
  const { collectors } = makeHarness()
  const errors = []
  const gpu = await collectors.collectGpu(errors)
  assert.equal(gpu.available, true)
  assert.equal(gpu.devices.length, 1)
  assert.equal(gpu.devices[0].name, 'NVIDIA GeForce RTX 4060 Laptop GPU')
  assert.equal(gpu.devices[0].utilizationPercent, 55)
  assert.equal(gpu.devices[0].memoryTotalBytes, 8 * GIB)
  assert.equal(gpu.devices[0].temperatureC, 61)
  assert.equal(gpu.devices[0].source, 'nvidia-smi')
  assert.equal(gpu.utilizationPercent, 55)
  assert.deepEqual(errors, [])
  collectors.dispose()
})

test('collectGpu degrades to CIM data when nvidia-smi is missing', async () => {
  const { collectors } = makeHarness({ nvidia: new Error('spawn nvidia-smi ENOENT') })
  const errors = []
  const gpu = await collectors.collectGpu(errors)
  assert.equal(gpu.available, true)
  assert.equal(gpu.devices.length, 1)
  assert.equal(gpu.devices[0].source, 'win-cim')
  assert.equal(gpu.devices[0].utilizationPercent, null)
  assert.deepEqual(errors, [])
  collectors.dispose()
})

test('collectDisks returns the fixed/removable drives', async () => {
  const { collectors } = makeHarness()
  const disks = await collectors.collectDisks([])
  assert.deepEqual(
    disks.map((disk) => disk.mount),
    ['C:\\', 'D:\\'],
  )
  collectors.dispose()
})

test('collectBattery returns AC, charge and discharge data', async () => {
  const { collectors } = makeHarness()
  const battery = await collectors.collectBattery([])
  assert.equal(battery.available, true)
  assert.equal(battery.powerSource, 'Battery')
  assert.equal(battery.batteryPercent, 80)
  assert.equal(battery.systemPowerWatts, 12)
  collectors.dispose()
})

test('collectUsers uses quser and falls back to the console user', async () => {
  const fromQuser = makeHarness()
  const users = await fromQuser.collectors.collectUsers([])
  assert.equal(users.length, 2)
  assert.equal(users[0].name, 'alice')
  fromQuser.collectors.dispose()

  const noQuser = makeHarness({ quser: new Error('spawn quser ENOENT') })
  const fallback = await noQuser.collectors.collectUsers([])
  assert.equal(fallback.length, 1)
  assert.equal(fallback[0].name, 'alice')
  assert.equal(fallback[0].terminal, 'console')
  noQuser.collectors.dispose()
})

/* ------------------------------------------------------------------------- */
/* Failure handling                                                          */
/* ------------------------------------------------------------------------- */

test('a failed CIM bundle degrades every collector and reports one error', async () => {
  const { collectors } = makeHarness({ failSystem: true, nvidia: new Error('spawn nvidia-smi ENOENT') })
  const errors = []
  const host = await collectors.collectHost(errors)
  const memory = await collectors.collectMemory(errors)
  const disks = await collectors.collectDisks(errors)
  const gpu = await collectors.collectGpu(errors)
  assert.equal(host.model, null)
  assert.equal(memory.source !== 'win-cim', true)
  assert.deepEqual(disks, [])
  assert.equal(gpu.available, false)
  assert.equal(errors.length, 1)
  assert.equal(errors[0].source, 'Get-CimInstance')
  collectors.dispose()
})

test('a failed process command reports once and yields empty rows', async () => {
  const { collectors } = makeHarness({ failProcess: true })
  const errors = []
  const processes = await collectors.collectProcesses(errors)
  const power = await collectors.collectPower(errors)
  assert.deepEqual(processes.rows, [])
  assert.equal(processes.running, 0)
  assert.deepEqual(power.rows, [])
  assert.equal(power.summary.threads, 0)
  assert.equal(errors.length, 1)
  assert.equal(errors[0].source, 'Get-Process')
  collectors.dispose()
})

test('dispose clears cached samples so the next collect re-runs the commands', async () => {
  const { collectors, calls } = makeHarness()
  await collectors.collectHost([])
  const afterFirst = calls().systemCalls
  collectors.dispose()
  await collectors.collectHost([])
  assert.equal(calls().systemCalls, afterFirst + 1)
  collectors.dispose()
})

/* ------------------------------------------------------------------------- */
/* Windows command resolution (pure helpers)                                 */
/* ------------------------------------------------------------------------- */

test('windowsSearchDirectories derives System32, PowerShell and NVIDIA paths from the environment', () => {
  const dirs = windowsSearchDirectories({
    SystemRoot: 'D:\\Windows',
    ProgramFiles: 'D:\\Program Files',
    'ProgramFiles(x86)': 'D:\\Program Files (x86)',
  })
  assert.equal(dirs[0], 'D:\\Windows\\System32')
  assert.ok(dirs.includes('D:\\Windows\\System32\\WindowsPowerShell\\v1.0'))
  assert.ok(dirs.includes('D:\\Program Files\\NVIDIA Corporation\\NVSMI'))
  assert.ok(dirs.includes('D:\\Program Files (x86)\\NVIDIA Corporation\\NVSMI'))

  const defaults = windowsSearchDirectories({})
  assert.equal(defaults[0], 'C:\\Windows\\System32')
})

test('resolveCommand leaves absolute paths untouched on every platform', () => {
  assert.equal(resolveCommand('/bin/ls'), '/bin/ls')
  assert.equal(resolveCommand('C:\\Windows\\System32\\whoami.exe'), 'C:\\Windows\\System32\\whoami.exe')
  assert.equal(resolveCommand('..\\bin\\x'), '..\\bin\\x')
})