/**
 * Process STOP route (`POST /systeminfo/api/kill`): happy path against a real
 * child process, plus every refusal path. No third-party dependencies.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { spawn } from 'node:child_process'

import { createRequestHandler } from '../src/host/http.js'

const BASE_PATH = '/systeminfo'

/** Minimal service: the kill route never touches the collectors. */
const service = {}

async function withServer(fn) {
  const handler = createRequestHandler({ service, basePath: BASE_PATH, config: { publicDashboard: true } })
  const server = http.createServer((request, response) => {
    Promise.resolve(handler(request, response)).catch((error) => {
      if (!response.headersSent) response.writeHead(500, { 'content-type': 'text/plain' })
      response.end(String(error))
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    return await fn(`http://127.0.0.1:${port}${BASE_PATH}`)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
}

function postKill(url, body, headers = {}) {
  return fetch(`${url}/api/kill`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-dsh-systeminfo-action': 'kill', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
}

function waitExit(child, timeoutMs = 4000) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) {
      resolve(child.exitCode)
      return
    }
    const timer = setTimeout(() => resolve('timeout'), timeoutMs)
    child.once('exit', (code) => {
      clearTimeout(timer)
      resolve(code)
    })
  })
}

test('kill route terminates a real child process with SIGTERM', async () => {
  await withServer(async (url) => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    await new Promise(resolve => child.once('spawn', resolve))
    const exit = waitExit(child)
    try {
      const response = await postKill(url, { pid: child.pid })
      const body = await response.json()
      assert.equal(response.status, 200)
      assert.deepEqual(body, { ok: true, pid: child.pid, signal: 'SIGTERM', exited: true })
      assert.notEqual(await exit, 'timeout')
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL')
    }
  })
})

test('kill route refuses protected and malformed requests', async () => {
  await withServer(async (url) => {
    const noHeader = await fetch(`${url}/api/kill`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"pid":1}',
    })
    assert.equal(noHeader.status, 400)
    assert.equal((await noHeader.json()).error.code, 'missing-action')

    const protectedPid = await postKill(url, { pid: 1 })
    assert.equal(protectedPid.status, 403)
    assert.equal((await protectedPid.json()).error.code, 'protected-process')

    const selfPid = await postKill(url, { pid: process.pid })
    assert.equal(selfPid.status, 403)

    const parentPid = await postKill(url, { pid: process.ppid })
    assert.equal([403, 404].includes(parentPid.status), true)

    for (const pid of [0, -5, 1.5, 'abc', null, undefined]) {
      const response = await postKill(url, { pid })
      assert.equal(response.status, 400, `pid ${String(pid)} must be rejected`)
      assert.equal((await response.json()).error.code, 'invalid-pid')
    }

    const missing = await postKill(url, { pid: 2_000_000 })
    assert.equal(missing.status, 404)
    assert.equal((await missing.json()).error.code, 'process-not-found')

    const textPlain = await fetch(`${url}/api/kill`, {
      method: 'POST',
      headers: { 'content-type': 'text/plain', 'x-dsh-systeminfo-action': 'kill' },
      body: '{"pid":2000000}',
    })
    assert.equal(textPlain.status, 415)

    const invalidJson = await postKill(url, '{"pid":')
    assert.equal(invalidJson.status, 400)
    assert.equal((await invalidJson.json()).error.code, 'invalid-json')

    const arrayBody = await postKill(url, '[1,2]')
    assert.equal(arrayBody.status, 400)

    const crossSite = await postKill(url, { pid: 2_000_000 }, { 'sec-fetch-site': 'cross-site' })
    assert.equal(crossSite.status, 403)
    assert.equal((await crossSite.json()).error.code, 'forbidden')

    const get = await fetch(`${url}/api/kill`)
    assert.equal(get.status, 404)
  })
})

test('kill route rejects oversized bodies and non-loopback Host headers', async () => {
  await withServer(async (url) => {
    const oversized = await postKill(url, JSON.stringify({ pid: 2_000_000, pad: 'x'.repeat(6000) }))
    assert.equal(oversized.status, 413)

    const target = new URL(url)
    const status = await new Promise((resolve, reject) => {
      const request = http.request({
        host: target.hostname,
        port: target.port,
        path: `${target.pathname}/api/kill`,
        method: 'POST',
        headers: {
          host: 'evil.example.com',
          'content-type': 'application/json',
          'x-dsh-systeminfo-action': 'kill',
          'content-length': '18',
        },
      }, (response) => {
        response.resume()
        response.on('end', () => resolve(response.statusCode))
      })
      request.on('error', reject)
      request.end('{"pid":2000000}')
    })
    assert.equal(status, 403)
  })
})