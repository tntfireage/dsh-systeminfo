#!/usr/bin/env node
/**
 * Cross-platform test runner.
 *
 * `node --test test/` works on macOS/Linux, but the directory form is
 * unreliable on Windows (the runner can treat the trailing-slash path as a
 * single test file). Passing the explicit file list avoids both that problem
 * and shell glob expansion, and keeps `npm test` identical on every platform.
 *
 * Any extra arguments are forwarded to `node --test` before the file list, e.g.
 *   node scripts/test.mjs --test-reporter=tap
 */

import { spawn } from 'node:child_process'
import { readdir } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const testDir = join(root, 'test')

const names = (await readdir(testDir)).filter((name) => name.endsWith('.test.mjs')).sort()
if (names.length === 0) {
  console.error('no *.test.mjs files found in test/')
  process.exit(1)
}

const files = names.map((name) => join(testDir, name))
const child = spawn(process.execPath, ['--test', ...process.argv.slice(2), ...files], {
  cwd: root,
  stdio: 'inherit',
  windowsHide: true,
})

child.on('error', (error) => {
  console.error(`failed to start the test runner: ${error.message}`)
  process.exit(1)
})
child.on('exit', (code, signal) => {
  if (signal !== null) {
    console.error(`test runner terminated by ${signal}`)
    process.exit(1)
  }
  process.exit(code ?? 1)
})