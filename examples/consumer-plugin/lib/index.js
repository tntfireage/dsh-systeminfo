/**
 * Example consumer plugin for `dsh-systeminfo`.
 *
 * It demonstrates the documented integration pattern:
 *   1. declare `inject: ['systemInfo']` and read `ctx.systemInfo`;
 *   2. call `snapshot()` / `processes()` / `energy()` from a timer or an event;
 *   3. optionally expose the data over its own HTTP route.
 *
 * Installed only for end-to-end verification of this repository. It is safe to
 * remove: the probe owns nothing on disk.
 *
 * @module dsh-systeminfo-probe
 */

/** Cordis function-plugin name. */
export const name = 'dsh-systeminfo-probe'

/** The dsh-systeminfo service must be provided before this plugin loads. */
export const inject = ['systemInfo']

/**
 * Log a compact system summary every 15 seconds and expose one JSON route.
 * @param ctx - host context with the `systemInfo` service.
 */
export function apply(ctx) {
  const logger = ctx.get('logger')
  const logSummary = async () => {
    try {
      const snapshot = await ctx.systemInfo.snapshot({ processLimit: 3, processSort: 'cpu' })
      const line = `[dsh-systeminfo-probe] host=${snapshot.host.hostname} cpu=${snapshot.cpu.usagePercent}% `
        + `mem=${snapshot.memory.usedPercent}% procs=${snapshot.processSummary.total} `
        + `gpu=${snapshot.gpu.utilizationPercent ?? 'n/a'}% disks=${snapshot.disks.length}`
      if (typeof logger?.info === 'function') logger.info(line)
      else console.log(line)
    } catch (error) {
      const message = `[dsh-systeminfo-probe] snapshot failed: ${error?.message ?? error}`
      if (typeof logger?.warn === 'function') logger.warn(message)
      else console.warn(message)
    }
  }

  ctx.effect(() => {
    void logSummary()
    const timer = setInterval(() => { void logSummary() }, 15_000)
    timer.unref?.()
    return () => clearInterval(timer)
  }, 'dsh-systeminfo-probe: summary timer')

  // A second route proves the service can be consumed and re-served to a
  // browser: `curl http://127.0.0.1:<port>/systeminfo-probe | jq`.
  ctx.inject(['webServer'], (webCtx) => {
    webCtx.effect(() => webCtx.webServer.register({
      kind: 'exact',
      path: '/systeminfo-probe',
      handler: async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { allow: 'GET, HEAD' }).end()
          return
        }
        try {
          const snapshot = await ctx.systemInfo.snapshot({ processLimit: 5 })
          const body = JSON.stringify({
            ok: true,
            consumer: name,
            hostname: snapshot.host.hostname,
            cpuPercent: snapshot.cpu.usagePercent,
            memoryPercent: snapshot.memory.usedPercent,
            processes: snapshot.processes.map(process => ({ pid: process.pid, cpu: process.cpuPercent })),
            generatedAt: snapshot.generatedAt,
          })
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
          res.end(body)
        } catch (error) {
          res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: { code: 'probe/snapshot-failed', message: error?.message ?? String(error) } }))
        }
      },
    }), 'dsh-systeminfo-probe: /systeminfo-probe route')
  })
}