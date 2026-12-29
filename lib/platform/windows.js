/**
 * Windows collectors.
 *
 * There is no procfs / `ps` / `top` on Windows, so this module uses two kinds of
 * source:
 *
 * - **CIM/WMI through PowerShell** for the slowly-changing facts — machine
 *   model, memory/page file, video controllers, logical disks, battery and the
 *   console session. One script bundles all of them into a single JSON document
 *   (cached 5 s), so a snapshot costs one PowerShell start-up instead of seven.
 * - **`Get-Process`** for the process table, sampled on every snapshot. CPU is
 *   derived from the cumulative per-process processor time (`CPU`, seconds)
 *   between two samples, which is the Windows equivalent of `ps`'s `%cpu`.
 *
 * Optional probes (`nvidia-smi`, `quser`) are best-effort: their absence is not
 * an error and never blocks a snapshot.
 *
 * Per-process energy is **not measurable** through the documented CIM APIs. The
 * energy ranking on Windows is an explicit estimate: the sampled process CPU
 * shares are distributed over an assumed CPU package power (see
 * {@link estimateProcessPower}). Rows carry `powerEstimated: true` so consumers
 * can tell the estimate from macOS's measured `top` POWER value.
 */

import os from 'node:os'

import {
  createCache,
  errorMessage,
  execCommand,
  fromCache,
  round,
  sleep,
} from '../util.js'
import {
  basicHostInfo,
  basicMemorySnapshot,
  createOsCpuSampler,
  emptyGpuSnapshot,
  unavailableEnergy,
} from './generic.js'

/** PowerShell used for the CIM bundle and the process table. */
const POWERSHELL = 'powershell.exe'
/** Argument prefix shared by every PowerShell invocation. */
const POWERSHELL_ARGS = ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command']

/** Cache windows (ms). */
const CACHE_TTL = {
  bundle: 5000,
  processes: 1200,
  users: 5000,
  nvidia: 5000,
}

/** Command timeouts (ms). PowerShell start-up plus a cold WMI query is slow. */
const TIMEOUT = {
  bundle: 10_000,
  processes: 8000,
  users: 3000,
  nvidia: 2500,
}

/** Window used to prime the first process CPU delta (ms). */
const PROCESS_DELTA_WINDOW_MS = 300

/** Assumed CPU package power used by the per-process energy estimate (W). */
const ESTIMATED_PACKAGE_WATTS = 45
/** Assumed idle package power used by the per-process energy estimate (W). */
const ESTIMATED_IDLE_WATTS = 4

/** `Win32_Battery.BatteryStatus` values that mean "charging". */
const CHARGING_STATUS_CODES = new Set([6, 7, 8, 9, 11])

/** Marker comment that routes a script in tests. */
const SYSTEM_MARKER = 'dsh-systeminfo: system'
const PROCESS_MARKER = 'dsh-systeminfo: processes'

/**
 * One PowerShell script for every slow CIM fact. `[Console]::OutputEncoding` is
 * set explicitly because Windows PowerShell otherwise writes OEM code page
 * text while Node decodes stdout as UTF-8.
 */
const SYSTEM_SCRIPT = [
  `# ${SYSTEM_MARKER}`,
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  "$ErrorActionPreference = 'SilentlyContinue'",
  '$cs = Get-CimInstance -ClassName Win32_ComputerSystem | Select-Object Manufacturer, Model, SystemFamily, UserName',
  '$cpus = @(Get-CimInstance -ClassName Win32_Processor | Select-Object Name, NumberOfCores, NumberOfLogicalProcessors)',
  '$osInfo = Get-CimInstance -ClassName Win32_OperatingSystem | Select-Object TotalVisibleMemorySize, FreePhysicalMemory, TotalVirtualMemorySize, FreeVirtualMemory, SizeStoredInPagingFiles, FreeSpaceInPagingFiles',
  '$video = @(Get-CimInstance -ClassName Win32_VideoController | Select-Object Name, AdapterRAM, DriverVersion)',
  '$disks = @(Get-CimInstance -ClassName Win32_LogicalDisk -Filter "DriveType = 2 OR DriveType = 3" | Select-Object DeviceID, VolumeName, Size, FreeSpace, FileSystem, DriveType)',
  '$battery = @(Get-CimInstance -ClassName Win32_Battery | Select-Object EstimatedChargeRemaining, BatteryStatus, EstimatedRunTime, Name)',
  '$batteryStatus = @(Get-CimInstance -Namespace "root/wmi" -ClassName BatteryStatus | Select-Object DischargeRate, ChargeRate, PowerOnline)',
  '[pscustomobject]@{ computerSystem = $cs; processors = $cpus; operatingSystem = $osInfo; videoControllers = $video; logicalDisks = $disks; battery = $battery; batteryStatus = $batteryStatus } | ConvertTo-Json -Depth 5 -Compress',
].join('\n')

/**
 * One PowerShell script for the process table. `Get-Process` is used instead of
 * `Win32_Process` because it is dramatically faster; `-IncludeUserName` (which
 * needs elevation for other users' processes) is attempted first and silently
 * dropped when the host is not elevated.
 */
const PROCESS_SCRIPT = [
  `# ${PROCESS_MARKER}`,
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  "$ErrorActionPreference = 'SilentlyContinue'",
  'try { $procs = @(Get-Process -IncludeUserName -ErrorAction Stop) } catch { $procs = @(Get-Process) }',
  '$rows = @()',
  'foreach ($p in $procs) {',
  '  $user = $null',
  '  try { $user = $p.UserName } catch { }',
  '  $cpu = $null',
  '  try { $cpu = $p.CPU } catch { }',
  '  $workingSet = 0',
  '  try { $workingSet = $p.WorkingSet64 } catch { }',
  '  $virtual = 0',
  '  try { $virtual = $p.VirtualMemorySize64 } catch { }',
  '  $threads = 0',
  '  try { $threads = $p.Threads.Count } catch { }',
  '  $rows += [pscustomobject]@{ Id = $p.Id; Name = $p.ProcessName; CPU = $cpu; WorkingSet64 = $workingSet; VirtualMemorySize64 = $virtual; User = $user; Threads = $threads }',
  '}',
  '[pscustomobject]@{ rows = @($rows) } | ConvertTo-Json -Depth 3 -Compress',
].join('\n')

/**
 * Create the Windows collector set.
 *
 * @param {{
 *   maxProcesses?: number,
 *   runPowerShell?: (script: string, options: { timeout: number }) => Promise<string>,
 *   runCommand?: (command: string, args: string[], options: { timeout?: number }) => Promise<string>,
 *   bundleCacheMs?: number,
 *   processCacheMs?: number,
 * }} [options] collector options. The two runners are injection points for
 *   tests; production callers omit them.
 * @returns {Record<string, unknown>} Windows collector object.
 */
export function createWindowsCollectors(options = {}) {
  void options.maxProcesses
  const cache = createCache()
  const cpuSampler = createOsCpuSampler()
  const bundleTtl = numberOption(options.bundleCacheMs, CACHE_TTL.bundle, 0, 60_000)
  const processTtl = numberOption(options.processCacheMs, CACHE_TTL.processes, 0, 60_000)
  const runPowerShell =
    typeof options.runPowerShell === 'function'
      ? options.runPowerShell
      : (script, commandOptions) =>
          execCommand(POWERSHELL, [...POWERSHELL_ARGS, script], {
            timeout: commandOptions?.timeout ?? TIMEOUT.bundle,
          })
  const runCommand =
    typeof options.runCommand === 'function'
      ? options.runCommand
      : (command, args, commandOptions) => execCommand(command, args, commandOptions)

  /** Last successful process sample, used to turn cumulative CPU seconds into %. */
  let processState = { at: 0, byPid: new Map() }
  /** A failed CIM bundle short-circuits retries for a few seconds. */
  let bundleFailure = null

  /**
   * Load the cached CIM bundle. Returns null (after reporting once per failure)
   * instead of throwing, so every collector degrades to its `node:os` fallback.
   *
   * @param {Array<{ source: string, message: string }>} errors error sink.
   * @returns {Promise<Record<string, unknown> | null>}
   */
  async function readBundle(errors) {
    if (bundleFailure !== null && Date.now() - bundleFailure.at < 10_000) return null
    try {
      const bundle = await cache.get('win-bundle', bundleTtl, async () =>
        parseWindowsBundleJson(await runPowerShell(SYSTEM_SCRIPT, { timeout: TIMEOUT.bundle })),
      )
      bundleFailure = null
      return bundle
    } catch (error) {
      bundleFailure = { at: Date.now(), message: errorMessage(error) }
      pushError(errors, 'Get-CimInstance', bundleFailure.message)
      return null
    }
  }

  /**
   * Load (or join the in-flight load of) the process table. A failed command is
   * reported once and yields an empty sample; the next snapshot retries.
   *
   * @param {Array<{ source: string, message: string }>} errors error sink.
   * @returns {Promise<{ rows: Array<Record<string, unknown>>, running: number,
   *   sleeping: number, threads: number, totalCpuPercent: number }>}
   */
  async function readProcessSample(errors) {
    try {
      return await cache.get('win-processes', processTtl, loadProcessSample)
    } catch (error) {
      pushError(errors, 'Get-Process', errorMessage(error))
      return EMPTY_PROCESS_SAMPLE
    }
  }

  /**
   * Sample `Get-Process` twice on the first call so the very first snapshot has
   * a real CPU delta instead of 0%. Later calls sample once against the previous
   * sample (~1.2 s cache, matching the default 2 s refresh).
   *
   * @returns {Promise<Record<string, unknown>>} normalized process sample.
   */
  async function loadProcessSample() {
    const first = parseWindowsProcessJson(await runPowerShell(PROCESS_SCRIPT, { timeout: TIMEOUT.processes }))
    const firstAt = Date.now()
    let baseline
    let current = first
    let currentAt = firstAt
    if (processState.at === 0) {
      await sleep(PROCESS_DELTA_WINDOW_MS)
      current = parseWindowsProcessJson(await runPowerShell(PROCESS_SCRIPT, { timeout: TIMEOUT.processes }))
      currentAt = Date.now()
      baseline = toCpuMap(first)
    } else {
      baseline = processState.byPid
    }
    // CPU time is cumulative, so the rate must be measured over the real gap
    // between the two samples. On the first call that gap includes the second
    // `Get-Process` invocation, not just the 300 ms sleep.
    const elapsedMs = Math.max(1, currentAt - (processState.at || firstAt))
    const totalBytes = os.totalmem()
    const cpuCount = Math.max(1, os.cpus().length)
    let threads = 0
    let running = 0
    let totalCpuPercent = 0
    const rows = []
    for (const process of current) {
      const previous = baseline.get(process.pid)
      let cpuPercent = 0
      if (previous !== undefined && typeof process.cpuSeconds === 'number') {
        const deltaSeconds = Math.max(0, process.cpuSeconds - previous.cpuSeconds)
        cpuPercent = round(Math.min(deltaSeconds / (elapsedMs / 1000), cpuCount * 100) * 100)
      }
      if (cpuPercent !== null && cpuPercent > 0) {
        running += 1
        totalCpuPercent += cpuPercent
      }
      if (typeof process.threads === 'number') threads += process.threads
      rows.push({
        pid: process.pid,
        ppid: null,
        user: process.user ?? 'unknown',
        command: process.name ?? `pid ${process.pid}`,
        name: process.name ?? `pid ${process.pid}`,
        cpuPercent: cpuPercent ?? 0,
        memoryPercent:
          totalBytes > 0 && typeof process.rssBytes === 'number' ? round((process.rssBytes / totalBytes) * 100) : 0,
        rssBytes: process.rssBytes ?? 0,
        vsizeBytes: process.vsizeBytes ?? null,
        powerImpact: null,
        threads: process.threads ?? null,
        state: cpuPercent !== null && cpuPercent > 0 ? 'Running' : 'Sleeping',
        elapsed: null,
        diskReadBytes: null,
        diskWriteBytes: null,
      })
    }
    processState = {
      at: currentAt,
      byPid: toCpuMap(current),
    }
    return {
      rows,
      running,
      sleeping: rows.length - running,
      threads,
      totalCpuPercent: round(totalCpuPercent),
    }
  }

  return {
    name: 'windows',

    /**
     * Host identity: `node:os` plus the CIM machine model and physical core
     * count. `host.model` is the OEM model (e.g. `XPS 15 9530`);
     * `host.modelIdentifier` is `Manufacturer Model`.
     *
     * @param {Array<Record<string, string>>} errors error sink.
     */
    async collectHost(errors) {
      const bundle = await readBundle(errors)
      const host = basicHostInfo()
      if (bundle === null) return host
      const system = objectOrNull(bundle.computerSystem)
      if (system !== null) {
        host.model = stringOrNull(system.Model) ?? stringOrNull(system.SystemFamily)
        host.modelIdentifier =
          [stringOrNull(system.Manufacturer), stringOrNull(system.Model)].filter(Boolean).join(' ') || null
      }
      const processors = arrayOf(bundle.processors)
      if (processors.length > 0) {
        const first = processors[0]
        host.cpuModel = stringOrNull(first.Name) ?? host.cpuModel
        // Keep host.cpuCount from `os.cpus()` so it always equals the length of
        // cpu.perCore (the contract requires the two to agree); CIM only adds
        // the physical-core count, which node:os cannot report.
        const physical = processors.reduce((sum, processor) => sum + (numeric(processor.NumberOfCores) ?? 0), 0)
        host.physicalCpuCount = physical > 0 ? physical : null
      }
      return host
    },

    /**
     * Per-core and aggregate CPU from `os.cpus()` deltas. Windows has no
     * unprivileged temperature source in this plugin, so `temperatureC` is null.
     *
     * @param {Array<Record<string, string>>} errors
     */
    async collectCpu(errors) {
      void errors
      const snapshot = await cpuSampler.sample()
      // Windows has no load-average counter (`os.loadavg()` is always [0,0,0]),
      // so do not show a fabricated 0.00 load. The load meter falls back to the
      // measured CPU utilization, and the UI labels that explicitly.
      return {
        ...snapshot,
        loadAvg: null,
        loadPercent: round(snapshot.usagePercent),
        temperatureC: null,
        source: 'os.cpus',
      }
    },

    /**
     * Memory from `Win32_OperatingSystem` (visible/free physical KB) plus the
     * page file (`SizeStoredInPagingFiles` / `FreeSpaceInPagingFiles`, KB).
     *
     * @param {Array<Record<string, string>>} errors
     */
    async collectMemory(errors) {
      const bundle = await readBundle(errors)
      if (bundle === null) return basicMemorySnapshot()
      const info = objectOrNull(bundle.operatingSystem)
      if (info === null) return basicMemorySnapshot()
      const totalKb = numeric(info.TotalVisibleMemorySize)
      const freeKb = numeric(info.FreePhysicalMemory)
      const totalBytes = totalKb !== null && totalKb > 0 ? totalKb * 1024 : os.totalmem()
      const freeBytes = freeKb !== null ? Math.min(totalBytes, Math.max(0, freeKb * 1024)) : os.freemem()
      const usedBytes = Math.max(0, totalBytes - freeBytes)
      const swapTotalBytes = kilobytesToBytes(numeric(info.SizeStoredInPagingFiles))
      const swapFreeBytes = kilobytesToBytes(numeric(info.FreeSpaceInPagingFiles))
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
        swapTotalBytes,
        swapUsedBytes:
          swapTotalBytes !== null && swapFreeBytes !== null ? Math.max(0, swapTotalBytes - swapFreeBytes) : null,
        swapFreeBytes,
        pressurePercent: null,
        source: 'win-cim',
      }
    },

    /**
     * GPU devices from `Win32_VideoController`, enriched with utilization /
     * memory / temperature from `nvidia-smi` when the driver ships it.
     *
     * @param {Array<Record<string, string>>} errors
     */
    async collectGpu(errors) {
      const [bundle, nvidiaText] = await Promise.all([
        readBundle(errors),
        fromCache(cache, 'win-nvidia', CACHE_TTL.nvidia, [], 'nvidia-smi', async () => {
          try {
            return await runCommand(
              'nvidia-smi',
              [
                '--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu',
                '--format=csv,noheader,nounits',
              ],
              { timeout: TIMEOUT.nvidia },
            )
          } catch (error) {
            // A machine without an NVIDIA GPU/driver has no nvidia-smi; that is
            // not an error and must not pollute the snapshot's errors[].
            void error
            return null
          }
        }, null),
      ])
      return buildWindowsGpu(bundle, nvidiaText)
    },

    /** @param {Array<Record<string, string>>} errors */
    async collectProcesses(errors) {
      const sample = await readProcessSample(errors)
      return { rows: sample.rows, running: sample.running, sleeping: sample.sleeping }
    },

    /**
     * Per-process energy estimate: the measured process CPU shares spread over
     * an assumed CPU package power. See {@link estimateProcessPower}.
     *
     * @param {Array<Record<string, string>>} errors
     */
    async collectPower(errors) {
      const sample = await readProcessSample(errors)
      return {
        rows: estimateProcessPower(sample),
        summary: { threads: sample.threads },
      }
    },

    /** No per-process cumulative I/O source in this plugin yet; rows stay `null`. */
    async collectProcDiskIo(errors) {
      void errors
      return { rows: [] }
    },

    /**
     * Battery / mains state from `Win32_Battery` and `root/wmi BatteryStatus`
     * (discharge rate in mW on most laptops). Desktops report
     * `available: false` rather than an error.
     *
     * @param {Array<Record<string, string>>} errors
     */
    async collectBattery(errors) {
      const bundle = await readBundle(errors)
      return buildWindowsBattery(bundle)
    },

    /**
     * Local fixed / removable drives from `Win32_LogicalDisk` (`DriveType` 2/3).
     * Network and optical drives are deliberately excluded.
     *
     * @param {Array<Record<string, string>>} errors
     */
    async collectDisks(errors) {
      const bundle = await readBundle(errors)
      if (bundle === null) return []
      return parseWindowsDisks(bundle.logicalDisks)
    },

    /**
     * Interactive sessions from `quser`, falling back to the CIM console user
     * (`Win32_ComputerSystem.UserName`) when `quser` is unavailable.
     *
     * @param {Array<Record<string, string>>} errors
     */
    async collectUsers(errors) {
      return fromCache(
        cache,
        'win-users',
        CACHE_TTL.users,
        errors,
        'quser',
        async () => {
          try {
            const text = await runCommand('quser', [], { timeout: TIMEOUT.users })
            const users = parseQuserOutput(text)
            if (users.length > 0) return users
          } catch {
            // quser missing or denied: fall through to the console user.
          }
          const bundle = await readBundle([])
          const userName = stringOrNull(objectOrNull(bundle?.computerSystem)?.UserName)
          if (userName === null) return []
          return [
            {
              name: userName.split('\\').pop() ?? userName,
              terminal: 'console',
              loginTime: null,
              idle: null,
              host: null,
            },
          ]
        },
        [],
      )
    },

    dispose() {
      cache.clear()
      processState = { at: 0, byPid: new Map() }
      bundleFailure = null
    },
  }
}

/** Empty sample used when the process command fails. */
const EMPTY_PROCESS_SAMPLE = Object.freeze({
  rows: [],
  running: 0,
  sleeping: 0,
  threads: 0,
  totalCpuPercent: 0,
})

/**
 * Parse the CIM bundle written by {@link SYSTEM_SCRIPT}.
 *
 * @param {string} text PowerShell stdout (UTF-8 JSON, possibly with a BOM).
 * @returns {{
 *   computerSystem: Record<string, unknown> | null,
 *   processors: Array<Record<string, unknown>>,
 *   operatingSystem: Record<string, unknown> | null,
 *   videoControllers: Array<Record<string, unknown>>,
 *   logicalDisks: Array<Record<string, unknown>>,
 *   battery: Array<Record<string, unknown>>,
 *   batteryStatus: Array<Record<string, unknown>>,
 * }}
 */
export function parseWindowsBundleJson(text) {
  const value = parseJsonObject(text, 'CIM bundle')
  return {
    computerSystem: objectOrNull(value.computerSystem),
    processors: arrayOf(value.processors),
    operatingSystem: objectOrNull(value.operatingSystem),
    videoControllers: arrayOf(value.videoControllers),
    logicalDisks: arrayOf(value.logicalDisks),
    battery: arrayOf(value.battery),
    batteryStatus: arrayOf(value.batteryStatus),
  }
}

/**
 * Parse the process table written by {@link PROCESS_SCRIPT}.
 *
 * @param {string} text PowerShell stdout.
 * @returns {Array<{ pid: number, name: string | null, cpuSeconds: number | null,
 *   rssBytes: number | null, vsizeBytes: number | null, user: string | null,
 *   threads: number | null }>}
 */
export function parseWindowsProcessJson(text) {
  const value = parseJsonObject(text, 'process table')
  const list = Array.isArray(value) ? value : Array.isArray(value.rows) ? value.rows : [value]
  const rows = []
  for (const item of list) {
    if (item === null || typeof item !== 'object') continue
    const pid = numeric(/** @type {Record<string, unknown>} */ (item).Id)
    if (pid === null || !Number.isInteger(pid) || pid < 0) continue
    rows.push({
      pid,
      name: stringOrNull(/** @type {Record<string, unknown>} */ (item).Name),
      cpuSeconds: numeric(/** @type {Record<string, unknown>} */ (item).CPU),
      rssBytes: numeric(/** @type {Record<string, unknown>} */ (item).WorkingSet64),
      vsizeBytes: numeric(/** @type {Record<string, unknown>} */ (item).VirtualMemorySize64),
      user: stringOrNull(/** @type {Record<string, unknown>} */ (item).User),
      threads: numeric(/** @type {Record<string, unknown>} */ (item).Threads),
    })
  }
  return rows
}

/**
 * Estimate per-process power from CPU shares.
 *
 * The estimate is intentionally simple and honest: no Windows API exposes
 * per-process energy. The summed process CPU shares (which can exceed 100%
 * because each is relative to one core) are normalized to the machine's logical
 * CPU capacity, scaled between {@link ESTIMATED_IDLE_WATTS} and
 * {@link ESTIMATED_PACKAGE_WATTS}, then split between the active processes in
 * proportion to their CPU share.
 *
 * @param {{ rows?: Array<Record<string, unknown>> }} sample process sample.
 * @returns {Array<Record<string, unknown>>} power rows consumable by
 *   `mergePowerRows`, each carrying `powerEstimated: true`.
 */
export function estimateProcessPower(sample) {
  const rows = Array.isArray(sample?.rows) ? sample.rows : []
  const cpuCount = Math.max(1, os.cpus().length)
  const totalCpuPercent = rows.reduce((sum, row) => sum + Math.max(0, numeric(row.cpuPercent) ?? 0), 0)
  if (totalCpuPercent <= 0) return []
  const loadFraction = Math.min(1, totalCpuPercent / (cpuCount * 100))
  const packageWatts =
    ESTIMATED_IDLE_WATTS + (ESTIMATED_PACKAGE_WATTS - ESTIMATED_IDLE_WATTS) * loadFraction
  const powerRows = []
  for (const row of rows) {
    const cpuPercent = Math.max(0, numeric(row.cpuPercent) ?? 0)
    if (cpuPercent <= 0) continue
    powerRows.push({
      pid: row.pid,
      user: row.user,
      command: row.command,
      name: row.name,
      cpuPercent: row.cpuPercent,
      memoryBytes: row.rssBytes,
      powerImpact: round(packageWatts * (cpuPercent / totalCpuPercent), 2),
      powerEstimated: true,
      threads: row.threads ?? null,
    })
  }
  return powerRows
}

/**
 * Build the GPU snapshot from the CIM video controllers plus optional
 * `nvidia-smi` rows.
 *
 * @param {Record<string, unknown> | null} bundle CIM bundle (null on failure).
 * @param {string | null} nvidiaText raw `nvidia-smi` CSV output.
 * @returns {Record<string, unknown>} GpuSnapshot.
 */
function buildWindowsGpu(bundle, nvidiaText) {
  const controllers = arrayOf(bundle?.videoControllers)
  const nvidia = parseNvidiaSmi(nvidiaText)
  const devices = []
  for (let index = 0; index < controllers.length; index += 1) {
    const controller = controllers[index]
    const gpu = nvidia[index]
    const name = stringOrNull(controller.Name) ?? gpu?.name ?? 'GPU'
    devices.push({
      name,
      coreCount: null,
      utilizationPercent: gpu?.utilizationPercent ?? null,
      rendererUtilizationPercent: null,
      tilerUtilizationPercent: null,
      memoryUsedBytes: gpu?.memoryUsedBytes ?? null,
      memoryAllocatedBytes: null,
      memoryTotalBytes: gpu?.memoryTotalBytes ?? numeric(controller.AdapterRAM),
      temperatureC: gpu?.temperatureC ?? null,
      source: gpu === undefined ? 'win-cim' : 'nvidia-smi',
    })
  }
  if (devices.length === 0) {
    for (const gpu of nvidia) devices.push({ ...gpu, source: 'nvidia-smi' })
  }
  const utilizations = devices.map((device) => device.utilizationPercent).filter((value) => value !== null)
  if (utilizations.length === 0) {
    const empty = emptyGpuSnapshot('win-cim')
    return { ...empty, available: devices.length > 0, devices }
  }
  return {
    available: devices.length > 0,
    utilizationPercent: Math.max(...utilizations),
    devices,
    displays: [],
  }
}

/**
 * Parse `nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu`
 * CSV output (`MiB` / `%` units suppressed by `nounits`).
 *
 * @param {string | null | undefined} text raw stdout.
 * @returns {Array<Record<string, unknown>>} GPU device rows.
 */
export function parseNvidiaSmi(text) {
  if (typeof text !== 'string') return []
  const devices = []
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue
    const [name, utilization, used, total, temperature] = line.split(',').map((part) => part.trim())
    if (name === undefined || name === '') continue
    devices.push({
      name,
      coreCount: null,
      utilizationPercent: numeric(utilization),
      rendererUtilizationPercent: null,
      tilerUtilizationPercent: null,
      memoryUsedBytes: megabytesToBytes(numeric(used)),
      memoryAllocatedBytes: null,
      memoryTotalBytes: megabytesToBytes(numeric(total)),
      temperatureC: numeric(temperature),
      source: 'nvidia-smi',
    })
  }
  return devices
}

/**
 * Parse `Win32_LogicalDisk` rows into contract-shaped disk rows.
 *
 * @param {unknown} logicalDisks raw `logicalDisks` bundle member.
 * @returns {Array<Record<string, unknown>>} disk rows, sorted by mount.
 */
export function parseWindowsDisks(logicalDisks) {
  const rows = []
  for (const disk of arrayOf(logicalDisks)) {
    const device = stringOrNull(disk.DeviceID)
    const totalBytes = numeric(disk.Size)
    if (device === null || totalBytes === null || totalBytes <= 0) continue
    const freeBytes = Math.max(0, Math.min(totalBytes, numeric(disk.FreeSpace) ?? 0))
    const usedBytes = Math.max(0, totalBytes - freeBytes)
    rows.push({
      mount: `${device}\\`,
      device,
      filesystem: stringOrNull(disk.FileSystem) ?? 'NTFS',
      totalBytes,
      usedBytes,
      freeBytes,
      usedPercent: round((usedBytes / totalBytes) * 100),
      removable: numeric(disk.DriveType) === 2,
      internal: numeric(disk.DriveType) === 3 ? true : null,
    })
  }
  rows.sort((left, right) => String(left.mount).localeCompare(String(right.mount)))
  return rows
}

/**
 * Build the battery / mains snapshot from `Win32_Battery` and
 * `root/wmi BatteryStatus`.
 *
 * @param {Record<string, unknown> | null} bundle CIM bundle.
 * @returns {Record<string, unknown>} EnergySnapshot without `processes`.
 */
export function buildWindowsBattery(bundle) {
  const battery = arrayOf(bundle?.battery)[0] ?? null
  const status = arrayOf(bundle?.batteryStatus)[0] ?? null
  if (battery === null) {
    return {
      ...unavailableEnergy('win-cim'),
      powerSource: status?.PowerOnline === true ? 'AC' : 'Unknown',
    }
  }
  const percent = numeric(battery.EstimatedChargeRemaining)
  const code = numeric(battery.BatteryStatus)
  const charging = code !== null ? CHARGING_STATUS_CODES.has(code) : null
  const onAc =
    typeof status?.PowerOnline === 'boolean'
      ? status.PowerOnline
      : charging === true || code === 3
        ? true
        : code === 1
          ? false
          : null
  const dischargeMilliwatts = numeric(status?.DischargeRate)
  const dischargeWatts =
    dischargeMilliwatts === null ? null : round(Math.abs(dischargeMilliwatts) / 1000, 2)
  const estimatedRuntime = numeric(battery.EstimatedRunTime)
  const timeRemainingMin =
    estimatedRuntime !== null && estimatedRuntime > 0 && estimatedRuntime < 100_000 ? estimatedRuntime : null
  return {
    available: true,
    powerSource: onAc === true ? 'AC' : onAc === false ? 'Battery' : 'Unknown',
    batteryPercent: percent,
    charging,
    timeRemainingMin,
    batteryWatts: charging === true ? null : dischargeWatts,
    systemPowerWatts: onAc === false ? dischargeWatts : null,
    systemLoadWatts: null,
    thermalPressure: null,
    source: 'win-cim',
  }
}

/**
 * Parse `quser` output into session rows. The command is localized, so the
 * parser keys off shape (a leading `>` for the current session, a numeric
 * session id) instead of the header text; a line that does not fit is skipped.
 *
 * @param {string} text `quser` stdout.
 * @param {Date} [now] reference instant for locale-dependent dates.
 * @returns {Array<{ name: string, terminal: string, loginTime: string | null,
 *   idle: string | null, host: string | null }>}
 */
export function parseQuserOutput(text, now = new Date()) {
  void now
  const users = []
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/^\s*>/, '').trim()
    if (line === '') continue
    const tokens = line.split(/\s+/)
    if (tokens.length < 4) continue
    const idIndex = tokens.findIndex((token, index) => index > 0 && /^\d+$/.test(token))
    // username [session] id state [idle] logon-time
    if (idIndex < 1 || idIndex + 1 >= tokens.length) continue
    const name = tokens.slice(0, idIndex - 1).join(' ') || tokens[0]
    const terminal = idIndex >= 2 ? tokens[idIndex - 1] : 'console'
    const state = tokens[idIndex + 1]
    if (!isSessionState(state)) continue
    const tail = tokens.slice(idIndex + 2).join(' ')
    let idle = null
    let logon = tail
    const idleMatch = /^(none|无|\.|\d+[+:]\d+(?::\d+)?)/i.exec(tail)
    if (idleMatch !== null) {
      idle = idleMatch[1]
      logon = tail.slice(idleMatch[0].length).trim()
    }
    users.push({
      name,
      terminal,
      loginTime: parseWindowsDate(logon),
      idle,
      host: null,
    })
  }
  return users
}

/**
 * Recognise the session-state token of a `quser` row. `quser` is localized, so
 * besides the common English/Chinese labels a single non-numeric token is
 * accepted (e.g. German `Aktiv`, French `Actif`); the fixed column layout still
 * anchors the parse on the numeric session id.
 *
 * @param {string} token candidate state token.
 * @returns {boolean} whether the token can be a session state.
 */
function isSessionState(token) {
  if (typeof token !== 'string' || token === '') return false
  if (/^(Active|Disc|Conn|Listen|断开|活动|连接|侦听|已断开|已连接)$/i.test(token)) return true
  return /^[^\d\s]+$/.test(token)
}

/**
 * Parse a locale-dependent Windows date/time such as `11/10/2026 9:23 AM` or
 * `2026/11/10 9:23`.
 *
 * @param {string} text date text.
 * @returns {string | null} ISO timestamp, or null when unparseable.
 */
function parseWindowsDate(text) {
  const trimmed = String(text).replace(/\s+/g, ' ').trim()
  if (trimmed === '') return null
  const timestamp = Date.parse(trimmed)
  if (!Number.isNaN(timestamp)) return new Date(timestamp).toISOString()
  const match = /^(\d{1,4})[/.-](\d{1,2})[/.-](\d{1,4})\s+(\d{1,2}):(\d{2})/.exec(trimmed)
  if (match === null) return null
  let year
  let month
  let day
  if (match[1].length === 4) {
    // yyyy-mm-dd
    year = Number(match[1])
    month = Number(match[2])
    day = Number(match[3])
  } else if (match[3].length === 4) {
    // mm/dd/yyyy is the quser default; dd.mm.yyyy is common in EU locales.
    // Prefer day-first when the first group cannot be a month.
    const first = Number(match[1])
    const second = Number(match[2])
    year = Number(match[3])
    if (first > 12 && second <= 12) {
      day = first
      month = second
    } else {
      month = first
      day = second
    }
  } else {
    // Two-digit year: assume the final group is the year.
    year = 2000 + Number(match[3])
    month = Number(match[1])
    day = Number(match[2])
  }
  const date = new Date(year, month - 1, day, Number(match[4]), Number(match[5]), 0, 0)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

/**
 * Convert the parsed process list into a pid → cumulative CPU map.
 *
 * @param {Array<{ pid: number, cpuSeconds: number | null }>} processes parsed rows.
 * @returns {Map<number, { cpuSeconds: number }>}
 */
function toCpuMap(processes) {
  const map = new Map()
  for (const process of processes) {
    map.set(process.pid, { cpuSeconds: typeof process.cpuSeconds === 'number' ? process.cpuSeconds : 0 })
  }
  return map
}

/**
 * Parse a JSON document from PowerShell, tolerating a UTF-8 BOM and empty
 * stdout (which becomes `{}`).
 *
 * @param {string} text stdout.
 * @param {string} label source label for the error message.
 * @returns {Record<string, unknown>} parsed document (an object).
 */
function parseJsonObject(text, label) {
  const cleaned = String(text ?? '')
    .replace(/^\uFEFF/, '')
    .trim()
  if (cleaned === '') return {}
  let value
  try {
    value = JSON.parse(cleaned)
  } catch (error) {
    throw new Error(`${label} returned malformed JSON: ${errorMessage(error)}`)
  }
  if (value === null || typeof value !== 'object') {
    throw new Error(`${label} returned a non-object JSON document`)
  }
  return value
}

/**
 * Report an error once per snapshot (the collector facade may call the same
 * failing source from several collectors).
 *
 * @param {Array<{ source: string, message: string }>} errors sink.
 * @param {string} source source label.
 * @param {string} message failure message.
 */
function pushError(errors, source, message) {
  if (!Array.isArray(errors)) return
  if (errors.some((entry) => entry.source === source && entry.message === message)) return
  errors.push({ source, message })
}

/** @param {unknown} value candidate. @returns {Record<string, unknown> | null} */
function objectOrNull(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? /** @type {Record<string, unknown>} */ (value)
    : null
}

/** @param {unknown} value candidate. @returns {Array<Record<string, unknown>>} */
function arrayOf(value) {
  if (Array.isArray(value)) return value.filter((item) => item !== null && typeof item === 'object')
  if (value !== null && typeof value === 'object') return [/** @type {Record<string, unknown>} */ (value)]
  return []
}

/** @param {unknown} value candidate. @returns {string | null} */
function stringOrNull(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null
}

/** @param {unknown} value candidate. @returns {number | null} */
function numeric(value) {
  if (value === null || value === undefined || value === '') return null
  const number = Number(value)
  return Number.isFinite(number) ? number : null
}

/** @param {number | null} kilobytes value in KiB. @returns {number | null} */
function kilobytesToBytes(kilobytes) {
  return kilobytes === null ? null : Math.max(0, Math.round(kilobytes * 1024))
}

/** @param {number | null} megabytes value in MiB. @returns {number | null} */
function megabytesToBytes(megabytes) {
  return megabytes === null ? null : Math.max(0, Math.round(megabytes * 1024 * 1024))
}

/** @param {unknown} value candidate. @param {number} fallback default. @param {number} min lower bound. @param {number} max upper bound. @returns {number} */
function numberOption(value, fallback, min, max) {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number) || !Number.isInteger(number)) return fallback
  return Math.min(Math.max(number, min), max)
}
