# dsh-systeminfo

<img src="assets/icon-180.png" width="72" height="72" alt="dsh-systeminfo icon" align="right" />

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) plugin that turns
the machine's vital signs into a live dashboard: overall / per-core CPU, memory, GPU,
logged-in users, active processes, per-process energy and disk usage.

Three ways to read it:

| Surface | Entry point | Best for |
|---|---|---|
| **Browser page** | `http://127.0.0.1:<web-port>/systeminfo/` | open it directly, keep it on a second screen |
| **DSH GUI** | sidebar footer "系统信息" icon → overlay | watching metrics while using Harness |
| **Host service** | other plugins `inject: ['systemInfo']` | programmatic metrics |

Zero third-party runtime dependencies: the host half uses only `node:*` built-ins, the
browser half only `require('react')`, and the dashboard is plain static HTML/CSS/JS that
works offline.

## Features

- **CPU** — overall utilization gauge, user/system/idle/nice, 1/5/15 load average, per-core heat bars;
- **Memory** — total/used, wired / active / compressed / cached / free stacked bar, swap, pressure;
- **GPU** — utilization, memory, temperature and attached displays where the platform exposes them;
- **Energy** — power source, battery watts/percent/remaining time, charging state, and system power draw where available;
- **Users** — `who -u` sessions (terminal, login time, idle);
- **Processes** — default sort by CPU, switchable to memory or energy; search, limit, usage bars;
- **Energy ranking** — per-process energy impact (measured `top` POWER on macOS; CPU-share estimate on Windows, flagged in the UI);
- **Disks** — per-volume used/total/free with 85%/95% warning colors;
- **Host facts** — model, CPU model, cores, OS, Node version, boot time, uptime.

The page follows the system light/dark preference (and `?theme=dark|light`), automatically
matches the DSH theme when embedded, refreshes every 2 s (energy 5 s, disks 10 s), and pauses
polling while the tab is hidden.

## Screenshots

Browser dashboard (dark):

![Browser dashboard (dark)](docs/screenshots/dashboard-dark.png)

Embedded in the DSH GUI (sidebar footer "系统信息"):

![Embedded dashboard in the DSH GUI](docs/screenshots/gui-modal.png)

## Install

Requires DSH ≥ 0.2.0 and Node ≥ 20. macOS (Apple Silicon and Intel) and Windows 10/11 are
first-class; Linux is a best-effort fallback; other platforms expose generic metrics only.

### A. From GitHub (recommended)

```sh
dsh plugin --profile desktop add github:tntfireage/dsh-systeminfo
```

(replace `desktop` with your profile name; `dsh web` users usually use `web`.)
The built `lib/` is committed, so the install is prebuilt — no build step is required.

You can also use **Settings → Plugins → plugin list → Install plugin** with
`https://github.com/tntfireage/dsh-systeminfo`.

### B. From a local directory (development / offline)

1. **Settings → Plugins → plugin list → Install plugin**;
2. enter the local path `<path-to-dsh-systeminfo>` (or its `file:` spec);
3. enable it and refresh the page — a "系统信息" icon appears at the sidebar foot.

Or from the CLI:

```sh
dsh plugin --profile desktop add <path-to-dsh-systeminfo>
```

### C. Manual profile declaration

```jsonc
// <profile>/package.json
{
  "dependencies": { "dsh-systeminfo": "file:<path-to-dsh-systeminfo>" },
  "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app", "dsh-systeminfo"] } }
}
```

```sh
cd <profile> && pnpm install
```

## Usage

Open the Web GUI URL with the path replaced by `/systeminfo/`, e.g.
`http://127.0.0.1:63405/systeminfo/`, or use "在浏览器打开" in the GUI overlay.
Keyboard/mouse: `R` refreshes, the theme button toggles dark/light, the process panel supports
search / sort / limit.

### Configuration

Override in the profile's `cordis.patch.yml` (all fields optional):

```yaml
- id: dsh-systeminfo
  config:
    basePath: /systeminfo        # route prefix, no trailing slash
    sampleMs: 1000               # CPU / process sampling interval
    energySampleMs: 5000         # energy sampling interval
    maxProcesses: 200            # process API row cap
    publicDashboard: true        # public page/API (loopback-bound server only)
```

### Service for other plugins

```js
export const inject = ['systemInfo']

export function apply(ctx) {
  ctx.effect(() => {
    const timer = setInterval(async () => {
      const snapshot = await ctx.systemInfo.snapshot({ processLimit: 10, processSort: 'cpu' })
      console.log(snapshot.cpu.usagePercent, snapshot.memory.usedPercent)
    }, 5000)
    timer.unref?.()
    return () => clearInterval(timer)
  })
}
```

```ts
ctx.systemInfo.snapshot({ processLimit?, processSort? })  // Promise<SystemSnapshot>
ctx.systemInfo.processes({ sort?, limit? })              // Promise<ProcessRow[]>
ctx.systemInfo.energy({ limit? })                        // Promise<EnergySnapshot>
ctx.systemInfo.disks()                                   // Promise<DiskRow[]>
ctx.systemInfo.cpu() / memory() / gpu() / users()        // Promise<...>
```

Field definitions: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) §6. `snapshot()` never
rejects; failed fields are `null` and recorded in `snapshot.errors[]`. A runnable consumer
lives in [`examples/consumer-plugin/`](examples/consumer-plugin/).

### HTTP API

| Method | Path | Description |
|---|---|---|
| GET | `/systeminfo/` | dashboard page |
| GET | `/systeminfo/api/health` | health check + plugin version |
| GET | `/systeminfo/api/snapshot?processLimit=20&processSort=cpu` | full snapshot |
| GET | `/systeminfo/api/processes?sort=cpu\|memory\|power&limit=50` | process rows |
| GET | `/systeminfo/api/energy?limit=20` | system power + process energy |
| GET | `/systeminfo/api/disks` | disk volumes |
| GET | `/systeminfo/api/cpu` `/memory` `/gpu` `/users` | single metrics |
| POST | `/systeminfo/api/open` | ask the host to open the dashboard in the default browser (loopback only; used by the GUI button) |
| POST | `/systeminfo/api/kill` | stop a process (the table's "操作 / STOP" action): body `{"pid":123}` + header `x-dsh-systeminfo-action: kill`; SIGTERM, SIGKILL after 2 s; PID 1 / the host and its ancestors are protected; loopback only |

```sh
curl -s http://127.0.0.1:63405/systeminfo/api/snapshot | jq '.cpu.usagePercent, .memory.usedPercent'
curl -s -X POST http://127.0.0.1:63405/systeminfo/api/open   # open the dashboard in your browser
curl -s -X POST -H 'content-type: application/json' -H 'x-dsh-systeminfo-action: kill' \
     -d '{"pid":12345}' http://127.0.0.1:63405/systeminfo/api/kill   # stop one process
```

JSON responses are `application/json; charset=utf-8` with `cache-control: no-store`; only
GET/HEAD are accepted (405 + `allow`, except `POST /api/open` and `POST /api/kill`), unknown paths return 404, invalid query values 400.

## Security

The Web routes are public but the Web server listens on loopback only, so metrics never leave
the machine. If DSH is bound to a non-loopback address, set `publicDashboard: false` (non-loopback
peers are refused) or add authentication in a reverse proxy. The plugin writes no files, makes
no outbound network requests, and never builds a shell command from request input.

The STOP action is a deliberately narrow mutating route: loopback peers and loopback `Host`
only, same-origin requests only (`sec-fetch-site` and `Origin` checked), JSON body plus a
non-simple `x-dsh-systeminfo-action` header (which forces a CORS preflight no cross-origin page
can satisfy), a validated integer PID passed to `process.kill` (never a shell), and a refusal to
stop PID 1, the DSH host itself, or any of its ancestors. The UI requires a second click within
4 s before sending.

## Development

```sh
node scripts/build.mjs                            # copy src into lib/ + static checks
node scripts/test.mjs                            # unit, router, packaging and client-bundle tests
node scripts/windows-smoke.mjs                    # live Windows collectors smoke (skips elsewhere)
node scripts/verify.mjs http://127.0.0.1:63405    # live e2e contract check
node scripts/verify.mjs http://127.0.0.1:63405 --probe
```

Layout and responsibilities: [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

**Applying code changes**: run `node scripts/build.mjs`, then disable and re-enable the
`dsh-systeminfo` bundle in **Settings → Plugins** (the host half reloads live without an app
restart), and refresh the GUI page so the client bundle updates. Only the first install (new
package resolution) needs an application restart. The committed `lib/` keeps GitHub installs
prebuilt; after editing `src/`, rebuild and commit `lib/` as well.

## Platform support

| | macOS | Windows | Linux |
|---|---|---|---|
| CPU / memory / disks / users | `os.cpus`, `vm_stat`, `df`, `who` | `os.cpus` + CIM (`Win32_OperatingSystem`, `Win32_LogicalDisk`), `quser` | procfs/sysfs, `df`, `who` |
| GPU | `ioreg IOAccelerator` + `system_profiler` | `Win32_VideoController` + optional `nvidia-smi` | optional `nvidia-smi` |
| Battery / power | `pmset`, `AppleSmartBattery` | `Win32_Battery` + `root/wmi BatteryStatus` | sysfs |
| Per-process energy | measured (`top` POWER) | **estimated** from CPU shares (`powerEstimated: true`) | not available (sort falls back to CPU) |
| CPU/GPU temperature | needs root → `—` | not collected | not collected |

On Windows the slow CIM facts come from one cached PowerShell query (5 s TTL, 10 s timeout);
the process table comes from `Get-Process` with CPU derived from the cumulative CPU-time delta.
Missing optional commands (`nvidia-smi`, `quser`) never fail a snapshot. The host never runs
`sudo`/elevation, so fields that need administrator rights stay `null`.

The "open in browser" button uses `POST /systeminfo/api/open`: the host process launches the
OS browser (`open` / `start` / `xdg-open`) because the DSH GUI runs inside Electron, where the
renderer's `window.open` is intercepted by the main process. A normal browser keeps using a
native new tab. The route accepts loopback peers and loopback Host headers only, always targets
the request's own origin, and is rate-limited to one launch per 1.2 s.

### Windows CI

A GitHub Actions workflow runs the full suite and a live collector smoke test on a real
`windows-latest` runner:

<https://github.com/tntfireage/dsh-systeminfo/actions/workflows/windows.yml>

To reproduce the Windows-specific check locally on a Windows machine:

```sh
node scripts/test.mjs
node scripts/build.mjs
node scripts/windows-smoke.mjs
```

`windows-smoke.mjs` exercises the built collectors against the live machine (CIM, `Get-Process`
CPU deltas, disks, users) and prints the collected data as JSON; it fails if a core source is
empty or reports an error. On non-Windows hosts it prints `skipped` and exits 0.

## Known limitations

- CPU/GPU temperature and thermal pressure need root (`powermetrics`) on macOS → shown as `—`;
- per-process energy is measured on macOS; Windows shows a CPU-share **estimate**
  (`powerEstimated: true`), and on Linux the energy sort degrades to CPU;
- Apple Silicon unified memory has no "total VRAM", so the GPU card shows used/allocated only;
- Windows has no load-average counter (`os.loadavg()` is `[0,0,0]`); the load meter shows measured
  CPU utilization instead and `loadAvg` is `null`;
- Linux support is best-effort (procfs/sysfs, optional `nvidia-smi`, `df`, `who`); missing fields are `null`.

## License

MIT