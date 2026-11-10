#!/usr/bin/env node
/**
 * Build the plugin into `lib/` with no third-party toolchain.
 *
 * Layout produced:
 *   lib/index.js        <- src/host/index.js (plugin entry, host half)
 *   lib/*.js            <- src/host/*.js
 *   lib/platform/*.js   <- src/host/platform/*.js
 *   lib/client.js       <- src/client.js (hand-written ModuleLoader bundle)
 *   lib/web/*           <- src/web/* (dashboard assets)
 *
 * The host half is plain ESM JavaScript, so the "build" is a copy plus a
 * static sanity check. Run it after every source edit; the client-modules
 * HMR watch picks up a changed `lib/client.js` by mtime/ctime/size.
 */
import { cp, mkdir, readdir, rm, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const src = join(root, 'src')
const lib = join(root, 'lib')

/** Refuse to remove anything but this project's own `lib/`. */
function assertSafeTarget(target) {
  if (resolve(target) !== join(root, 'lib')) {
    throw new Error(`refusing to clean unexpected path: ${target}`)
  }
}

async function exists(path) {
  try {
    await stat(path)
    return true
  } catch {
    return false
  }
}

async function main() {
  assertSafeTarget(lib)
  await rm(lib, { recursive: true, force: true })
  await mkdir(join(lib, 'web'), { recursive: true })

  await cp(join(src, 'host'), lib, { recursive: true })
  await cp(join(src, 'client.js'), join(lib, 'client.js'))
  await cp(join(src, 'web'), join(lib, 'web'), { recursive: true })

  // Sanity checks: the entry must exist and the client bundle must declare the
  // ModuleLoader wrapper the host serves to the browser.
  const entry = join(lib, 'index.js')
  if (!(await exists(entry))) throw new Error('build produced no lib/index.js')
  const client = await import(`node:fs/promises`)
  const bundle = await client.readFile(join(lib, 'client.js'), 'utf8')
  if (!bundle.includes('__ModuleLoader__.load(')) {
    throw new Error('lib/client.js is not a ModuleLoader bundle')
  }

  const files = []
  async function walk(dir, prefix) {
    for (const item of await readdir(dir, { withFileTypes: true })) {
      const rel = prefix === '' ? item.name : `${prefix}/${item.name}`
      if (item.isDirectory()) await walk(join(dir, item.name), rel)
      else files.push(rel)
    }
  }
  await walk(lib, '')
  files.sort()
  console.log(`dsh-systeminfo: built ${files.length} files into lib/`)
  for (const file of files) console.log(`  lib/${file}`)

  // Importing the host entry here catches syntax errors and missing files
  // before the host loader ever sees the package.
  await import(pathToFileURL(entry).href)
  console.log('dsh-systeminfo: host entry imports cleanly')
}

main().catch((error) => {
  console.error('dsh-systeminfo build failed:', error)
  process.exitCode = 1
})
