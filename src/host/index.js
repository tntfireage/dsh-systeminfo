/**
 * dsh-systeminfo host plugin entry.
 *
 * Always provides the `systemInfo` service (`ctx.systemInfo`) with the live
 * system collectors. The `/systeminfo` HTTP routes are registered *optionally*:
 * they are mounted through `ctx.inject(['webServer'], …)` so the plugin also
 * loads in headless/tui profiles that have no web server (it then only provides
 * the service and background sampling).
 *
 * ```js
 * export const name = 'dsh-systeminfo'
 * export const inject = []
 * export function apply(ctx, config = {}) { … }
 * ```
 */

import { normalizeBasePath, registerSystemInfoRoutes } from './http.js'
import { createSystemInfoService, normalizeServiceOptions } from './service.js'

/** Cordis plugin identity for `cordis.yml` / `cordis.patch.yml` rows. */
export const name = 'dsh-systeminfo'

/**
 * No hard service dependencies: `webServer` is injected optionally at apply
 * time, and the collectors only use Node built-ins.
 */
export const inject = []

/** Default configuration values (all fields are optional). */
export const CONFIG_DEFAULTS = Object.freeze({
  basePath: '/systeminfo',
  refreshMs: 2000,
  sampleMs: 1000,
  energySampleMs: 5000,
  maxProcesses: 200,
  publicDashboard: true,
})

/**
 * Normalize the plugin configuration, clamping numeric values and cleaning the
 * route prefix.
 *
 * @param {Record<string, unknown>} [config] raw cordis entry config.
 * @returns {{
 *   basePath: string, refreshMs: number, sampleMs: number, energySampleMs: number,
 *   maxProcesses: number, publicDashboard: boolean,
 * }} normalized config.
 */
export function normalizeConfig(config = {}) {
  const source = config !== null && typeof config === 'object' ? config : {}
  const serviceOptions = normalizeServiceOptions(source)
  return {
    basePath: normalizeBasePath(source.basePath),
    refreshMs: integerOption(source.refreshMs, CONFIG_DEFAULTS.refreshMs, 250, 60_000),
    sampleMs: serviceOptions.sampleMs,
    energySampleMs: serviceOptions.energySampleMs,
    maxProcesses: serviceOptions.maxProcesses,
    publicDashboard: source.publicDashboard !== false,
  }
}

/**
 * Apply the plugin: register the service, prime background sampling, and mount
 * the optional HTTP routes.
 *
 * @param {{
 *   provide: (name: string, value: unknown) => unknown,
 *   effect: (execute: () => unknown, label?: string) => unknown,
 *   inject: (deps: string[], callback: (webCtx: any) => unknown) => unknown,
 * }} ctx cordis plugin context.
 * @param {Record<string, unknown>} [config] plugin config.
 * @returns {() => void} disposer (also registered through `ctx.effect`).
 */
export function apply(ctx, config = {}) {
  const options = normalizeConfig(config)
  const service = createSystemInfoService(ctx, options)
  ctx.provide('systemInfo', service)

  // Service teardown is owned by this fiber: timers stop and caches drop on
  // plugin unload even if the HTTP route was never mounted.
  ctx.effect(() => () => service.dispose(), 'dsh-systeminfo: systemInfo service')

  // `webServer` is optional: without it (headless/tui) the plugin keeps working
  // as a pure service. The returned disposer removes the prefix route.
  ctx.inject(['webServer'], (webCtx) =>
    registerSystemInfoRoutes(webCtx, {
      service,
      basePath: options.basePath,
      config: options,
    }),
  )

  return () => service.dispose()
}

/**
 * Clamp an integer config value.
 *
 * @param {unknown} value requested value.
 * @param {number} fallback default when absent/invalid.
 * @param {number} min lower bound.
 * @param {number} max upper bound.
 * @returns {number}
 */
function integerOption(value, fallback, min, max) {
  const number = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(number) || !Number.isInteger(number)) return fallback
  return Math.min(Math.max(number, min), max)
}
