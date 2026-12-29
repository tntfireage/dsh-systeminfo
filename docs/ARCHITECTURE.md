# dsh-systeminfo — 架构与接口契约

> 本文件是团队成员之间的**唯一接口契约**。开始编码前必须先读本文件。
> 修改契约只能由 Lead 进行；实现方如认为契约需要调整，先给 Lead 发消息说明理由，不要自行改动
> 其他成员的接口。

## 1. 目标

一个 DeepSeek Harness（DSH）插件 `dsh-systeminfo`，展示当前系统的关键信息：

1. **系统负载**：整体 CPU + 每核 CPU 使用率、load average、内存、GPU、登录用户；
2. **活跃进程**：默认按 CPU 排序，也可按内存 / 能耗 / 磁盘写入 / 磁盘读取排序；
3. **能耗**：系统功率（电池/电源）按进程能耗排序。

> 理论上仪表盘曾展示「磁盘卷占用」面板，现已按用户要求移除（卷面板对排查无指导意义）；
> 磁盘采集仍在 Host 服务与 HTTP API 中保留（`snapshot.disks`、`service.disks()`、
> `/systeminfo/api/disks`），供其他插件程序化使用；进程表的「磁盘写入/读取」两列保留。

同时提供两种访问方式：

- **网页仪表盘**：`http://127.0.0.1:<web-port>/systeminfo/`，可直接用浏览器打开；
- **DSH Host 服务** `ctx.systemInfo`：其他插件 `inject: ['systemInfo']` 后直接调用。

外加 **GUI 内入口**：左侧栏底部图标 → 弹层内嵌同一个仪表盘（iframe）。

## 2. 目录结构与写作用域（严格分区，避免并发冲突）

```
dsh-systeminfo/
├── package.json              # Lead
├── cordis.patch.yml          # Lead
├── scripts/build.mjs         # Lead
├── docs/ARCHITECTURE.md      # Lead
├── src/host/**               # host-metrics（采集器 + 服务 + HTTP + 插件入口）
│   ├── index.js              #   插件入口：export name / inject / apply
│   ├── collectors.js         #   采集器聚合与缓存（平台分发）
│   ├── platform/macos.js     #   macOS 采集实现
│   ├── platform/linux.js     #   Linux 采集实现
│   ├── platform/windows.js   #   Windows 采集实现（PowerShell CIM + Get-Process）
│   ├── platform/generic.js   #   通用兜底（os/ps/df）
│   ├── service.js            #   SystemInfo 服务实现
│   └── http.js               #   Web 路由（JSON API + 静态页面）
├── src/web/**                # dashboard-ui（纯静态、零依赖、零构建）
│   ├── dashboard.html
│   ├── dashboard.css
│   └── dashboard.js
├── src/client.js             # client-ui（手写 ModuleLoader bundle，GUI 内入口）
├── test/**                   # verifier（node --test 脚本）
└── lib/**                    # 构建产物（scripts/build.mjs 生成，勿手改）
```

构建（`node scripts/build.mjs`）把 `src/host/*` 平铺复制到 `lib/`，`src/client.js` 复制为
`lib/client.js`，`src/web/` 复制为 `lib/web/`。因此：

- `package.json` 的 `main` = `lib/index.js`（= `src/host/index.js`）；
- `exports["./client"]` = `lib/client.js`；
- 插件运行时通过 `import.meta.url` 定位包目录，静态资源目录为 `<包根>/lib/web/`。

**运行时禁止依赖任何第三方 npm 包**（host 侧只用 `node:*` 内置模块；client 侧只 `require('react')`）。

## 3. Host 插件入口（`src/host/index.js`）

```js
export const name = 'dsh-systeminfo'
// webServer 是可选依赖：没有它（headless/tui profile）插件只提供服务与采集，不注册 HTTP 路由。
export const inject = []
export function apply(ctx, config = {}) { /* ... */ }
```

要求：

- 用 `ctx.provide('systemInfo', impl)` 注册服务，`apply` 返回/`ctx.effect` 的 disposer 负责清理
  （定时器、路由）。参考 `ctx.effect(() => ctx.webServer.register(route))` 的写法；
- HTTP 路由通过 `ctx.inject(['webServer'], (webCtx) => { webCtx.webServer.register({ kind: 'prefix', path: basePath, handler }) })`
  **可选**注册，这样没有 webServer 的 profile 也能加载本插件；
- 采集定时器必须 `.unref()`，插件卸载时清除；
- `apply` 里不许阻塞：慢命令一律异步 + 缓存；
- 配置项（全部可省略）：

| 字段 | 默认 | 含义 |
|---|---|---|
| `basePath` | `/systeminfo` | 路由前缀（不要以 `/` 结尾） |
| `refreshMs` | `2000` | **预留字段**：页面轮询节奏目前固定在 `dashboard.js`（snapshot/processes 2s、energy 5s），该值仅做校验，不注入页面 |
| `sampleMs` | `1000` | CPU / 进程采样周期 |
| `energySampleMs` | `5000` | 能耗采样周期 |
| `maxProcesses` | `200` | 进程列表最多返回条数 |
| `publicDashboard` | `true` | 页面/API 是否免浏览器登录鉴权（默认 true，仅监听 loopback 的服务器） |

## 4. Host 服务 `ctx.systemInfo`

其他插件用法：

```js
export const inject = ['systemInfo']
export function apply(ctx) {
  ctx.effect(() => {
    const id = setInterval(async () => {
      const snap = await ctx.systemInfo.snapshot({ processLimit: 10, processSort: 'cpu' })
      console.log(snap.cpu.usagePercent, snap.memory.usedPercent)
    }, 5000)
    return () => clearInterval(id)
  })
}
```

服务对象接口（`service.js` 导出 `createSystemInfoService(ctx, options)`）：

```ts
interface SystemInfoService {
  readonly version: 1
  snapshot(opts?: { processLimit?: number; processSort?: 'cpu' | 'memory' | 'power' | 'diskWrite' | 'diskRead' }): Promise<SystemSnapshot>
  processes(opts?: { sort?: 'cpu' | 'memory' | 'power' | 'diskWrite' | 'diskRead'; limit?: number }): Promise<ProcessRow[]>
  processDetail(pid: number): Promise<ProcessDetail | null>
  energy(opts?: { limit?: number }): Promise<EnergySnapshot>
  disks(): Promise<DiskRow[]>
  cpu(): Promise<CpuSnapshot>
  memory(): Promise<MemorySnapshot>
  gpu(): Promise<GpuSnapshot>
  users(): Promise<UserRow[]>
  dispose(): void
}
```

- 同一份数据 1 秒内复用缓存（in-flight 去重，避免并发重复采集）；
- 所有 `Promise` 都不应因单个采集失败而 reject 整个 snapshot：失败字段填 `null` 并在
  `snapshot.errors[]` 里记录 `{ source, message }`；`ok` 恒为 `true`（服务可用即 ok）。

## 5. HTTP 接口（`src/host/http.js`）

所有 JSON 响应：`content-type: application/json; charset=utf-8`、`cache-control: no-store`。
只接受 `GET`/`HEAD`，其他方法 405 并带 `allow` 头。未知路径 404。查询参数非法时 400 JSON
`{ ok: false, error: { code, message } }`。

| 方法 | 路径 | 返回 |
|---|---|---|
| GET | `/systeminfo/` | 仪表盘 HTML（`src/web/dashboard.html`） |
| GET | `/systeminfo/dashboard.css` | 样式 |
| GET | `/systeminfo/dashboard.js` | 前端脚本 |
| GET | `/systeminfo/api/snapshot?processLimit=20&processSort=cpu` | `SystemSnapshot` |
| GET | `/systeminfo/api/processes?sort=cpu\|memory\|power\|diskWrite\|diskRead&limit=50` | `{ ok, generatedAt, sort, limit, total, rows: ProcessRow[] }` |
| GET | `/systeminfo/api/process-detail?pid=123` | `{ ok, generatedAt, ...ProcessDetail }`；进程不存在 `404 process-not-found`，`pid` 非法 `400 invalid-pid` |
| GET | `/systeminfo/api/energy?limit=20` | `{ ok, generatedAt, ...EnergySnapshot }` |
| GET | `/systeminfo/api/disks` | `{ ok, generatedAt, disks: DiskRow[] }` |
| GET | `/systeminfo/api/cpu` | `{ ok, generatedAt, ...CpuSnapshot }` |
| GET | `/systeminfo/api/memory` | `{ ok, generatedAt, ...MemorySnapshot }` |
| GET | `/systeminfo/api/gpu` | `{ ok, generatedAt, ...GpuSnapshot }` |
| GET | `/systeminfo/api/users` | `{ ok, generatedAt, users: UserRow[] }` |
| GET | `/systeminfo/api/health` | `{ ok, name, version, pid, uptimeSec, platform, generatedAt }` |
| POST | `/systeminfo/api/kill` | 结束进程（进程表最后一列「操作 / STOP」）：body `{ pid }`，额外要求请求头 `x-dsh-systeminfo-action: kill` 与 `content-type: application/json`。成功 `{ ok, pid, signal: 'SIGTERM'\|'SIGKILL', exited }`（SIGTERM 后 2s 未退出则升级 SIGKILL）；`400 invalid-pid/invalid-json/missing-action/unsupported-media-type`、`403 forbidden/protected-process/not-permitted`（PID 1、宿主自身及其祖先一律拒绝）、`404 process-not-found`、`500 kill-failed`。这是路由唯一的非 GET/HEAD 例外：仅限 loopback 对端 + loopback Host，并拒绝 `sec-fetch-site: cross-site/same-site` 与非 loopback `Origin` |

页面侧约定：HTML 里所有 API 相对路径都从 `location.pathname` 推导或以 `/systeminfo/api/...`
绝对路径请求；支持 `?embed=1`（去掉页面外边距/头部大标题，适配 iframe）与
`?theme=dark|light`（默认跟随 `prefers-color-scheme`）。页面**不得引用任何外部 CDN / 字体**。

## 6. 数据模型（所有字节字段为 number；时间 ISO 字符串）

> 百分比约定：`cpu.userPercent/systemPercent/idlePercent/nicePercent`、`memory.usedPercent`、
> `gpu.utilizationPercent`、`disk.usedPercent` 等占比字段为 0–100（保留 1 位小数）。
> 例外：`ProcessRow.cpuPercent` 是进程 CPU 占用率，多线程进程可 **>100**（如 170.1）；
> `cpu.loadPercent = loadAvg[0]/cpuCount*100` 在过载时也可 **>100**，两者按原值输出、不做钳制。
> Windows 没有 load-average 计数器（`os.loadavg()` 恒为 `[0,0,0]`），此时 `loadAvg` 为 `null`，
> `loadPercent` 取实测 CPU 总体占用。

```ts
interface SystemSnapshot {
  ok: true
  generatedAt: string
  durationMs: number
  host: {
    hostname: string; platform: string; release: string; arch: string
    model: string | null             // 友好机型名（macOS: SPHardwareDataType machine_name，如 "MacBook Pro"；Windows: Win32_ComputerSystem.Model）
    modelIdentifier: string | null   // 硬件标识（macOS: "Mac17,9"；Windows: "Manufacturer Model"）
    uptimeSec: number; bootTime: string | null
    nodeVersion: string; cpuModel: string; cpuCount: number; physicalCpuCount: number | null
  }
  cpu: CpuSnapshot
  memory: MemorySnapshot
  gpu: GpuSnapshot
  energy: EnergySnapshot          // 不含 processes 字段时为缩略版
  processes: ProcessRow[]         // 按 processSort 排序的 top-N
  processSummary: { total: number; running: number; sleeping: number; threads: number }
  users: UserRow[]
  disks: DiskRow[]
  errors: Array<{ source: string; message: string }>
}

interface CpuSnapshot {
  usagePercent: number; userPercent: number; systemPercent: number; idlePercent: number
  nicePercent: number
  loadAvg: [number, number, number] | null  // Windows 无 load average，为 null
  loadPercent: number                       // loadAvg[0] / cpuCount * 100；Windows 为 CPU 总体占用
  perCore: Array<{
    index: number; usagePercent: number; userPercent: number; systemPercent: number
    idlePercent: number; nicePercent: number
  }>
  temperatureC: number | null               // 拿不到就 null
  source: string                            // 'os.cpus' | 'procfs' | ...
}

interface MemorySnapshot {
  totalBytes: number; usedBytes: number; freeBytes: number; availableBytes: number
  usedPercent: number
  wiredBytes: number | null; activeBytes: number | null; inactiveBytes: number | null
  compressedBytes: number | null; cachedBytes: number | null
  swapTotalBytes: number | null; swapUsedBytes: number | null; swapFreeBytes: number | null
  pressurePercent: number | null
  source: string
}

interface GpuSnapshot {
  available: boolean
  utilizationPercent: number | null          // 多 GPU 取最大
  devices: Array<{
    name: string; coreCount: number | null
    utilizationPercent: number | null
    rendererUtilizationPercent: number | null
    tilerUtilizationPercent: number | null
    memoryUsedBytes: number | null             // 显存/统一内存占用
    memoryAllocatedBytes: number | null
    memoryTotalBytes: number | null
    temperatureC: number | null
    source: string
  }>
  displays: Array<{ name: string; resolution: string | null; refreshHz: number | null }>
}

interface EnergySnapshot {
  available: boolean
  powerSource: 'AC' | 'Battery' | 'UPS' | 'Unknown'
  batteryPercent: number | null
  charging: boolean | null
  timeRemainingMin: number | null
  batteryWatts: number | null                // 电池功率（W），放电方向取正
  systemPowerWatts: number | null            // 电源/整机输入功率（W）
  systemLoadWatts: number | null             // SoC/系统负载功率（W）
  thermalPressure: 'nominal' | 'fair' | 'serious' | 'critical' | null
  processes: ProcessRow[]                    // 按 powerImpact 降序
  source: string
}

interface ProcessRow {
  pid: number; ppid: number | null; user: string; command: string; name: string
  cpuPercent: number; memoryPercent: number; rssBytes: number; vsizeBytes: number | null
  powerImpact: number | null                 // macOS: top 的 POWER 列（0–100+ 的能耗影响值）；Windows: 按 CPU 占比估算（同时置 powerEstimated: true）
  threads: number | null; state: string | null; elapsed: string | null
  diskReadBytes: number | null               // 进程累计读取磁盘字节数；macOS: proc_pid_rusage ri_diskio_bytesread（其他用户进程 EPERM → null）；Linux: /proc/[pid]/io read_bytes
  diskWriteBytes: number | null              // 进程累计写入磁盘字节数；macOS: proc_pid_rusage ri_diskio_byteswritten（同上）；Linux: /proc/[pid]/io write_bytes
}

interface UserRow {
  name: string; terminal: string; loginTime: string | null
  idle: string | null; host: string | null
}

interface ProcessDetail extends ProcessRow {
  uid: number; startedAt: string | null; cpuTime: number | null
  cmdline: string; argv: string[]            // 完整启动命令（ps -ww args=，不做终端宽度截断）
}

interface DiskRow {
  mount: string; device: string; filesystem: string
  totalBytes: number; usedBytes: number; freeBytes: number; usedPercent: number
  removable: boolean; internal: boolean | null
}
```

`processes` 的排序口径：

- `cpu`：`cpuPercent` 降序；
- `memory`：`rssBytes` 降序；
- `power`：`powerImpact` 降序（无该数据时退化为 `cpuPercent`）；
- `diskWrite`：`diskWriteBytes` 降序（无该数据时退化为 `cpuPercent`）；
- `diskRead`：`diskReadBytes` 降序（无该数据时退化为 `cpuPercent`）。

## 7. macOS 数据源（本机验证过，host-metrics 可直接用；必须有超时/失败兜底）

- CPU 每核：`node:os` 的 `os.cpus()` 两次采样求差值（本机 15 核可用）；load：`os.loadavg()`；
- 系统 CPU 汇总：`top -l 1 -n 0 -F` 的 `CPU usage:` 行（可选，或由每核差值汇总）；
- 内存：`os.totalmem()` + `vm_stat`（wired/active/inactive/compressed）+ `sysctl -n vm.swapusage`；
- GPU：`ioreg -r -d 1 -w 0 -c IOAccelerator` 的 `PerformanceStatistics`
  （`Device Utilization %`、`Renderer Utilization %`、`Tiler Utilization %`、
  `Alloc system memory`、`In use system memory`）；GPU 名称/核数/显示器：
  `system_profiler SPDisplaysDataType -json`（慢，缓存 60s）；
- 进程：`ps -Ao pid,ppid,user,%cpu,%mem,rss,vsz,etime,state,comm`（快，缓存 ~1.5s）；
- 每进程累计磁盘 I/O：`top` 在 macOS 上**没有**每进程磁盘列（`-stats` 不接受 diskreads/diskwrites），
  `iotop` 需要 dtrace 权限，因此用 `libproc` 的 `proc_pid_rusage(pid, RUSAGE_INFO_V4, ...)`：
  `ri_diskio_bytesread` / `ri_diskio_byteswritten` 即进程维度累计读写字节（无需 sudo，556/894 个 pid
  可读，其余为系统/权限受限进程，保持 `null`，UI 显示 `—` 并在 tooltip 注明「该进程磁盘计数不可用，
  通常是需要更高权限读取其他用户的进程」）。缺点是每次插件进程启动需 `clang` 编译一次探针
  （约 1s，缓存到临时目录、进程内复用）；编译失败时降级为全 `null` 并在 `errors[]` 记录一次。
  **权限实测**：`proc_pid_rusage` 对 current uid 的进程可读，对其他用户（root/system）返回 `EPERM`
  （337/909 个 pid），因此按 CPU 排序时靠前的长期系统进程常显示 `—`；按 `diskWrite`/`diskRead`
  排序时排在前面的是磁盘量大的用户进程，显示正常。
- 能耗/功率：`pmset -g batt`；`ioreg -rn AppleSmartBattery` 的 `PowerTelemetryData`
  （`SystemPowerIn` mW、`SystemLoad` mW、`BatteryPower` mW、`SystemVoltageIn` mV）；
- 每进程能耗：`top -l 2 -n 40 -o power -stats pid,command,power,cpu,mem,user[,th]`（两次采样才得到非零 POWER；
  **实测 2.1–4.5s**，因此该命令超时放宽到 8s 并缓存 5s）。`#TH` 列可能因 `-stats` 不被支持而缺失：
  解析器必须同时支持「带 #TH」与「不带 #TH」两种列布局，且**超时不得永久降级**到不带 #TH 的布局
  （超时下次重试带 #TH；只有明确的字段不支持才降级）；
- 磁盘：`df -k -P`（解析 mount/device/总量/已用/可用）+ `mount`（提供文件系统类型）。
  必须过滤伪/辅助挂载：`devfs`、`autofs`、`map`、零大小 `map auto_home`，以及 APFS 辅助卷
  `/System/Volumes/{VM,Preboot,Update,xarts,iSCPreboot,Hardware,Data/home}`；保留 `/`、
  `/System/Volumes/Data`（APFS 真实数据卷）与所有 `/Volumes/*`。`DiskRow.filesystem` 填文件系统
  类型（`apfs`/`hfs`/`exfat`…，由 `mount` 按挂载点关联），而不是设备路径；
- 慢探测（`system_profiler SPHardwareDataType SPDisplaysDataType -json`）：15s 超时、成功缓存 60s、
  失败缓存 10s，后台 stale-while-revalidate，绝不能阻塞首个 snapshot；
- 用户：`who -u`（解析 name/tty/login time/idle）。

每条命令都必须：设置超时（常规 1.5–3s；`top -l 2`、`system_profiler` 等天然慢命令见上面各自的放宽值）、
失败不抛到 snapshot、输出上限（避免超大输出）、
`maxBuffer` 足够。不要用 `sudo`。采集失败必须进入 `snapshot.errors[]`（不能静默吞掉），
并且失败结果不得按成功缓存整个 TTL。

Linux 兜底：`/proc/stat`、`/proc/meminfo`、`/proc/pressure/memory`（PSI，可选）、`/proc/[pid]/io`（进程磁盘 IO，只可读同 uid 进程）、
`ps`、`/sys/class/thermal`（CPU 温度）、`/sys/class/power_supply`（电池/市电）、`nvidia-smi`（可选）、
`df -k -P`、`who`。拿不到的字段置 `null`。

Windows（`src/host/platform/windows.js`）：没有 procfs / `ps` / `top`，因此分两类来源：

- **慢变事实一次取回**：一段 PowerShell 脚本查询 CIM/WMI（`Win32_ComputerSystem`、
  `Win32_Processor`、`Win32_OperatingSystem`、`Win32_VideoController`、`Win32_LogicalDisk`
  （仅 `DriveType` 2/3）、`Win32_Battery`、`root/wmi BatteryStatus`），输出一个压缩 JSON，
  缓存 5s、超时 10s；脚本显式设置 `[Console]::OutputEncoding = UTF8`（Windows PowerShell 默认
  按 OEM 代码页输出会乱码）。这样一次 snapshot 只付一次 PowerShell 启动成本。
- **进程表**：`Get-Process`（比 `Win32_Process` 快得多）取 `Id/Name/CPU/WorkingSet64/
  VirtualMemorySize64/UserName/Threads`；`CPU` 是累计 CPU 秒，用两次采样差值除以采样间隔得到
  `cpuPercent`（首次快照补一次 300ms 的冷采样，避免全 0）。`ppid` 为 `null`，`user` 在非提权时
  为 `unknown`，`state` 由 CPU 占用推导（Running/Sleeping），`elapsed` 为 `null`。
- **可选探测**：`nvidia-smi --query-gpu=... --format=csv,noheader,nounits` 提供 GPU 利用率 /
  显存 / 温度；`quser` 提供交互会话，失败回退 `Win32_ComputerSystem.UserName`（terminal 为
  `console`）。两者缺失都不算错误、不写入 `errors[]`。
- **每进程能耗**：Windows 没有文档化的按进程能耗 API，`collectPower` 返回**估算值**：
  把进程 CPU 占比归一到逻辑 CPU 容量，在 4W（空闲）与 45W（满载）之间缩放，再按 CPU 占比分给
  各进程；每行带 `powerEstimated: true`，仪表盘把排行标题标为「能耗影响估值」。这是估算，
  不是实测，文档与 UI 都必须如实标注。
- **命令解析**：`util.resolveCommand` 在 win32 下搜索 `%SystemRoot%\System32`、
  `WindowsPowerShell\v1.0`、`Wbem`、NVIDIA NVSMI 目录，并补 `.exe`/`.com` 后缀。
- Windows 不采集 CPU/GPU 温度（插件不使用管理员权限），相关字段为 `null`。

## 8. Client（GUI）bundle 契约

`src/client.js` 是**手写**的 ModuleLoader bundle，格式必须与已安装插件一致：

```js
window.__ModuleLoader__.load({
  id: 'dsh-systeminfo',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    const React = require('react')
    // ... exports.apply / exports.inject ...
    return module.exports
  },
})
```

- 只允许 `require('react')`（必要时 `react-dom`、`react/jsx-runtime`），不得 import 其他包；
- 导出 `inject = ['slots']`（可选再含 `'theme'`），`apply(ctx)` 中用
  `ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({ name, id: 'systeminfo', order: 90, label: '系统信息' }, IconButton))`；
- 图标按钮点击后打开**自管理的 fixed 弹层**（`ReactDOM.createPortal` 到 `document.body`），
  弹层内是 `<iframe src="/systeminfo/?embed=1&theme=dark|light">`，头部有刷新、关闭按钮；
  ESC 与点击遮罩关闭；
  焦点管理、`aria` 属性、`prefers-reduced-motion` 都要照顾；
- 主题：读取 `document.documentElement` 的 `data-theme` / `class` 或 `matchMedia('(prefers-color-scheme: dark)')`，
  传给 iframe 的 `theme` 参数；
- 弹层 CSS 用注入 `<style>` 的方式，类名统一 `dsh-sysinfo-` 前缀，z-index 高于普通界面
  （参考已安装插件用 2147483000 级别）；
- 清理必须通过 `ctx.effect(...)` 注册（卸载时移除样式与全局监听）；`apply` 的返回值不是 Cordis 的清理契约，可为 `undefined`；
- 不允许 `eval`、动态远程加载。

## 9. 验收标准

1. `node scripts/build.mjs` 成功，`lib/` 产物齐全；
2. `node scripts/test.mjs` 全绿（采集器单测 + HTTP 端到端测试用 mock webServer）；
3. 安装进 desktop profile 后：
   - `curl http://127.0.0.1:<port>/systeminfo/api/health` 返回 200；
   - `curl .../systeminfo/api/snapshot` 数据字段完整、数值合理；
   - `curl .../systeminfo/` 返回 HTML；
   - 浏览器打开页面可正常渲染并自动刷新（headless Chrome 截图人工核对）；
   - GUI 左侧栏底部出现按钮，点击弹层内嵌页面正常；
4. 另一个“消费者插件”写法在 README 中给出，并实际验证 `ctx.systemInfo.snapshot()` 可调用；
5. `README.md` / `README.zh.md` 含安装、配置、接口、服务调用示例。
