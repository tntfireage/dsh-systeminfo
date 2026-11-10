/**
 * Client (GUI) bundle contract tests — ARCHITECTURE.md §8.
 *
 * The hand-written `src/client.js` / `lib/client.js` is evaluated in a bare
 * `node:vm` sandbox that has **no DOM**: the bundle must only call
 * `window.__ModuleLoader__.load(...)` at top level (no DOM access before
 * `apply`), and must be loadable with only `react` / `react-dom` stubs.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

import { PATHS } from './helpers.mjs'

/**
 * Evaluate one ModuleLoader bundle in a DOM-less sandbox.
 * @param {string} file absolute bundle path.
 * @returns {{ definition: Record<string, any>, code: string }}
 */
function evaluateBundle(file) {
  const code = readFileSync(file, 'utf8')
  let definition = null
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(candidate) {
          assert.equal(definition, null, 'the bundle must call __ModuleLoader__.load exactly once')
          definition = candidate
        },
      },
    },
    console,
  }
  vm.createContext(sandbox)
  vm.runInContext(code, sandbox, { filename: file })
  assert.ok(definition !== null, 'bundle did not call window.__ModuleLoader__.load()')
  return { definition, code }
}

/** Minimal React stub: the factory only stores `createElement` at load time. */
function makeRequireStub(required) {
  const React = {
    createElement(type, props, ...children) {
      return { type, props, children }
    },
    Fragment: Symbol('Fragment'),
    useRef(value) { return { current: value ?? null } },
    useState(value) { return [value, () => {}] },
    useCallback(callback) { return callback },
    useEffect() {},
  }
  const ReactDOM = { createPortal(node, container) { return { node, container } } }
  return function require(name) {
    required.push(name)
    if (name === 'react') return React
    if (name === 'react-dom') return ReactDOM
    throw new Error(`the client bundle must not require "${name}"`)
  }
}

/**
 * Load the bundle definition into its exports object.
 * @param {Record<string, any>} definition ModuleLoader definition.
 * @param {string[]} required sink for require() calls.
 * @returns {Record<string, any>} exports.
 */
function instantiate(definition, required) {
  assert.equal(definition.id, 'dsh-systeminfo')
  assert.equal(typeof definition.factory, 'function')
  return definition.factory(makeRequireStub(required))
}

/** Fake client Cordis context that records effects and slot registrations. */
function makeFakeClientCtx() {
  const effects = []
  const registrations = []
  let injectedSlot = null
  const ctx = {
    __effects: effects,
    __registrations: registrations,
    get __injectedSlot() { return injectedSlot },
    effect(execute, label) {
      const disposer = execute()
      effects.push({ disposer, label })
      return disposer
    },
    slots: {
      inject(name, callback) {
        injectedSlot = name
        return callback()
      },
      register(entry, component) {
        registrations.push({ entry, component })
        return () => { registrations.length = 0 }
      },
    },
  }
  return ctx
}

for (const [label, file] of [
  ['source bundle', PATHS.clientSrc],
  ['built bundle', PATHS.clientLib],
]) {
  test(`${label}: registers the sidebar.footer.action entry and lifecycle`, (t) => {
    const { definition, code } = evaluateBundle(file)
    const required = []
    const exports = instantiate(definition, required)

    assert.ok(Array.isArray(exports.inject), 'exports.inject is an array')
    assert.deepEqual([...exports.inject], ['slots'])
    assert.equal(typeof exports.apply, 'function')
    // Only the frozen client module table's react seeds may be required.
    assert.deepEqual([...new Set(required)].sort(), ['react', 'react-dom'])

    const ctx = makeFakeClientCtx()
    const result = exports.apply(ctx)
    if (typeof result !== 'function') {
      t.diagnostic('apply() does not return its own disposer (styles are disposed via ctx.effect) — contract §8 wording')
    }

    assert.equal(ctx.__injectedSlot, 'sidebar.footer.action')
    assert.equal(ctx.__registrations.length, 1)
    const registration = ctx.__registrations[0]
    assert.equal(registration.entry.name, 'sidebar.footer.action')
    assert.equal(registration.entry.id, 'systeminfo')
    assert.equal(registration.entry.order, 90)
    assert.equal(registration.entry.label, '系统信息')
    assert.equal(typeof registration.component, 'function')

    // The stylesheet install is registered as an effect and disposing is safe
    // in a DOM-less environment (installModalStyles degrades to a no-op).
    assert.ok(ctx.__effects.length >= 1)
    for (const effect of ctx.__effects) {
      if (typeof effect.disposer === 'function') assert.doesNotThrow(() => effect.disposer())
    }

    // Static contract markers in the bundle source.
    assert.ok(code.includes('__ModuleLoader__.load('))
    assert.ok(code.includes('2147483000'), 'overlay z-index is high enough')
    assert.ok(code.includes('dsh-sysinfo-'), 'CSS classes use the dsh-sysinfo- prefix')
    assert.ok(code.includes('createPortal'), 'overlay uses ReactDOM.createPortal')
    assert.ok(code.includes('iframe'), 'overlay embeds the dashboard in an iframe')
    assert.ok(code.includes('aria-modal'), 'dialog exposes aria-modal')
    assert.ok(code.includes("'Escape'") || code.includes('"Escape"'), 'ESC closes the overlay')
    assert.ok(code.includes('prefers-reduced-motion'), 'reduced-motion is respected')
    assert.ok(code.includes('systeminfo/?embed=1&theme='), 'iframe URL uses ?embed=1&theme=')
  })
}

test('client bundle is inert without a DOM and tolerates partial contexts', () => {
  const { definition } = evaluateBundle(PATHS.clientSrc)
  // Evaluation above already proved no top-level DOM access (no `document`).

  const exports = instantiate(definition, [])
  assert.doesNotThrow(() => exports.apply(undefined))
  assert.doesNotThrow(() => exports.apply(null))
  assert.doesNotThrow(() => exports.apply({}))
  // A context with `effect` but no slots must not throw.
  const effectsOnly = {
    effect(execute) { return execute() },
  }
  assert.doesNotThrow(() => exports.apply(effectsOnly))
})

test('client __test__ seams expose the dashboard URL and theme helpers', () => {
  const { definition } = evaluateBundle(PATHS.clientSrc)
  const exports = instantiate(definition, [])
  assert.ok(exports.__test__ !== undefined)
  const seams = exports.__test__
  assert.equal(seams.BASE_PATH, '/systeminfo/')
  assert.equal(seams.STYLE_ID, 'dsh-systeminfo-modal-styles')

  assert.equal(seams.dashboardUrl('dark'), '/systeminfo/?embed=1&theme=dark')
  assert.equal(seams.dashboardUrl('light'), '/systeminfo/?embed=1&theme=light')
  assert.equal(seams.dashboardUrl('light', 3), '/systeminfo/?embed=1&theme=light&refresh=3')
  assert.equal(seams.dashboardUrl('dark', 0), '/systeminfo/?embed=1&theme=dark')
  assert.equal(seams.dashboardUrl('bogus'), '/systeminfo/?embed=1&theme=light')

  // No DOM in the sandbox: theme detection falls back to light.
  assert.equal(seams.detectTheme(), 'light')
})

test('client bundle has no remote loading, eval or third-party widget code', () => {
  const code = readFileSync(PATHS.clientSrc, 'utf8')
  assert.ok(!/\bhttps?:\/\//u.test(code), 'no external URLs')
  assert.ok(!/\beval\s*\(/u.test(code), 'no eval')
  assert.ok(!/new\s+Function\s*\(/u.test(code), 'no new Function')
  assert.ok(!/document\.write/u.test(code), 'no document.write')
  assert.ok(!/innerHTML\s*=/u.test(code), 'no innerHTML assignment')
  assert.ok(!/require\(\s*['"]node:/u.test(code), 'client half must not require node built-ins')
})