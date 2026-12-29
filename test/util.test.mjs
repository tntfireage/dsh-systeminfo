/**
 * Unit tests for the host-side parsing / cache / command helpers
 * (`src/host/util.js`). Pure functions plus one short timeout probe — no
 * collectors, no HTTP, no network.
 */

import test from 'node:test'
import assert from 'node:assert/strict'

import {
  createCache,
  DEFAULT_MAX_BUFFER,
  DEFAULT_OUTPUT_CAP,
  DEFAULT_TIMEOUT_MS,
  errorMessage,
  execCommand,
  fromCache,
  isTimeoutError,
  parseDfOutput,
  parseHumanBytes,
  parseKeyValueObject,
  parseProcessList,
  parseWhoOutput,
  PS_ARGS,
  resolveCommand,
  round,
  sleep,
} from '../src/host/util.js'
import { validateProcessRow } from './helpers.mjs'

/* ------------------------------------------------------------------------- */
/* parseProcessList — `ps -A -o ...` output                                  */
/* ------------------------------------------------------------------------- */

test('parseProcessList parses ps rows, including comm paths containing spaces', () => {
  const text = [
    '  501     1 admin            1.2  0.5  12345  67890 01:23:45 S    /usr/bin/foo',
    '  502   501 admin            0.0  0.1   1024   2048 00:01:02 R    /Applications/My App.app/Contents/MacOS/My App',
    '  503     1 _windowserver     12.5  2.5 999999 1000000 3-04:05:06 Ss   /System/Library/PrivateFrameworks/x',
    '',
  ].join('\n')
  const { rows, running, sleeping } = parseProcessList(text)
  assert.equal(rows.length, 3)
  assert.equal(running, 1)
  assert.equal(sleeping, 2)

  const first = rows[0]
  assert.equal(first.pid, 501)
  assert.equal(first.ppid, 1)
  assert.equal(first.user, 'admin')
  assert.equal(first.command, '/usr/bin/foo')
  assert.equal(first.name, 'foo')
  assert.equal(first.cpuPercent, 1.2)
  assert.equal(first.memoryPercent, 0.5)
  assert.equal(first.rssBytes, 12345 * 1024)
  assert.equal(first.vsizeBytes, 67890 * 1024)
  assert.equal(first.state, 'S')
  assert.equal(first.elapsed, '01:23:45')
  assert.equal(first.powerImpact, null)
  assert.equal(first.threads, null)

  // The middle row proves the free-form `comm` column keeps its spaces.
  assert.equal(rows[1].command, '/Applications/My App.app/Contents/MacOS/My App')
  assert.equal(rows[1].name, 'My App')

  // Every parsed row satisfies the ProcessRow contract.
  rows.forEach((row, index) => {
    const errors = []
    validateProcessRow(row, `rows[${index}]`, errors)
    assert.deepEqual(errors, [])
  })
})

test('parseProcessList keeps Linux kernel-thread comm names intact', () => {
  const text = [
    '  100     1 root              0.2  0.0   5012   9900 00:05:23 S    [kworker/0:1H]',
    '  101     1 root              0.0  0.0   1000   2000 00:05:23 S    [ksoftirqd/0]',
  ].join('\n')
  const { rows, running, sleeping } = parseProcessList(text)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].command, '[kworker/0:1H]')
  assert.equal(rows[0].name, 'kworker/0:1H')
  assert.equal(rows[1].name, 'ksoftirqd/0')
  assert.equal(running, 0)
  assert.equal(sleeping, 2)
})

test('parseProcessList ignores garbage lines and empty output', () => {
  assert.deepEqual(parseProcessList(''), { rows: [], running: 0, sleeping: 0 })
  const { rows } = parseProcessList('not a ps row\n\n  also not one\n')
  assert.deepEqual(rows, [])
})

test('PS_ARGS is the documented header-less ps column set', () => {
  const joined = PS_ARGS.join(' ')
  for (const column of ['pid=', 'ppid=', 'user=', '%cpu=', '%mem=', 'rss=', 'vsz=', 'etime=', 'state=', 'comm=']) {
    assert.ok(joined.includes(column), `PS_ARGS should request ${column}`)
  }
})

/* ------------------------------------------------------------------------- */
/* parseDfOutput — `df -k -P`                                                */
/* ------------------------------------------------------------------------- */

test('parseDfOutput converts blocks to bytes and derives mount metadata', () => {
  const text = [
    'Filesystem     1024-blocks      Used Available Capacity  Mounted on',
    '/dev/disk3s1s1   994610155520 51234567890 494610155520     5%    /',
    '/dev/disk3s5     994610155520 60000000000 494610155520    69%    /System/Volumes/Data',
    'map auto_home              0         0         0   100%    /System/Volumes/Data/home',
    '/dev/disk4s1        10356736  10356736         0   100%    /Volumes/千问',
    'garbage line',
    '',
  ].join('\n')
  const disks = parseDfOutput(text)
  assert.equal(disks.length, 4)
  const root = disks[0]
  assert.equal(root.mount, '/')
  assert.equal(root.device, '/dev/disk3s1s1')
  assert.equal(root.totalBytes, 994610155520 * 1024)
  assert.equal(root.usedPercent, 5)
  assert.equal(root.removable, false)
  assert.equal(root.internal, true)
  assert.equal(disks[1].mount, '/System/Volumes/Data')
  assert.equal(disks[1].internal, true)
  const removable = disks[3]
  assert.equal(removable.mount, '/Volumes/千问')
  assert.equal(removable.removable, true)
  assert.equal(removable.internal, null)
  assert.equal(removable.usedPercent, 100)
  assert.equal(removable.filesystem, '/dev/disk4s1')
})

test('parseDfOutput tolerates empty/garbage output', () => {
  assert.deepEqual(parseDfOutput(''), [])
  assert.deepEqual(parseDfOutput('Filesystem 1024-blocks Used Available Capacity Mounted on\n'), [])
})

/* ------------------------------------------------------------------------- */
/* parseWhoOutput                                                            */
/* ------------------------------------------------------------------------- */

test('parseWhoOutput handles BSD, GNU ISO, idle/pid and host forms', () => {
  const now = new Date(2026, 10, 9, 12, 0, 0) // 2026-11-09 local noon
  const text = [
    'admin     console  Nov  9 09:54',
    'admin     ttys000  Nov  9 09:54  (loginwindow)',
    'admin     ttys001  Nov  9 10:02  01:23  12345',
    'admin     pts/0    2026-11-09 09:54 (10.0.0.5)',
    '',
  ].join('\n')
  const users = parseWhoOutput(text, now)
  assert.equal(users.length, 4)

  assert.equal(users[0].name, 'admin')
  assert.equal(users[0].terminal, 'console')
  assert.equal(typeof users[0].loginTime, 'string')
  assert.equal(users[0].host, null)

  assert.equal(users[1].host, 'loginwindow')
  assert.equal(users[1].loginTime, new Date(2026, 10, 9, 9, 54, 0).toISOString())

  // who -u: trailing pid is dropped, the previous token is the idle time.
  assert.equal(users[2].idle, '01:23')

  assert.equal(users[3].terminal, 'pts/0')
  assert.equal(users[3].host, '10.0.0.5')

  for (const user of users) {
    assert.ok(user.loginTime === null || !Number.isNaN(Date.parse(user.loginTime)))
  }
})

test('parseWhoOutput tolerates unparseable login dates', () => {
  const users = parseWhoOutput('admin  console  some-garbage\n')
  assert.equal(users.length, 1)
  assert.equal(users[0].loginTime, null)
})

/* ------------------------------------------------------------------------- */
/* parseKeyValueObject / parseHumanBytes                                     */
/* ------------------------------------------------------------------------- */

test('parseKeyValueObject parses flat ioreg-style objects', () => {
  const parsed = parseKeyValueObject(
    '"Device Utilization %"=100,"Alloc system memory"=21340864512,"Name"="Apple M5 Pro","IsCharging"=Yes,"Nested"={a=1,b=2}',
  )
  assert.equal(parsed['Device Utilization %'], 100)
  assert.equal(parsed['Alloc system memory'], 21340864512)
  assert.equal(parsed.Name, 'Apple M5 Pro')
  assert.equal(parsed.IsCharging, 'Yes')
  // Nested objects stay raw text (the collectors only read flat stats).
  assert.equal(parsed.Nested, '{a=1,b=2}')
})

test('parseKeyValueObject handles commas inside quoted strings', () => {
  const parsed = parseKeyValueObject('"Display Name"="DELL, P2720DC","Value"=42')
  assert.equal(parsed['Display Name'], 'DELL, P2720DC')
  assert.equal(parsed.Value, 42)
})

test('parseHumanBytes converts top/sysctl size strings', () => {
  assert.equal(parseHumanBytes('4000K'), 4000 * 1024)
  assert.equal(parseHumanBytes('1.2G'), Math.round(1.2 * 1024 ** 3))
  assert.equal(parseHumanBytes('9156M+'), 9156 * 1024 ** 2)
  assert.equal(parseHumanBytes('0B'), 0)
  assert.equal(parseHumanBytes('18446744073709551615'), Math.round(1.8446744073709552e19))
  assert.equal(parseHumanBytes(''), null)
  assert.equal(parseHumanBytes('n/a'), null)
  assert.equal(parseHumanBytes('12X'), null)
})

/* ------------------------------------------------------------------------- */
/* round / errorMessage / sleep                                              */
/* ------------------------------------------------------------------------- */

test('round keeps contract precision and maps bad input to null', () => {
  assert.equal(round(12.34), 12.3)
  assert.equal(round(12.35), 12.4)
  assert.equal(round(12.3456, 2), 12.35)
  assert.equal(round(null), null)
  assert.equal(round(undefined), null)
  assert.equal(round(Number.NaN), null)
  assert.equal(round(Number.POSITIVE_INFINITY), null)
  assert.equal(round('3.14'), 3.1)
})

test('errorMessage extracts messages from unknown thrown values', () => {
  assert.equal(errorMessage(new Error('boom')), 'boom')
  assert.equal(errorMessage('plain'), 'plain')
  assert.equal(errorMessage(undefined), 'undefined')
})

test('sleep resolves after roughly the requested delay', async () => {
  const started = Date.now()
  await sleep(30)
  assert.ok(Date.now() - started >= 20)
})

/* ------------------------------------------------------------------------- */
/* createCache — TTL, in-flight de-duplication, failure, stale-while-revalidate */
/* ------------------------------------------------------------------------- */

test('createCache caches within the TTL and de-duplicates concurrent loads', async () => {
  const cache = createCache()
  let loads = 0
  const loader = async () => {
    loads += 1
    await sleep(10)
    return { value: loads }
  }
  const [first, second, third] = await Promise.all([
    cache.get('key', 1000, loader),
    cache.get('key', 1000, loader),
    cache.get('key', 1000, loader),
  ])
  assert.equal(loads, 1, 'concurrent misses must share one in-flight load')
  assert.equal(first, second)
  assert.equal(second, third)

  const cachedAgain = await cache.get('key', 1000, loader)
  assert.equal(loads, 1, 'a second read inside the TTL must not reload')
  assert.equal(cachedAgain, first)
  assert.equal(cache.size(), 1)
})

test('createCache re-loads once the TTL expires', async () => {
  const cache = createCache()
  let loads = 0
  const loader = async () => {
    loads += 1
    return loads
  }
  await cache.get('key', 0, loader)
  await cache.get('key', 0, loader)
  assert.equal(loads, 2)
})

test('createCache does not cache a failed load', async () => {
  const cache = createCache()
  let loads = 0
  const loader = async () => {
    loads += 1
    throw new Error(`fail-${loads}`)
  }
  await assert.rejects(() => cache.get('key', 1000, loader), /fail-1/)
  await assert.rejects(() => cache.get('key', 1000, loader), /fail-2/)
  assert.equal(loads, 2)
  assert.equal(cache.size(), 0, 'a never-successful key is dropped')
})

test('createCache.getStale serves the stale value immediately and refreshes behind it', async () => {
  const cache = createCache()
  let loads = 0
  const loader = async () => {
    loads += 1
    return `v${loads}`
  }
  assert.equal(await cache.getStale('key', 0, loader), 'v1')
  const stale = await cache.getStale('key', 0, loader)
  assert.equal(stale, 'v1', 'stale read must not block on the refresh')
  await sleep(10)
  assert.equal(loads, 2, 'the background refresh must have run')
  assert.equal(await cache.getStale('key', 0, loader), 'v2')
})

test('createCache peek/refresh/delete/clear behave', async () => {
  const cache = createCache()
  assert.equal(cache.peek('missing'), undefined)
  await cache.get('key', 10_000, async () => 7)
  assert.equal(cache.peek('key').value, 7)
  cache.delete('key')
  assert.equal(cache.peek('key'), undefined)

  let refreshed = 0
  cache.refresh('other', async () => {
    refreshed += 1
    return 1
  })
  await sleep(5)
  assert.equal(refreshed, 1)
  assert.equal(cache.peek('other').value, 1)
  cache.clear()
  assert.equal(cache.size(), 0)
})

test('fromCache records a failure and returns the fallback', async () => {
  const cache = createCache()
  const errors = []
  const failing = async () => {
    throw new Error('nope')
  }
  assert.equal(await fromCache(cache, 'a', 1000, errors, 'source-a', failing, 'fallback'), 'fallback')
  assert.equal(errors.length, 1)
  assert.equal(errors[0].source, 'source-a')
  assert.match(errors[0].message, /nope/)
  // A failed load is not cached: the next read retries and reports again.
  const errorsAgain = []
  assert.equal(await fromCache(cache, 'a', 1000, errorsAgain, 'source-a', failing, 'fallback'), 'fallback')
  assert.equal(errorsAgain.length, 1)
})

test('createCache.getStale rejects a cold load failure (caller reports it)', async () => {
  const cache = createCache()
  await assert.rejects(() => cache.getStale('cold', 1000, async () => { throw new Error('cold-fail') }), /cold-fail/)
  assert.equal(cache.peek('cold'), undefined)
})

/* ------------------------------------------------------------------------- */
/* execCommand timeout semantics                                            */
/* ------------------------------------------------------------------------- */

test('resolveCommand returns absolute paths unchanged and resolves known tools', () => {
  assert.equal(resolveCommand('/absolute/path/to/tool'), '/absolute/path/to/tool')
  if (process.platform === 'win32') {
    const cmd = resolveCommand('cmd')
    assert.ok(cmd.toLowerCase().endsWith('cmd.exe'), 'cmd should resolve to cmd.exe from System32')
    assert.ok(cmd.includes('\\'), 'Windows paths use backslashes')
  } else {
    const ps = resolveCommand('ps')
    assert.ok(ps.startsWith('/'), 'ps should resolve to an absolute path from COMMAND_DIRS')
    assert.ok(ps.endsWith('/ps'))
  }
  // Unknown names stay verbatim so execFile surfaces a clear ENOENT.
  assert.equal(resolveCommand('definitely-not-a-real-command-xyz'), 'definitely-not-a-real-command-xyz')
})

test('execCommand returns stdout and caps oversized output', async () => {
  const node = process.execPath
  assert.equal((await execCommand(node, ['-e', 'process.stdout.write("hello")'])).trim(), 'hello')
  const capped = await execCommand(node, ['-e', 'process.stdout.write("x".repeat(1000))'], { outputCap: 8 })
  assert.equal(capped.length, 8, 'output above outputCap must be truncated')
  const uncapped = await execCommand(node, ['-e', 'process.stdout.write("1\\n2\\n3\\n")'], { outputCap: 0 })
  assert.equal(uncapped.trim(), '1\n2\n3')
})

test('execCommand rejects on timeout and on a missing command', async () => {
  const node = process.execPath
  const started = Date.now()
  await assert.rejects(
    () => execCommand(node, ['-e', 'setTimeout(() => {}, 5000)'], { timeout: 120 }),
    /timed out after 120ms/,
  )
  assert.ok(Date.now() - started < 2000, 'the timeout must fire quickly')

  await assert.rejects(
    () => execCommand('definitely-not-a-real-command-xyz', []),
    /definitely-not-a-real-command-xyz/,
  )
})

test('execCommand marks transient timeouts so callers can retry (isTimeoutError)', async () => {
  const node = process.execPath
  const timeoutError = await execCommand(node, ['-e', 'setTimeout(() => {}, 5000)'], { timeout: 100 }).catch((error) => error)
  assert.equal(isTimeoutError(timeoutError), true, 'a killed-by-timeout failure must be retryable')
  assert.equal(timeoutError.timedOut, true)
  assert.equal(timeoutError.command, node)

  const missing = await execCommand('definitely-not-a-real-command-xyz', []).catch((error) => error)
  assert.equal(isTimeoutError(missing), false, 'a definitive failure must not be retried as a timeout')
  assert.equal(missing.timedOut, false)
})

test('command defaults are the documented timeout/buffer caps', () => {
  assert.equal(DEFAULT_TIMEOUT_MS, 2000)
  assert.equal(DEFAULT_MAX_BUFFER, 8 * 1024 * 1024)
  assert.equal(DEFAULT_OUTPUT_CAP, 2 * 1024 * 1024)
})