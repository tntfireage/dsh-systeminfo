# dsh-systeminfo

<img src="assets/icon-180.png" width="72" height="72" alt="dsh-systeminfo icon" align="right" />

一个 DeepSeek Harness（DSH）插件：把当前机器的关键系统信息做成**实时仪表盘**——
整体 / 每核 CPU、内存、GPU、登录用户、活跃进程、按进程能耗、磁盘占用。

提供三种访问方式：

| 方式 | 入口 | 适合 |
|---|---|---|
| **浏览器网页** | `http://127.0.0.1:<Web 端口>/systeminfo/` | 直接打开、投屏、长期观察 |
| **DSH GUI 内嵌** | 左侧栏底部「系统信息」图标 → 弹层 | 边用 Harness 边看 |
| **Host 服务** | 其他插件 `inject: ['systemInfo']` | 程序化读取指标 |

零第三方运行时依赖：Host 半只用 `node:*` 内置模块；浏览器半只 `require('react')`；仪表盘是纯静态 HTML/CSS/JS，可离线运行。

## 功能

- **CPU**：整体利用率环、用户/系统/空闲/温度、1/5/15 分钟 load average、全部逻辑核心的逐核热力柱；
- **内存**：总量/已用、wired / active / compressed / cached / free 堆叠条、swap、内存压力；
- **GPU**：平台可提供时展示利用率、显存、温度与输出显示器（macOS 走 `ioreg`；Windows 走 CIM + 可选 `nvidia-smi`）；
- **能耗**：整机输入功率、系统负载功率、电池电量/功率/剩余时间、充电状态、热压（平台提供时）；
- **登录用户**：`who -u` 会话列表（终端、登录时间、空闲时长）；
- **活跃进程**：默认按 CPU 排序，可切换按内存、按能耗；带搜索、数量选择、占比条；
- **进程操作**：表格最后一列「操作」提供 **STOP** 按钮——4 秒内点两次确认后由 Host 结束该进程
  （先 `SIGTERM`，2 秒未退出再 `SIGKILL`），右下角给出成功/失败提示；PID 1、DSH 宿主自身及其祖先受保护；
- **能耗排行**：按进程的能耗影响排序（macOS 为 `top` POWER 实测值；Windows 为 CPU 占比估算值，界面会标注「估值」）；
- **磁盘**：各卷已用/总量/可用、占用条、85%/95% 告警配色；
- **主机信息**：机型、CPU 型号、核心数、系统版本、Node 版本、启动时间、运行时长。

仪表盘默认跟随系统深浅色，也支持 `?theme=dark|light`；GUI 内嵌时按 DSH 主题自动切换。
数据每 2 秒刷新（能耗 5 秒、磁盘 10 秒），页面隐藏时自动暂停轮询。

## 截图

浏览器仪表盘（深色）：

![浏览器仪表盘（深色）](docs/screenshots/dashboard-dark.png)

DSH GUI 内嵌（点击左侧栏底部「系统信息」）：

![DSH GUI 内嵌仪表盘](docs/screenshots/gui-modal.png)

## 安装

要求：DSH ≥ 0.2.0，Node ≥ 20。macOS（Apple Silicon / Intel）与 Windows 10/11 为第一优先级平台；Linux 为尽力而为的兜底实现；其他平台只提供通用指标。

### 方式 A：从 GitHub 安装（推荐）

```sh
dsh plugin --profile desktop add github:tntfireage/dsh-systeminfo
```

（把 `desktop` 换成你在用的 profile 名；`dsh web` 用户通常是 `web`。）
仓库内已提交构建产物 `lib/`，安装后即可直接启用，无需再执行构建。

也可以在 **设置 → 插件 → 插件列表 → 安装插件** 里填入
`https://github.com/tntfireage/dsh-systeminfo`。

### 方式 B：安装本地目录（开发/离线）

1. 打开 **设置 → 插件 → 插件列表 → 安装插件**；
2. 填入本地路径 `<path-to-dsh-systeminfo>`（或该目录打包后的 `file:` 路径）；
3. 启用后刷新页面，左侧栏底部会出现「系统信息」图标。

或命令行：

```sh
dsh plugin --profile desktop add <path-to-dsh-systeminfo>
```

### 方式 C：在 profile 里手工声明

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

插件被启用后，Host 启动时会自动挂载路由并在浏览器当前 Host 的端口上提供页面。

## 使用

### 浏览器仪表盘

打开 Web GUI 的地址，把路径换成 `/systeminfo/`，例如：

```
http://127.0.0.1:63405/systeminfo/
```

也可以用 GUI 弹层右上角的「在浏览器打开」。页面是公开路由（Security 一节说明），无需登录 Cookie。
快捷操作：`R` 立即刷新、主题按钮切换深浅色、进程区可搜索 / 切换排序 / 调整条数。

### 配置

在 profile 的 `cordis.patch.yml` 里覆盖（全部可省略）：

```yaml
- id: dsh-systeminfo
  config:
    basePath: /systeminfo       # 路由前缀，不要以 / 结尾
    refreshMs: 2000             # 页面轮询周期（保留字段）
    sampleMs: 1000              # CPU / 进程采样周期
    energySampleMs: 5000        # 能耗采样周期
    maxProcesses: 200           # 进程接口最多返回条数
    publicDashboard: true       # 页面/API 公开（仅监听 loopback 时）
```

### 给其他插件调用的服务

```js
export const inject = ['systemInfo']

export function apply(ctx) {
  ctx.effect(() => {
    const timer = setInterval(async () => {
      const snapshot = await ctx.systemInfo.snapshot({ processLimit: 10, processSort: 'cpu' })
      console.log(snapshot.cpu.usagePercent, snapshot.memory.usedPercent, snapshot.energy.systemPowerWatts)
    }, 5000)
    timer.unref?.()
    return () => clearInterval(timer)
  })
}
```

完整服务接口：

```ts
ctx.systemInfo.snapshot({ processLimit?, processSort? })  // Promise<SystemSnapshot>
ctx.systemInfo.processes({ sort?, limit? })              // Promise<ProcessRow[]>
ctx.systemInfo.energy({ limit? })                        // Promise<EnergySnapshot>
ctx.systemInfo.disks()                                   // Promise<DiskRow[]>
ctx.systemInfo.cpu()                                     // Promise<CpuSnapshot>
ctx.systemInfo.memory()                                  // Promise<MemorySnapshot>
ctx.systemInfo.gpu()                                     // Promise<GpuSnapshot>
ctx.systemInfo.users()                                   // Promise<UserRow[]>
```

字段定义见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) §6；`snapshot()` 永不 reject，失败字段为 `null` 并记录在 `snapshot.errors[]`。
可运行的消费者示例见 [`examples/consumer-plugin/`](examples/consumer-plugin/)。

### HTTP API

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/systeminfo/` | 仪表盘页面 |
| GET | `/systeminfo/api/health` | 健康检查 + 插件版本 |
| GET | `/systeminfo/api/snapshot?processLimit=20&processSort=cpu` | 完整快照 |
| GET | `/systeminfo/api/processes?sort=cpu\|memory\|power&limit=50` | 进程列表 |
| GET | `/systeminfo/api/energy?limit=20` | 系统功率 + 进程能耗 |
| GET | `/systeminfo/api/disks` | 磁盘卷 |
| GET | `/systeminfo/api/cpu` `/memory` `/gpu` `/users` | 单项指标 |
| POST | `/systeminfo/api/open` | 让 Host 用系统默认浏览器打开仪表盘（仅 loopback，GUI 内「在浏览器打开」按钮用） |
| POST | `/systeminfo/api/kill` | 结束进程（进程表「操作 / STOP」用）：body `{"pid":123}` + 请求头 `x-dsh-systeminfo-action: kill`；SIGTERM→2s 后 SIGKILL；PID 1/宿主自身及祖先受保护，仅 loopback |

```sh
curl -s http://127.0.0.1:63405/systeminfo/api/snapshot | jq '.cpu.usagePercent, .memory.usedPercent, .processes[0]'
curl -s -X POST http://127.0.0.1:63405/systeminfo/api/open   # 在默认浏览器打开仪表盘
curl -s -X POST -H 'content-type: application/json' -H 'x-dsh-systeminfo-action: kill' \
     -d '{"pid":12345}' http://127.0.0.1:63405/systeminfo/api/kill   # 结束进程
```

响应均为 `application/json; charset=utf-8` + `cache-control: no-store`；只接受 GET/HEAD（405 + `allow`，`POST /api/open`、`POST /api/kill` 除外），未知路径 404，非法查询参数 400。

## 数据来源（macOS）

| 指标 | 来源 |
|---|---|
| 逐核 CPU | `os.cpus()` 两次采样差值 |
| Load / 内存压力 | `os.loadavg()`、`memory_pressure -Q` |
| 内存构成 / swap | `vm_stat`、`sysctl vm.swapusage` |
| 进程 | `ps -Ao pid,ppid,user,%cpu,%mem,rss,vsz,etime,state,comm` |
| 每进程能耗 | `top -l 2 -o power -stats pid,command,power,cpu,mem,user`（按 pid 合并） |
| GPU | `ioreg -c IOAccelerator` 的 `PerformanceStatistics`；显示器 `system_profiler SPDisplaysDataType`（60s 缓存） |
| 能耗 / 电池 | `pmset -g batt`、`ioreg -rn AppleSmartBattery` 的 `PowerTelemetryData`（mW → W） |
| 磁盘 | `df -k -P` + `mount`（过滤 devfs / APFS 系统辅助卷，保留 `/`、`/System/Volumes/Data`、`/Volumes/*`） |
| 用户 | `who -u` |

所有外部命令都有 1.5–3s 超时、输出上限、绝对路径解析（不依赖 GUI 的 `PATH`）和失败降级；
不使用 `sudo`。拿不到的字段为 `null`（例如无 root 时的 CPU 温度），仪表盘显示 `—`。

## 数据来源（Windows）

| 指标 | 来源 |
|---|---|
| 逐核 CPU | `os.cpus()` 两次采样差值 |
| 内存 / 页面文件 | `Win32_OperatingSystem` 的 TotalVisibleMemorySize / FreePhysicalMemory、SizeStoredInPagingFiles / FreeSpaceInPagingFiles |
| 进程 | `Get-Process`（Name/CPU/WorkingSet64/VirtualMemorySize64/UserName/Threads）；`CPU` 为累计 CPU 秒，用两次采样差值算 `cpuPercent` |
| 每进程能耗 | **估算**：CPU 占比在 4W（空闲）–45W（满载）间缩放后按占比分摊，行上带 `powerEstimated: true`（Windows 无文档化的按进程能耗 API） |
| GPU | `Win32_VideoController` + 可选 `nvidia-smi`（利用率/显存/温度） |
| 能耗 / 电池 | `Win32_Battery` + `root/wmi BatteryStatus`（DischargeRate mW → W、PowerOnline） |
| 磁盘 | `Win32_LogicalDisk`（仅 DriveType 2/3，即固定盘与可移动盘） |
| 用户 | `quser`（会话名/ID/状态/空闲/登录时间），失败回退 `Win32_ComputerSystem.UserName` |

慢变事实由**一段** PowerShell 脚本一次性查询 CIM 并输出 JSON（缓存 5s、超时 10s），避免每个指标各起一次
PowerShell；脚本显式设置 UTF-8 输出，避免中文/日文 Windows 的 OEM 代码页乱码。`nvidia-smi`、`quser`
缺失不算错误、不写入 `errors[]`。Windows 侧不采集 CPU/GPU 温度（不使用管理员权限）。

## 安全与隐私

- Web 路由默认公开，但 Web 服务器只监听 loopback（`127.0.0.1`）；数据不会离开本机。
- 若把 DSH 绑定到非 loopback 地址，请设置 `publicDashboard: false`（当前实现会拒绝对非本机对端的请求），或自行在反向代理层加认证。
- 插件不写磁盘、不发起外部网络请求、不执行用户输入拼接的命令（所有命令行参数均为常量，查询参数只用于排序/数量/校验）。

## 开发

```sh
node scripts/build.mjs           # 把 src/host + src/client.js + src/web 复制进 lib/（并做静态检查）
node scripts/test.mjs            # 单元 + 路由 + 打包契约测试
node scripts/windows-smoke.mjs   # Windows live 采集 smoke（其他平台自动跳过）
node scripts/verify.mjs http://127.0.0.1:63405   # 已安装实例的 e2e 契约验证
node scripts/verify.mjs http://127.0.0.1:63405 --probe  # 含消费者示例路由
```

目录结构与成员职责见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)。

**改完代码如何生效**：`node scripts/build.mjs` 之后，到「设置 → 插件」把 `dsh-systeminfo`
**禁用再启用**一次（Host 半会即时重载，无需重启 DSH），然后刷新 GUI 页面（客户端 bundle 随之更新）。
只有首次安装（新包解析）才需要重启应用。仓库中的 `lib/` 是提交好的构建产物，保证从 GitHub
安装即可直接用；修改 `src/` 后记得重新 build 并提交 `lib/`。

「在浏览器打开」的实现：Host 提供 `POST /systeminfo/api/open`，由 Host 进程调用系统浏览器启动器
（macOS `open` / Linux `xdg-open` / Windows `start`），因为 DSH GUI 跑在 Electron 里，
渲染进程的 `window.open` 会被主进程拦截；普通浏览器里仍使用原生新标签页。
该路由只接受 loopback 对端与 loopback Host，目标固定为请求自身 origin，并有 1.2s 冷却。

### Windows CI

GitHub Actions 在真实 `windows-latest` runner 上跑全量测试和 live 采集 smoke：

<https://github.com/tntfireage/dsh-systeminfo/actions/workflows/windows.yml>

在 Windows 本机复现：

```sh
node scripts/test.mjs
node scripts/build.mjs
node scripts/windows-smoke.mjs
```

`windows-smoke.mjs` 直接调用构建后的采集器读取本机真实数据（CIM、`Get-Process` CPU 差值、
磁盘、用户），把采集结果以 JSON 打印；任一核心数据源为空或报错即失败。非 Windows 平台会打印
`skipped` 并以 0 退出。

## 已知限制

- macOS 上 CPU 温度、GPU 温度、热压等级需要 root（`powermetrics`），默认显示 `—`；
- 每进程能耗在 macOS 为实测值；Windows 为按 CPU 占比的**估算值**（`powerEstimated: true`）；Linux 上能耗排序降级为 CPU 排序；
- Apple Silicon 统一内存没有"显存总量"，GPU 卡只显示已用/已分配；
- Windows 没有 load average（`os.loadavg()` 恒为 `[0,0,0]`），负载条改显示 CPU 总体占用，`loadAvg` 为 `null`；
- Linux 支持为尽力而为：procfs/sysfs、`nvidia-smi`（如安装）、`df`、`who`，缺失项为 `null`；
- Windows 不采集 CPU/GPU 温度；非提权时其他用户的进程 `user` 可能为 `unknown`。

## License

MIT