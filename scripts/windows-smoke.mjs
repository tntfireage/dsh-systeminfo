#!/usr/bin/env node
/**
 * Live Windows smoke test for the built host collectors.
 *
 * The unit tests inject PowerShell/`nvidia-smi`/`quser` output, so they cannot
 * prove that the real Windows CIM queries, `Get-Process` CPU deltas, `quser`
 * parsing or UTF-8 handling work. This script runs the shipped
 * `lib/platform/windows.js` against the current machine and fails when a core
 * source is empty or reports an error.
 *
 * Usage (on Windows, after `node scripts/build.mjs`):
 *   node scripts/windows-smoke.mjs
 *
 * It is read-only: no process is stopped and nothing outside the process is
 * written.
 */

import { existsSync } from 'node:fs'
import os from 'node:os'
import { fileURLToPath } from 'node:url'

const LIB_URL = new URL('../lib/platform/windows.js', import.meta.url)
const LIB_PATH = fileURLToPath(LIB_URL)

/** Sleep helper for the second CPU sample. */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function main() {
  if (process.platform !== 'win32') {
    console.log(`[windows-smoke] skipped: this host is ${process.platform}, not win32`)
    return
  }
  if (!existsSync(LIB_PATH)) {
    console.error('[windows-smoke] lib/platform/windows.js is missing; run `node scripts/build.mjs` first')
    process.exitCode = 2
    return
  }

  const { createWindowsCollectors } = await import(LIB_URL.href)
  const collectors = createWindowsCollectors({})
  const errors = []
  const failures = []
  const check = (condition, message) => {
    if (!condition) failures.push(message)
  }

  try {
    const [host, cpu, memory, gpu, processes, power, battery, disks, users] = await Promise.all([
      collectors.collectHost(errors),
      collectors.collectCpu(errors),
      collectors.collectMemory(errors),
      collectors.collectGpu(errors),
      collectors.collectProcesses(errors),
      collectors.collectPower(errors),
      collectors.collectBattery(errors),
      collectors.collectDisks(errors),
      collectors.collectUsers(errors),
    ])

    // A second sample proves the cumulative CPU-time delta and the process
    // cache keep working after the first snapshot.
    await delay(1100)
    const second = await collectors.collectProcesses([])

    check(host.platform === 'win32', `host.platform is ${String(host.platform)}, expected win32`)
    check(typeof host.hostname === 'string' && host.hostname.length > 0, 'host.hostname is empty')
    check(Number.isInteger(host.cpuCount) && host.cpuCount > 0, 'host.cpuCount is not a positive integer')
    check(Array.isArray(cpu.perCore) && cpu.perCore.length > 0, 'cpu.perCore is empty')
    check(cpu.perCore.length === os.cpus().length, 'cpu.perCore does not match os.cpus().length')
    check(typeof cpu.usagePercent === 'number', 'cpu.usagePercent is not a number')
    check(Number.isFinite(memory.totalBytes) && memory.totalBytes > 0, 'memory.totalBytes is not positive')
    check(Array.isArray(processes.rows) && processes.rows.length > 0, 'processes.rows is empty')
    check(Array.isArray(second.rows) && second.rows.length > 0, 'the second process sample is empty')
    check(Array.isArray(disks) && disks.length > 0, 'no fixed/removable disks were reported')
    check(Array.isArray(gpu.devices), 'gpu.devices is not an array')
    check(typeof battery.available === 'boolean', 'battery.available is not a boolean')
    check(Array.isArray(power.rows), 'power.rows is not an array')
    check(Array.isArray(users), 'users is not an array')
    check(
      power.rows.every((row) => row.powerEstimated === true),
      'a Windows power row is missing powerEstimated: true',
    )
    check(errors.length === 0, `collectors reported ${errors.length} error(s)`)

    const topCpu = [...processes.rows]
      .sort((left, right) => right.cpuPercent - left.cpuPercent)
      .slice(0, 5)
      .map((row) => ({ pid: row.pid, name: row.name, cpuPercent: row.cpuPercent }))
    const activeAfter = second.rows.filter((row) => row.cpuPercent > 0).length

    console.log(
      JSON.stringify(
        {
          platform: process.platform,
          host: {
            hostname: host.hostname,
            model: host.model,
            cpuModel: host.cpuModel,
            cpuCount: host.cpuCount,
            physicalCpuCount: host.physicalCpuCount,
          },
          cpu: {
            usagePercent: cpu.usagePercent,
            perCore: cpu.perCore.length,
            loadAvg: cpu.loadAvg,
            source: cpu.source,
          },
          memory: {
            totalBytes: memory.totalBytes,
            usedPercent: memory.usedPercent,
            swapTotalBytes: memory.swapTotalBytes,
            source: memory.source,
          },
          gpu: {
            available: gpu.available,
            devices: gpu.devices.map((device) => device.name),
          },
          processes: {
            count: processes.rows.length,
            running: processes.running,
            sleeping: processes.sleeping,
            threads: processes.threads,
            activeAfter1100ms: activeAfter,
            topCpu,
          },
          energy: {
            available: battery.available,
            powerSource: battery.powerSource,
            batteryPercent: battery.batteryPercent,
            estimatedRows: power.rows.length,
          },
          disks: disks.map((disk) => ({
            mount: disk.mount,
            filesystem: disk.filesystem,
            totalBytes: disk.totalBytes,
            usedPercent: disk.usedPercent,
            removable: disk.removable,
          })),
          users: users.map((user) => ({ name: user.name, terminal: user.terminal })),
          errors,
        },
        null,
        2,
      ),
    )

    if (failures.length > 0) {
      console.error('[windows-smoke] FAIL')
      for (const failure of failures) console.error(`  - ${failure}`)
      process.exitCode = 1
      return
    }
    console.log('[windows-smoke] OK')
  } finally {
    collectors.dispose()
  }
}

await main()