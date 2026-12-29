#!/usr/bin/env node
/**
 * End-to-end HTTP verification for an installed dsh-systeminfo plugin.
 *
 * Usage:
 *   node scripts/verify.mjs                      # probes http://127.0.0.1:63405
 *   node scripts/verify.mjs http://127.0.0.1:PORT
 *   node scripts/verify.mjs --probe              # also check the consumer example route
 *
 * The dashboard/API routes are intentionally public (loopback only), so no
 * browser cookie is needed. Exits non-zero on the first contract violation.
 */
import { writeFile } from 'node:fs/promises'

const args = process.argv.slice(2)
const probe = args.includes('--probe')
const base = args.find(arg => arg.startsWith('http')) ?? 'http://127.0.0.1:63405'

let failures = 0
const pass = (message) => { console.log(`  ✓ ${message}`) }
const fail = (message) => { failures += 1; console.log(`  ✗ ${message}`) }
const section = (title) => { console.log(`\n${title}`) }

/**
 * POST one JSON body and return its status. Used for the mutating-route safety
 * checks (protected/unknown/invalid PIDs), never to kill a real process.
 *
 * @param {string} path request path.
 * @param {{ pid?: unknown, headers?: Record<string, string> }} payload request body and extra headers.
 * @returns {Promise<{ status: number }>} response status.
 */
async function postJson(path, payload = {}) {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(payload.headers ?? {}) },
    body: JSON.stringify({ pid: payload.pid }),
  })
  await response.text()
  return { status: response.status }
}

async function getJson(path) {
  const response = await fetch(`${base}${path}`, { headers: { accept: 'application/json' } })
  const text = await response.text()
  if (!response.ok) throw new Error(`${path} -> HTTP ${response.status}: ${text.slice(0, 200)}`)
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${path} -> non-JSON body: ${text.slice(0, 200)}`)
  }
}

/** Like {@link getJson} but never throws on an HTTP error status. */
async function probeJson(path) {
  const response = await fetch(`${base}${path}`, { headers: { accept: 'application/json' } })
  const text = await response.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* non-JSON error body */ }
  return { status: response.status, json }
}

function expect(condition, message) {
  if (condition) pass(message)
  else fail(message)
}

function number(value) { return typeof value === 'number' && Number.isFinite(value) }
function nullable(value, check) { return value === null || check(value) }

function checkSnapshot(snapshot) {
  section('GET /systeminfo/api/snapshot')
  expect(snapshot.ok === true, 'ok === true')
  expect(typeof snapshot.generatedAt === 'string' && !Number.isNaN(Date.parse(snapshot.generatedAt)), 'generatedAt is ISO')
  expect(number(snapshot.durationMs), `durationMs is a number (${snapshot.durationMs}ms)`)
  expect(Array.isArray(snapshot.errors), `errors is an array (${snapshot.errors?.length ?? 'missing'})`)

  const { host, cpu, memory, gpu, energy, processes, processSummary, users, disks } = snapshot
  section('host / cpu')
  expect(typeof host?.hostname === 'string' && host.hostname.length > 0, `hostname: ${host?.hostname}`)
  expect(typeof host?.platform === 'string', `platform: ${host?.platform} ${host?.release} ${host?.arch}`)
  expect(number(host?.uptimeSec) && host.uptimeSec > 0, `uptimeSec: ${Math.round(host?.uptimeSec / 60)} min`)
  expect(number(host?.cpuCount) && host.cpuCount > 0, `cpuCount: ${host?.cpuCount}`)
  expect(typeof host?.cpuModel === 'string', `cpuModel: ${host?.cpuModel}`)

  expect(number(cpu?.usagePercent) && cpu.usagePercent >= 0 && cpu.usagePercent <= 100, `cpu.usagePercent: ${cpu?.usagePercent}%`)
  expect(number(cpu?.userPercent) && number(cpu?.systemPercent) && number(cpu?.idlePercent), `cpu user/system/idle: ${cpu?.userPercent}/${cpu?.systemPercent}/${cpu?.idlePercent}`)
  expect(Array.isArray(cpu?.loadAvg) && cpu.loadAvg.length === 3 && cpu.loadAvg.every(number), `loadAvg: ${cpu?.loadAvg?.join(', ')}`)
  expect(number(cpu?.loadPercent), `loadPercent: ${cpu?.loadPercent}%`)
  expect(Array.isArray(cpu?.perCore) && cpu.perCore.length === host.cpuCount, `perCore length ${cpu?.perCore?.length} matches cpuCount ${host?.cpuCount}`)
  expect(cpu?.perCore?.every(core => number(core.usagePercent) && core.usagePercent >= 0 && core.usagePercent <= 100), 'every per-core usagePercent in 0-100')
  expect(cpu?.perCore?.every((core, index) => core.index === index), 'per-core indices are 0..N-1')

  section('memory / gpu / energy')
  expect(number(memory?.totalBytes) && memory.totalBytes > 0, `memory.total: ${(memory?.totalBytes / 2 ** 30).toFixed(1)} GiB`)
  expect(number(memory?.usedBytes) && memory.usedBytes > 0, `memory.used: ${(memory?.usedBytes / 2 ** 30).toFixed(1)} GiB`)
  expect(number(memory?.usedPercent) && memory.usedPercent >= 0 && memory.usedPercent <= 100, `memory.usedPercent: ${memory?.usedPercent}%`)
  expect(nullable(memory?.wiredBytes, number), `memory.wired: ${memory?.wiredBytes === null ? 'null' : (memory?.wiredBytes / 2 ** 30).toFixed(1) + ' GiB'}`)
  expect(nullable(memory?.swapUsedBytes, number), `memory.swapUsed: ${memory?.swapUsedBytes === null ? 'null' : (memory?.swapUsedBytes / 2 ** 30).toFixed(2) + ' GiB'}`)

  expect(gpu?.available === true, 'gpu.available === true')
  expect(Array.isArray(gpu?.devices) && gpu.devices.length > 0, `gpu devices: ${gpu?.devices?.map(device => device.name).join(', ')}`)
  expect(nullable(gpu?.utilizationPercent, value => number(value) && value >= 0 && value <= 100), `gpu.utilizationPercent: ${gpu?.utilizationPercent}%`)

  expect(energy?.available === true, 'energy.available === true')
  expect(['AC', 'Battery', 'UPS', 'Unknown'].includes(energy?.powerSource), `energy.powerSource: ${energy?.powerSource}`)
  expect(nullable(energy?.batteryPercent, value => number(value) && value >= 0 && value <= 100), `energy.batteryPercent: ${energy?.batteryPercent}%`)
  expect(nullable(energy?.systemPowerWatts, number), `energy.systemPowerWatts: ${energy?.systemPowerWatts} W`)
  expect(Array.isArray(energy?.processes), `energy.processes length: ${energy?.processes?.length}`)

  section('processes / users / disks')
  expect(Array.isArray(processes) && processes.length > 0, `processes length: ${processes?.length}`)
  const row = processes?.[0]
  expect(row !== undefined && number(row.pid) && typeof row.command === 'string' && number(row.cpuPercent) && number(row.memoryPercent) && number(row.rssBytes), `first process row: pid=${row?.pid} ${row?.command} cpu=${row?.cpuPercent}% rss=${row?.rssBytes}`)
  expect(processes?.every(item => number(item.pid) && typeof item.user === 'string'), 'every process row has pid + user')
  expect(number(processSummary?.total) && processSummary.total > 100, `processSummary.total: ${processSummary?.total}`)
  expect(number(processSummary?.threads), `processSummary.threads: ${processSummary?.threads}`)
  expect(Array.isArray(users) && users.length > 0, `users: ${users?.map(user => user.name + '@' + user.terminal).join(', ')}`)
  expect(Array.isArray(disks) && disks.length > 0, `disks: ${disks?.map(disk => disk.mount).join(', ')}`)
  const disk = disks?.[0]
  expect(disk !== undefined && number(disk.totalBytes) && number(disk.usedBytes) && number(disk.usedPercent), `first disk: ${disk?.mount} used ${disk?.usedPercent}% of ${(disk?.totalBytes / 2 ** 30).toFixed(0)} GiB`)

  return snapshot
}

async function checkSorting() {
  section('GET /systeminfo/api/processes?sort=...')
  {
    const list = await getJson('/systeminfo/api/processes?sort=cpu&limit=5')
    const top = Array.isArray(list.rows) ? list.rows[0] : undefined
    expect(top !== undefined, 'processes list has a top row for process-detail check')
    if (top !== undefined) {
      const detail = await probeJson(`/systeminfo/api/process-detail?pid=${top.pid}`)
      expect(detail.status === 200 && detail.json?.ok === true, `process-detail for pid ${top.pid} returns 200 (got ${detail.status})`)
      if (detail.json !== null) {
        expect(detail.json.pid === top.pid, `process-detail echoes pid ${top.pid}`)
        expect(typeof detail.json.cmdline === 'string' && detail.json.cmdline.length > 0, 'process-detail has a non-empty cmdline')
        expect(typeof detail.json.name === 'string' && detail.json.name.length > 0, 'process-detail has a name')
        expect(Number.isFinite(detail.json.cpuPercent), 'process-detail has numeric cpuPercent')
        expect(typeof detail.json.startedAt === 'string' && !Number.isNaN(Date.parse(detail.json.startedAt)), 'process-detail has an ISO startedAt')
      }
      const missing = await probeJson('/systeminfo/api/process-detail?pid=999999')
      expect(missing.status === 404, `process-detail for unknown pid returns 404 (got ${missing.status})`)
      const bad = await probeJson('/systeminfo/api/process-detail?pid=abc')
      expect(bad.status === 400, `process-detail for invalid pid returns 400 (got ${bad.status})`)
    }
  }
  for (const [sort, field] of [['cpu', 'cpuPercent'], ['memory', 'rssBytes'], ['power', 'powerImpact'], ['diskWrite', 'diskWriteBytes'], ['diskRead', 'diskReadBytes']]) {
    const body = await getJson(`/systeminfo/api/processes?sort=${sort}&limit=10`)
    expect(body.ok === true && body.sort === sort, `sort=${sort} echoed`)
    expect(Array.isArray(body.rows) && body.rows.length > 0 && body.rows.length <= 10, `sort=${sort} returned ${body.rows?.length} rows`)
    const fallbackField = sort === 'power' ? 'cpuPercent' : sort === 'diskWrite' || sort === 'diskRead' ? 'cpuPercent' : null
    const values = body.rows.map(item => item[field] ?? (fallbackField === null ? -1 : item[fallbackField]))
    const descending = values.every((value, index) => index === 0 || values[index - 1] >= value)
    expect(descending, `sort=${sort} rows are descending by ${field}`)
    if (sort === 'power') {
      expect(body.rows.some(item => item.powerImpact !== null), 'power sort rows carry powerImpact (at least one non-null)')
    }
    if (sort === 'diskWrite' || sort === 'diskRead') {
      expect(body.rows.every(item => item[field] === null || number(item[field])), `${sort} rows carry ${field} (number|null, contract field present)`)
    }
  }
}

async function main() {
  console.log(`dsh-systeminfo e2e verification against ${base}`)
  section('GET /systeminfo/api/health')
  try {
    const health = await getJson('/systeminfo/api/health')
    expect(health.ok === true, 'ok === true')
    expect(health.name === 'dsh-systeminfo', `name: ${health.name}`)
    expect(typeof health.version === 'string', `version: ${health.version}`)
    expect(number(health.pid) && number(health.uptimeSec), `host pid=${health.pid} uptime=${Math.round(health.uptimeSec / 60)} min`)
  } catch (error) {
    fail(`health endpoint unreachable: ${error.message}`)
    console.error('\nIs the plugin installed and enabled in the running profile? Try:')
    console.error('  dsh plugin --profile desktop add <path-to-dsh-systeminfo>')
    process.exitCode = 1
    return
  }

  try {
    const snapshot = await checkSnapshot(await getJson('/systeminfo/api/snapshot?processLimit=10&processSort=cpu'))
    await checkSorting()

    section('GET /systeminfo/api/energy')
    const energy = await getJson('/systeminfo/api/energy?limit=10')
    expect(energy.ok === true && Array.isArray(energy.processes), `energy endpoint rows: ${energy.processes?.length}`)
    expect(energy.systemPowerWatts === null || number(energy.systemPowerWatts), 'energy.systemPowerWatts present')

    section('GET /systeminfo/api/disks')
    const disks = await getJson('/systeminfo/api/disks')
    expect(disks.ok === true && Array.isArray(disks.disks) && disks.disks.length > 0, `disks count: ${disks.disks?.length}`)

    section('GET /systeminfo/api/cpu | memory | gpu | users')
    for (const name of ['cpu', 'memory', 'gpu', 'users']) {
      const body = await getJson(`/systeminfo/api/${name}`)
      expect(body.ok === true, `/${name} ok`)
    }

    section('GET /systeminfo/ (dashboard page)')
    const page = await fetch(`${base}/systeminfo/`)
    const html = await page.text()
    expect(page.status === 200, `HTTP ${page.status}`)
    expect((page.headers.get('content-type') ?? '').includes('text/html'), `content-type: ${page.headers.get('content-type')}`)
    expect(html.includes('dashboard.js') && html.includes('dashboard.css'), 'page references its own css/js assets')
    for (const asset of ['dashboard.js', 'dashboard.css']) {
      const response = await fetch(`${base}/systeminfo/${asset}`)
      expect(response.status === 200 && (await response.text()).length > 500, `/systeminfo/${asset} served (${response.status})`)
    }

    section('HTTP hardening')
    const post = await fetch(`${base}/systeminfo/api/snapshot`, { method: 'POST' })
    expect(post.status === 405, `POST -> ${post.status} (expect 405)`)
    const missing = await fetch(`${base}/systeminfo/api/nope`)
    expect(missing.status === 404, `/systeminfo/api/nope -> ${missing.status} (expect 404)`)
    const badSort = await fetch(`${base}/systeminfo/api/processes?sort=bogus`)
    expect(badSort.status === 400, `?sort=bogus -> ${badSort.status} (expect 400)`)

    section('POST /systeminfo/api/kill (process STOP, safety paths only)')
    const killGet = await fetch(`${base}/systeminfo/api/kill`)
    expect(killGet.status === 404, `GET /api/kill -> ${killGet.status} (expect 404; POST only)`)
    const killNoHeader = await postJson('/systeminfo/api/kill', { pid: 1, headers: { 'content-type': 'application/json' } })
    expect(killNoHeader.status === 400, `kill without x-dsh-systeminfo-action -> ${killNoHeader.status} (expect 400)`)
    const killProtected = await postJson('/systeminfo/api/kill', {
      pid: 1,
      headers: { 'x-dsh-systeminfo-action': 'kill' },
    })
    expect(killProtected.status === 403, `kill pid 1 -> ${killProtected.status} (expect 403 protected-process)`)
    const killMissing = await postJson('/systeminfo/api/kill', {
      pid: 2_000_000,
      headers: { 'x-dsh-systeminfo-action': 'kill' },
    })
    expect(killMissing.status === 404, `kill unknown pid -> ${killMissing.status} (expect 404 process-not-found)`)
    const killBadPid = await postJson('/systeminfo/api/kill', {
      pid: 'abc',
      headers: { 'x-dsh-systeminfo-action': 'kill' },
    })
    expect(killBadPid.status === 400, `kill invalid pid -> ${killBadPid.status} (expect 400 invalid-pid)`)
    const killCrossSite = await postJson('/systeminfo/api/kill', {
      pid: 2_000_000,
      headers: { 'x-dsh-systeminfo-action': 'kill', 'sec-fetch-site': 'cross-site' },
    })
    expect(killCrossSite.status === 403, `kill cross-site -> ${killCrossSite.status} (expect 403 forbidden)`)

    if (probe) {
      section('consumer example route GET /systeminfo-probe')
      const consumed = await getJson('/systeminfo-probe')
      expect(consumed.ok === true && consumed.consumer === 'dsh-systeminfo-probe', 'another plugin read ctx.systemInfo and re-served it')
      expect(number(consumed.cpuPercent) && number(consumed.memoryPercent), `consumer cpu=${consumed.cpuPercent}% mem=${consumed.memoryPercent}%`)
    }

    await writeFile('/tmp/dsh-systeminfo-snapshot.json', JSON.stringify(snapshot, null, 2))
    section('Artifacts')
    console.log('  • /tmp/dsh-systeminfo-snapshot.json')
  } catch (error) {
    fail(error.message)
  }

  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
  process.exitCode = failures === 0 ? 0 : 1
}

await main()
