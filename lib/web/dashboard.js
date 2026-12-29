/* ==========================================================================
   dsh-systeminfo · 仪表盘脚本
   纯 ES2022，零依赖、零构建。所有数值都经过防御性格式化（绝不渲染 NaN/undefined）。
   ========================================================================== */
'use strict';

(function () {
  /* ------------------------------ 1. 工具 ------------------------------ */

  var DASH = '—';

  function num(value) {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
  }

  function isNum(value) {
    return num(value) !== null;
  }

  function clamp(value, min, max) {
    return Math.min(max, Math.max(min, value));
  }

  function textOr(value) {
    if (value === null || value === undefined) return DASH;
    var text = String(value).trim();
    return text ? text : DASH;
  }

  function pct(value, digits) {
    var n = num(value);
    if (n === null) return DASH;
    return n.toFixed(digits === undefined ? 1 : digits) + '%';
  }

  function watts(value) {
    var n = num(value);
    return n === null ? DASH : n.toFixed(1) + ' W';
  }

  function intText(value) {
    var n = num(value);
    return n === null ? DASH : String(Math.round(n));
  }

  var BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];

  /** 人类可读字节数，例如 51539607552 -> "48 GB"。 */
  function bytes(value) {
    var n = num(value);
    if (n === null || n < 0) return DASH;
    if (n === 0) return '0 B';
    var unit = 0;
    var scaled = n;
    while (scaled >= 1024 && unit < BYTE_UNITS.length - 1) {
      scaled /= 1024;
      unit += 1;
    }
    var digits = unit === 0 || scaled >= 100 ? 0 : 1;
    return scaled.toFixed(digits).replace(/\.0$/, '') + ' ' + BYTE_UNITS[unit];
  }

  /** 秒数 -> "3 天 4 小时" / "12 分 34 秒"。 */
  function duration(seconds) {
    var n = num(seconds);
    if (n === null || n < 0) return DASH;
    var total = Math.floor(n);
    var days = Math.floor(total / 86400);
    var hours = Math.floor((total % 86400) / 3600);
    var minutes = Math.floor((total % 3600) / 60);
    var secs = total % 60;
    if (days > 0) return days + ' 天 ' + hours + ' 小时';
    if (hours > 0) return hours + ' 小时 ' + minutes + ' 分';
    if (minutes > 0) return minutes + ' 分 ' + secs + ' 秒';
    return secs + ' 秒';
  }

  function toDate(value) {
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
    if (typeof value === 'string' && value) {
      var parsed = new Date(value);
      return Number.isNaN(parsed.getTime()) ? null : parsed;
    }
    return null;
  }

  function pad2(value) {
    return value < 10 ? '0' + value : String(value);
  }

  /** 本地时间 HH:MM:SS，异常输入返回 "—"。 */
  function timeText(value) {
    var date = toDate(value);
    if (!date) return DASH;
    return pad2(date.getHours()) + ':' + pad2(date.getMinutes()) + ':' + pad2(date.getSeconds());
  }

  /** 本地时间 MM-DD HH:MM（跨年补年份）。 */
  function dateTimeText(value, withSeconds) {
    var date = toDate(value);
    if (!date) return DASH;
    var yearPrefix = date.getFullYear() === new Date().getFullYear() ? '' : date.getFullYear() + '-';
    var base = yearPrefix + pad2(date.getMonth() + 1) + '-' + pad2(date.getDate()) + ' ' +
      pad2(date.getHours()) + ':' + pad2(date.getMinutes());
    if (withSeconds) base += ':' + pad2(date.getSeconds());
    return base;
  }

  /** 分钟数 -> "2 小时 23 分"。 */
  function minutesText(value) {
    var n = num(value);
    if (n === null || n < 0) return DASH;
    var hours = Math.floor(n / 60);
    var minutes = Math.round(n % 60);
    if (hours > 0 && minutes > 0) return hours + ' 小时 ' + minutes + ' 分';
    if (hours > 0) return hours + ' 小时';
    return minutes + ' 分钟';
  }

  function levelClass(value, warnAt, hotAt) {
    var n = num(value);
    if (n === null) return 'lvl-none';
    if (n >= hotAt) return 'lvl-hot';
    if (n >= warnAt) return 'lvl-warn';
    return 'lvl-ok';
  }

  function setText(node, text) {
    if (!node) return;
    if (node.textContent !== text) node.textContent = text;
  }

  function getById(id) {
    return document.getElementById(id);
  }

  /* --------------------------- 2. 静态字典 ------------------------------ */

  var PLATFORM_LABELS = {
    darwin: 'macOS',
    linux: 'Linux',
    win32: 'Windows',
    freebsd: 'FreeBSD',
    openbsd: 'OpenBSD',
    sunos: 'SunOS',
  };

  var POWER_SOURCE_LABELS = {
    AC: '电源适配器',
    Battery: '电池',
    UPS: 'UPS',
    Unknown: '未知',
  };

  var THERMAL_LABELS = {
    nominal: { label: '正常', cls: 'is-ok' },
    fair: { label: '偏高', cls: 'is-warn' },
    serious: { label: '严重', cls: 'is-warn' },
    critical: { label: '危险', cls: 'is-danger' },
  };

  var SOURCE_LABELS = {
    snapshot: '系统快照',
    processes: '进程列表',
    energy: '能耗数据',
    health: '健康检查',
  };

  function platformLabel(platform) {
    var key = String(platform || '').toLowerCase();
    return PLATFORM_LABELS[key] || (platform ? String(platform) : '未知系统');
  }

  /* ------------------------ 3. 路径与运行状态 --------------------------- */

  /** 从 location.pathname 推导 API 前缀（兼容挂载在任意子路径）。 */
  var BASE = (function deriveBase() {
    var path = location.pathname || '/';
    path = path.replace(/\/(?:index|dashboard)\.html?$/i, '');
    path = path.replace(/\/+$/, '');
    return path === '/' || path === '.' ? '' : path;
  })();

  function apiPath(suffix) {
    return BASE + suffix;
  }

  var state = {
    snapshot: null,
    processes: null,
    processRows: [],
    energy: null,
    health: null,
    sort: 'cpu',
    limit: 50,
    search: '',
    firstReady: false,
    lastGoodAt: 0,
    detail: null,
  };

  var dom = {};
  var DOM_IDS = [
    'hostName', 'hostMeta', 'uptime', 'refreshedAt', 'latency', 'refreshBtn', 'themeBtn',
    'liveChip', 'liveText', 'banner', 'bannerTitle', 'bannerDetail',
    'bannerRetry', 'bannerClose', 'statsRegion', 'cpuSourceTag', 'cpuGauge', 'cpuRing',
    'cpuPct', 'cpuUser', 'cpuSys', 'cpuIdle', 'cpuTemp', 'load1', 'load5', 'load15',
    'loadBar', 'loadPercent', 'coreCount', 'cores', 'memSourceTag', 'memPressureChip',
    'memUsed', 'memTotal', 'memPct', 'memStack', 'memLegend', 'memAvailable', 'memInactive',
    'swapBar', 'swapText',
    'gpuSourceTag', 'gpuGauge', 'gpuRing', 'gpuPct', 'gpuName', 'gpuMem', 'gpuTemp',
    'gpuMemBar', 'gpuMemPct', 'displayCount', 'gpuDisplays', 'energySourceTag', 'sysWatts',
    'battGauge', 'battRing', 'battPct', 'battState', 'sysLoadWatts', 'batteryWatts',
    'powerSource', 'timeRemaining', 'chargeState', 'thermalChip', 'userCount', 'usersList',
    'usersEmpty', 'hostTag', 'factModel', 'factCpu', 'factCores', 'factRelease', 'factNode',
    'factBoot', 'procSummary', 'procTabs', 'procLimit', 'procSearch', 'procTableWrap',
    'procBody', 'procEmpty', 'energySummary', 'energyPanelSource', 'enSystemPower',
    'enSystemLoad', 'enBatteryPower', 'enPowerSource', 'enThermal', 'enBatteryLevel',
    'rankCount', 'energyRank', 'energyEmpty',
    'pluginVersion', 'apiBase', 'generatedAt', 'footerHint', 'srStatus', 'themeColorMeta', 'toast',
    'procDialog', 'procDialogTitle', 'procDialogSub', 'procDialogCmd', 'procDialogFacts',
    'procDialogCopy', 'procDialogClose', 'procDialogDismiss',
  ];

  /* ---------------------------- 4. 数据获取 ----------------------------- */

  var inflight = new Map();
  var failures = new Map();
  var bannerDismissed = false;
  var bannerHideTimer = 0;
  /** 二次确认中的 STOP 目标（{ pid, timer }）；4 秒后自动取消。 */
  var killPending = { pid: null, timer: 0 };
  var KILL_CONFIRM_MS = 4000;
  var toastTimer = 0;

  /**
   * GET JSON。同一 source 同时只允许一个请求（in-flight 守卫）：
   * - 默认遇到进行中的请求直接跳过本轮，避免请求堆积；
   * - force=true（用户操作）会中止旧请求并立即发起新请求。
   */
  async function request(source, path, options) {
    var force = !!(options && options.force);
    var active = inflight.get(source);
    if (active) {
      if (!force) return null;
      active.abort();
    }

    var controller = new AbortController();
    inflight.set(source, controller);

    try {
      var response = await fetch(path, {
        signal: controller.signal,
        cache: 'no-store',
        headers: { accept: 'application/json' },
      });

      if (!response.ok) {
        var httpError = new Error('HTTP ' + response.status);
        httpError.status = response.status;
        throw httpError;
      }

      var data = await response.json();
      if (!data || typeof data !== 'object' || Array.isArray(data)) {
        throw new Error('响应不是有效的 JSON 对象');
      }
      if (data.ok === false) {
        var info = data.error || {};
        throw new Error(info.message || info.code || '接口返回 ok=false');
      }
      return data;
    } finally {
      if (inflight.get(source) === controller) inflight.delete(source);
    }
  }

  function describeError(error) {
    if (!error) return '未知错误';
    if (error.name === 'AbortError') return '请求已取消';
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return '网络已断开';
    if (error instanceof SyntaxError) return '响应解析失败';
    if (error.status === 404) return '接口不存在（HTTP 404）';
    if (typeof error.status === 'number' && error.status >= 500) return '宿主服务错误（HTTP ' + error.status + '）';
    if (error.name === 'TypeError' || error.message === 'Failed to fetch') return '无法连接宿主服务';
    if (typeof error.message === 'string' && error.message && error.message.length <= 120) return error.message;
    return '请求失败';
  }

  function noteFailure(source, error) {
    var message = describeError(error);
    var previous = failures.get(source);
    failures.set(source, { message: message, at: Date.now() });
    if (!previous || previous.message !== message) bannerDismissed = false;
    updateBanner();
    updateLive();
  }

  function clearFailure(source) {
    if (!failures.delete(source)) return;
    if (failures.size === 0) bannerDismissed = false;
    updateBanner();
    updateLive();
  }

  function updateLive() {
    if (!dom.liveChip) return;
    var hasError = failures.size > 0;
    var loading = !hasError && !state.firstReady;
    dom.liveChip.classList.toggle('is-error', hasError);
    dom.liveChip.classList.toggle('is-loading', loading);
    setText(dom.liveText, hasError ? '重试中' : loading ? '连接中…' : '实时');
  }

  function updateBanner() {
    if (!dom.banner) return;
    if (failures.size === 0 || bannerDismissed) {
      hideBanner();
      return;
    }
    var entries = Array.from(failures.entries());
    var first = entries[0];
    var title = entries.length === 1
      ? (SOURCE_LABELS[first[0]] || first[0]) + '刷新失败'
      : '部分数据刷新失败（' + entries.length + ' 项）';
    setText(dom.bannerTitle, title);
    var tail = state.lastGoodAt
      ? '，当前显示 ' + timeText(new Date(state.lastGoodAt)) + ' 的数据'
      : '';
    setText(dom.bannerDetail, first[1].message + '，正在自动重试' + tail);
    showBanner();
  }

  function showBanner() {
    if (!dom.banner) return;
    window.clearTimeout(bannerHideTimer);
    dom.banner.hidden = false;
    requestAnimationFrame(function () {
      if (dom.banner && !dom.banner.hidden) dom.banner.classList.add('is-visible');
    });
  }

  function hideBanner() {
    if (!dom.banner) return;
    dom.banner.classList.remove('is-visible');
    window.clearTimeout(bannerHideTimer);
    bannerHideTimer = window.setTimeout(function () {
      if (failures.size === 0 || bannerDismissed) dom.banner.hidden = true;
    }, 240);
  }

  function markReady() {
    if (state.firstReady) return;
    state.firstReady = true;
    document.documentElement.classList.add('is-ready');
    if (dom.statsRegion) dom.statsRegion.setAttribute('aria-busy', 'false');
    updateLive();
  }

  /* ------------------------ 5. 轮询调度（页面级） ------------------------ */

  var CADENCE = { snapshot: 2000, processes: 2000, energy: 5000 };
  var lastRun = { snapshot: -Infinity, processes: -Infinity, energy: -Infinity };
  var timer = 0;

  var LOADERS = {
    snapshot: loadSnapshot,
    processes: loadProcesses,
    energy: loadEnergy,
  };

  function tick(ignoreHidden) {
    if (document.hidden && !ignoreHidden) return;
    var now = performance.now();
    for (var source in LOADERS) {
      if (now - lastRun[source] >= CADENCE[source]) {
        lastRun[source] = now;
        LOADERS[source](false);
      }
    }
  }

  function startPolling() {
    if (timer) return;
    timer = window.setInterval(function () {
      tick(false);
    }, 250);
    tick(true);
  }

  function stopPolling() {
    if (!timer) return;
    window.clearInterval(timer);
    timer = 0;
  }

  function refreshNow() {
    var now = performance.now();
    for (var source in LOADERS) {
      lastRun[source] = now;
      LOADERS[source](true);
    }
  }

  async function loadSnapshot(force) {
    try {
      var data = await request('snapshot', apiPath('/api/snapshot?processLimit=20&processSort=cpu'), { force: force });
      if (!data) return;
      state.snapshot = data;
      state.lastGoodAt = Date.now();
      clearFailure('snapshot');
      renderSnapshot(data);
      markReady();
    } catch (error) {
      if (error && error.name === 'AbortError') return;
      noteFailure('snapshot', error);
    }
  }

  async function loadProcesses(force) {
    try {
      var query = 'sort=' + encodeURIComponent(state.sort) + '&limit=' + encodeURIComponent(String(state.limit));
      var path = apiPath('/api/processes?' + query);
      var data;
      try {
        data = await request('processes', path, { force: force });
      } catch (error) {
        if (!error || error.name === 'AbortError') throw error;
        // 旧版/延迟加载的服务端可能还不认识 diskWrite / diskRead。收到 400 时
        // 用 cpu 排序兜底，保证列表能继续刷新，同时保留用户已选的标签。
        if (error.status === 400) {
          var fallback = apiPath('/api/processes?sort=cpu&limit=' + encodeURIComponent(String(state.limit)));
          data = await request('processes', fallback, { force: force });
          if (data) {
            data.compatSort = state.sort;
            data.compatFallback = 'cpu';
          }
        } else {
          throw error;
        }
      }
      if (!data) return;
      state.processes = data;
      state.lastGoodAt = Date.now();
      clearFailure('processes');
      renderProcesses();
    } catch (error) {
      if (error && error.name === 'AbortError') return;
      if (error && error.status === 400 && (state.sort === 'diskWrite' || state.sort === 'diskRead')) {
        error.message = '当前服务版本不支持「' + (state.sort === 'diskWrite' ? '按磁盘写入' : '按磁盘读取') + '」排序（HTTP 400），请重启宿主服务以加载新版插件';
      }
      noteFailure('processes', error);
    }
  }

  async function loadEnergy(force) {
    try {
      var data = await request('energy', apiPath('/api/energy?limit=20'), { force: force });
      if (!data) return;
      state.energy = data;
      state.lastGoodAt = Date.now();
      clearFailure('energy');
      renderEnergyCard(data);
      renderEnergyPanel(data);
    } catch (error) {
      if (error && error.name === 'AbortError') return;
      noteFailure('energy', error);
    }
  }

  async function loadHealth(force) {
    try {
      var data = await request('health', apiPath('/api/health'), { force: force });
      if (!data) return;
      state.health = data;
      var version = data.version === null || data.version === undefined ? '' : String(data.version);
      setText(dom.pluginVersion, version ? (version.charAt(0) === 'v' ? version : 'v' + version) : DASH);
    } catch (error) {
      if (error && error.name === 'AbortError') return;
      setText(dom.pluginVersion, DASH);
    }
  }

  /* --------------------- 6. DOM 复用（避免闪烁/位移） -------------------- */

  /**
   * 按 key 复用子节点：不重建已存在的节点，只更新内容并按新顺序重排。
   * 这样 CSS 过渡（进度条宽度、环仪表）可以平滑生效。
   */
  function reconcile(container, items, keyOf, create, update) {
    if (!container) return;
    var existing = new Map();
    var children = Array.prototype.slice.call(container.children);
    for (var i = 0; i < children.length; i += 1) {
      var child = children[i];
      if (child.dataset && child.dataset.key !== undefined) existing.set(child.dataset.key, child);
    }

    var seen = new Set();
    for (var j = 0; j < items.length; j += 1) {
      var item = items[j];
      var key = String(keyOf(item, j));
      seen.add(key);
      var node = existing.get(key);
      if (!node) {
        node = create(item, j);
        node.dataset.key = key;
      }
      update(node, item, j);
      container.appendChild(node);
    }

    existing.forEach(function (node, key) {
      if (!seen.has(key)) node.remove();
    });
  }

  function setArc(ring, gauge, value, ariaLabel, warmAt, hotAt) {
    if (!ring) return;
    var warmThreshold = warmAt === undefined ? 60 : warmAt;
    var hotThreshold = hotAt === undefined ? 85 : hotAt;
    var n = num(value);
    if (n === null) {
      ring.style.strokeDashoffset = '100';
      ring.classList.remove('is-warm', 'is-hot');
      if (gauge) gauge.setAttribute('aria-label', ariaLabel + '：暂无数据');
      return;
    }
    var p = clamp(n, 0, 100);
    ring.style.strokeDashoffset = String(100 - p);
    ring.classList.toggle('is-warm', p >= warmThreshold && p < hotThreshold);
    ring.classList.toggle('is-hot', p >= hotThreshold);
    if (gauge) gauge.setAttribute('aria-label', ariaLabel + '：' + p.toFixed(1) + '%');
  }

  function setBatteryArc(value) {
    var ring = dom.battRing;
    if (!ring) return;
    var n = num(value);
    if (n === null) {
      ring.style.strokeDashoffset = '100';
      ring.classList.remove('is-warm', 'is-hot');
      if (dom.battGauge) dom.battGauge.setAttribute('aria-label', '电池电量：未知');
      return;
    }
    var p = clamp(n, 0, 100);
    ring.style.strokeDashoffset = String(100 - p);
    ring.classList.toggle('is-warm', p > 15 && p <= 35);
    ring.classList.toggle('is-hot', p <= 15);
    if (dom.battGauge) dom.battGauge.setAttribute('aria-label', '电池电量：' + p.toFixed(0) + '%');
  }

  /** 进度条：宽度 = value/max，颜色阈值按 levelValue 判断。 */
  function setBar(fill, value, warnAt, hotAt, max) {
    if (!fill) return;
    var n = num(value);
    if (n === null) {
      fill.style.width = '0%';
      fill.className = 'bar-fill lvl-none';
      return;
    }
    var ceiling = isNum(max) && max > 0 ? max : 100;
    fill.style.width = clamp((n / ceiling) * 100, 0, 100).toFixed(2) + '%';
    fill.className = 'bar-fill ' + levelClass(n, warnAt, hotAt);
  }

  /* ---------------------------- 7. 渲染 -------------------------------- */

  function renderSnapshot(snapshot) {
    var host = snapshot.host || {};
    var cpu = snapshot.cpu || {};
    var memory = snapshot.memory || {};
    var gpu = snapshot.gpu || {};
    var energy = snapshot.energy || {};
    var users = Array.isArray(snapshot.users) ? snapshot.users : [];

    renderHost(host, cpu);
    renderCpu(cpu);
    renderMemory(memory);
    renderGpu(gpu);
    renderEnergyCard(energy);
    renderUsers(users);
    renderEnergyPanel(state.energy || energy);

    if (!state.processes && Array.isArray(snapshot.processes) && snapshot.processes.length) {
      state.processes = { ok: true, rows: snapshot.processes, total: snapshot.processSummary ? snapshot.processSummary.total : snapshot.processes.length };
      renderProcesses();
    }

    renderMeta(snapshot);
    announce(snapshot);
  }

  function renderMeta(snapshot) {
    setText(dom.refreshedAt, timeText(new Date()));
    var ms = num(snapshot.durationMs);
    setText(dom.latency, ms === null ? '' : '· 采集 ' + Math.round(ms) + ' ms');
    setText(dom.generatedAt, dateTimeText(snapshot.generatedAt, true));
    if (dom.generatedAt) dom.generatedAt.title = typeof snapshot.generatedAt === 'string' ? snapshot.generatedAt : '';
  }

  function renderHost(host, cpu) {
    var hostname = typeof host.hostname === 'string' && host.hostname ? host.hostname : '未知主机';
    setText(dom.hostName, hostname);
    document.title = hostname + ' · 系统信息';

    var arch = typeof host.arch === 'string' && host.arch ? host.arch : '未知架构';
    setText(dom.hostMeta, platformLabel(host.platform) + ' · ' + arch);
    setText(dom.uptime, duration(host.uptimeSec));

    setText(dom.factModel, textOr(host.model));
    setText(dom.factCpu, textOr(host.cpuModel));

    var coreCountValue = num(host.cpuCount);
    var cores = coreCountValue === null || coreCountValue <= 0 ? DASH : intText(coreCountValue) + ' 核心';
    var physical = num(host.physicalCpuCount);
    if (coreCountValue !== null && coreCountValue > 0 && physical !== null && physical !== host.cpuCount) {
      cores += '（' + intText(physical) + ' 物理核）';
    }
    setText(dom.factCores, cores);

    setText(dom.factRelease, (platformLabel(host.platform) + ' ' + (host.release || '')).trim());
    setText(dom.factNode, textOr(host.nodeVersion));
    setText(dom.factBoot, dateTimeText(host.bootTime));

    setText(dom.hostTag, arch);
    if (dom.hostTag) {
      dom.hostTag.title = (platformLabel(host.platform) + ' ' + (host.release || '') + ' ' + arch).trim();
    }
  }

  function renderCpu(cpu) {
    setText(dom.cpuSourceTag, textOr(cpu.source));
    if (dom.cpuSourceTag) dom.cpuSourceTag.title = '数据来源：' + textOr(cpu.source);

    var usage = num(cpu.usagePercent);
    setText(dom.cpuPct, pct(usage));
    setArc(dom.cpuRing, dom.cpuGauge, usage, 'CPU 总体占用');

    setText(dom.cpuUser, pct(cpu.userPercent));
    setText(dom.cpuSys, pct(cpu.systemPercent));
    setText(dom.cpuIdle, pct(cpu.idlePercent));
    setText(dom.cpuTemp, isNum(cpu.temperatureC) ? cpu.temperatureC.toFixed(1) + ' °C' : DASH);

    var load = Array.isArray(cpu.loadAvg) ? cpu.loadAvg : [];
    setText(dom.load1, isNum(load[0]) ? load[0].toFixed(2) : DASH);
    setText(dom.load5, isNum(load[1]) ? load[1].toFixed(2) : DASH);
    setText(dom.load15, isNum(load[2]) ? load[2].toFixed(2) : DASH);

    var loadPercent = num(cpu.loadPercent);
    setText(dom.loadPercent, pct(loadPercent));
    setBar(dom.loadBar, loadPercent, 70, 100);
    if (dom.loadPercent) {
      var win32 = String((state.snapshot && state.snapshot.host && state.snapshot.host.platform) || '').toLowerCase() === 'win32';
      dom.loadPercent.title = win32
        ? 'Windows 没有 load average；此处显示 CPU 总体占用'
        : 'load 1 分钟 / 逻辑核心数 × 100%';
    }

    var perCore = Array.isArray(cpu.perCore) ? cpu.perCore.filter(function (core) {
      return core && typeof core === 'object';
    }) : [];
    setText(dom.coreCount, perCore.length ? perCore.length + ' 个逻辑核心' : '—');
    reconcile(dom.cores, perCore, function (core, index) {
      var declared = num(core.index);
      return declared === null ? 'i' + index : 'i' + declared;
    }, createCoreNode, updateCoreNode);
  }

  function createCoreNode() {
    var wrap = document.createElement('div');
    wrap.className = 'core';
    wrap.setAttribute('role', 'listitem');

    var track = document.createElement('div');
    track.className = 'core-track';
    var fill = document.createElement('div');
    fill.className = 'core-fill';
    track.appendChild(fill);

    var label = document.createElement('span');
    label.className = 'core-idx';

    wrap.append(track, label);
    wrap.__fill = fill;
    wrap.__label = label;
    return wrap;
  }

  function updateCoreNode(node, core, index) {
    var declared = num(core.index);
    var coreIndex = declared === null ? index : declared;
    var usage = num(core.usagePercent);

    node.__fill.style.height = usage === null ? '0%' : clamp(usage, 0, 100).toFixed(2) + '%';
    node.__fill.className = 'core-fill ' + levelClass(usage, 70, 90);
    node.__label.textContent = String(coreIndex);

    var label = usage === null ? '核心 ' + coreIndex + '：暂无数据' : '核心 ' + coreIndex + '：' + usage.toFixed(1) + '%';
    node.setAttribute('aria-label', label);
    node.title = label;
  }

  function renderMemory(memory) {
    setText(dom.memSourceTag, textOr(memory.source));
    if (dom.memSourceTag) dom.memSourceTag.title = '数据来源：' + textOr(memory.source);

    var memTotalRaw = num(memory.totalBytes);
    var memKnown = memTotalRaw !== null && memTotalRaw > 0;
    setText(dom.memUsed, memKnown ? bytes(memory.usedBytes) : DASH);
    setText(dom.memTotal, memKnown ? bytes(memTotalRaw) : DASH);
    setText(dom.memPct, pct(memory.usedPercent));
    setText(dom.memAvailable, bytes(memory.availableBytes));
    setText(dom.memInactive, bytes(memory.inactiveBytes));

    var total = num(memory.totalBytes);
    var known = [
      { key: 'wired', label: '联动内存', value: num(memory.wiredBytes), seg: 'seg-wired', dot: 'dot-wired' },
      { key: 'active', label: '活跃内存', value: num(memory.activeBytes), seg: 'seg-active', dot: 'dot-active' },
      { key: 'compressed', label: '压缩内存', value: num(memory.compressedBytes), seg: 'seg-compressed', dot: 'dot-compressed' },
      { key: 'cached', label: '缓存', value: num(memory.cachedBytes), seg: 'seg-cached', dot: 'dot-cached' },
    ].filter(function (item) {
      return item.value !== null;
    });

    var segments = [];
    if (known.length && total !== null && total > 0) {
      var usedSum = known.reduce(function (sum, item) { return sum + item.value; }, 0);
      segments = known.map(function (item) {
        return { key: item.key, label: item.label, value: item.value, seg: item.seg, dot: item.dot, ratio: item.value / total };
      });
      var free = Math.max(0, total - usedSum);
      segments.push({ key: 'free', label: '空闲', value: free, seg: 'seg-free', dot: 'dot-free', ratio: free / total });
    } else if (total !== null && total > 0) {
      var used = num(memory.usedBytes) === null ? 0 : memory.usedBytes;
      var freeFallback = Math.max(0, total - used);
      segments = [
        { key: 'used', label: '已使用', value: used, seg: 'seg-active', dot: 'dot-used', ratio: used / total },
        { key: 'free', label: '空闲', value: freeFallback, seg: 'seg-free', dot: 'dot-free', ratio: freeFallback / total },
      ];
    }

    var ratioSum = segments.reduce(function (sum, item) { return sum + item.ratio; }, 0);
    if (ratioSum > 0 && Math.abs(ratioSum - 1) > 0.001) {
      segments.forEach(function (item) { item.ratio = item.ratio / ratioSum; });
    }

    reconcile(dom.memStack, segments, function (item) { return item.key; }, createSegNode, updateSegNode);
    reconcile(dom.memLegend, segments, function (item) { return item.key; }, createLegendNode, updateLegendNode);

    if (dom.memStack) {
      dom.memStack.setAttribute('aria-label', '内存占用构成：' + segments.map(function (item) {
        return item.label + ' ' + bytes(item.value);
      }).join('，'));
    }

    renderSwap(memory);
    renderPressure(memory);
  }

  function createSegNode() {
    return document.createElement('span');
  }

  function updateSegNode(node, segment) {
    node.className = 'seg ' + segment.seg;
    node.style.width = (segment.ratio * 100).toFixed(2) + '%';
    node.title = segment.label + ' ' + bytes(segment.value);
  }

  function createLegendNode() {
    var li = document.createElement('li');
    var dot = document.createElement('i');
    dot.className = 'dot';
    var label = document.createElement('span');
    var value = document.createElement('b');
    li.append(dot, label, value);
    li.__dot = dot;
    li.__label = label;
    li.__value = value;
    return li;
  }

  function updateLegendNode(node, segment) {
    node.__dot.className = 'dot ' + segment.dot;
    node.__label.textContent = segment.label;
    node.__value.textContent = bytes(segment.value);
    node.title = segment.label + '：' + bytes(segment.value);
  }

  function renderSwap(memory) {
    var swapTotal = num(memory.swapTotalBytes);
    var swapUsed = num(memory.swapUsedBytes);

    if (swapTotal !== null && swapTotal > 0) {
      var swapPct = ((swapUsed === null ? 0 : swapUsed) / swapTotal) * 100;
      setText(dom.swapText, bytes(swapUsed) + ' / ' + bytes(swapTotal) + '（' + swapPct.toFixed(1) + '%）');
      setBar(dom.swapBar, swapPct, 60, 85);
    } else if (swapTotal === 0) {
      setText(dom.swapText, '未启用交换空间');
      setBar(dom.swapBar, 0, 60, 85);
    } else {
      setText(dom.swapText, DASH);
      setBar(dom.swapBar, null, 60, 85);
    }
  }

  function renderPressure(memory) {
    var pressure = num(memory.pressurePercent);
    if (!dom.memPressureChip) return;
    if (pressure === null) {
      dom.memPressureChip.hidden = true;
      return;
    }
    dom.memPressureChip.hidden = false;
    dom.memPressureChip.className = 'chip ' + (pressure >= 80 ? 'is-danger' : pressure >= 50 ? 'is-warn' : 'is-ok');
    setText(dom.memPressureChip, '压力 ' + pressure.toFixed(0) + '%');
    dom.memPressureChip.title = '内存压力 ' + pressure.toFixed(1) + '%';
  }

  function renderGpu(gpu) {
    var devices = Array.isArray(gpu.devices) ? gpu.devices.filter(function (device) {
      return device && typeof device === 'object';
    }) : [];
    var displays = Array.isArray(gpu.displays) ? gpu.displays.filter(function (display) {
      return display && typeof display === 'object';
    }) : [];

    var primary = null;
    devices.forEach(function (device) {
      if (primary === null) {
        primary = device;
        return;
      }
      var current = num(device.utilizationPercent) === null ? -1 : device.utilizationPercent;
      var best = num(primary.utilizationPercent) === null ? -1 : primary.utilizationPercent;
      if (current > best) primary = device;
    });

    var source = primary && primary.source ? primary.source : '';
    setText(dom.gpuSourceTag, textOr(source));
    if (dom.gpuSourceTag) dom.gpuSourceTag.title = '数据来源：' + textOr(source);

    var utilization = num(gpu.utilizationPercent) !== null ? gpu.utilizationPercent : (primary ? primary.utilizationPercent : null);
    setText(dom.gpuPct, pct(utilization));
    setArc(dom.gpuRing, dom.gpuGauge, utilization, 'GPU 利用率');

    var fallbackName = gpu.available === false ? '未检测到 GPU' : '未识别设备';
    var name = primary && typeof primary.name === 'string' && primary.name ? primary.name : fallbackName;
    setText(dom.gpuName, name);
    if (dom.gpuName) {
      dom.gpuName.title = devices.length > 1
        ? name + '（共 ' + devices.length + ' 个 GPU，显示占用最高者）'
        : name;
    }

    var used = primary ? num(primary.memoryUsedBytes) : null;
    var total = primary ? num(primary.memoryTotalBytes) : null;
    var memoryPct = used !== null && total !== null && total > 0 ? (used / total) * 100 : null;

    setText(dom.gpuMem, used === null ? DASH : total === null ? bytes(used) : bytes(used) + ' / ' + bytes(total));
    if (dom.gpuMem) {
      var allocated = primary ? num(primary.memoryAllocatedBytes) : null;
      dom.gpuMem.title = allocated === null ? '' : '已分配 ' + bytes(allocated);
    }
    setBar(dom.gpuMemBar, memoryPct, 60, 85);
    setText(dom.gpuMemPct, pct(memoryPct));
    setText(dom.gpuTemp, primary && isNum(primary.temperatureC) ? primary.temperatureC.toFixed(1) + ' °C' : DASH);

    if (displays.length === 0) {
      setText(dom.displayCount, '未检测到');
      reconcile(dom.gpuDisplays, [{ placeholder: true, name: '未检测到显示器' }], function () {
        return 'placeholder';
      }, createDisplayNode, updateDisplayNode);
    } else {
      setText(dom.displayCount, displays.length + ' 台');
      reconcile(dom.gpuDisplays, displays, function (display, index) {
        return (display.name || 'display') + '|' + (display.resolution || '') + '|' + index;
      }, createDisplayNode, updateDisplayNode);
    }
  }

  function createDisplayNode() {
    var li = document.createElement('li');
    li.className = 'display';
    var name = document.createElement('span');
    name.className = 'display-name';
    var meta = document.createElement('span');
    meta.className = 'display-meta';
    li.append(name, meta);
    li.__name = name;
    li.__meta = meta;
    return li;
  }

  function updateDisplayNode(node, display) {
    if (display.placeholder) {
      node.className = 'display empty-line';
      node.__name.textContent = display.name;
      node.__meta.textContent = '';
      node.title = '';
      return;
    }
    node.className = 'display';
    node.__name.textContent = textOr(display.name);

    var meta = [];
    if (display.resolution) meta.push(String(display.resolution));
    if (isNum(display.refreshHz)) meta.push(display.refreshHz + ' Hz');
    node.__meta.textContent = meta.join(' · ');
    node.title = (textOr(display.name) + ' ' + meta.join(' ')).trim();
  }

  function renderEnergyCard(energy) {
    var data = energy && typeof energy === 'object' ? energy : {};

    setText(dom.energySourceTag, textOr(data.source));
    if (dom.energySourceTag) dom.energySourceTag.title = '数据来源：' + textOr(data.source);

    setText(dom.sysWatts, isNum(data.systemPowerWatts) ? data.systemPowerWatts.toFixed(1) : DASH);
    setText(dom.sysLoadWatts, watts(data.systemLoadWatts));
    setText(dom.batteryWatts, watts(data.batteryWatts));
    setText(dom.powerSource, POWER_SOURCE_LABELS[data.powerSource] || DASH);
    setText(dom.timeRemaining, minutesText(data.timeRemainingMin));
    setText(dom.chargeState, data.charging === true ? '充电中' : data.charging === false ? '未充电' : DASH);

    var battery = num(data.batteryPercent);
    setText(dom.battPct, battery === null ? DASH : battery.toFixed(0) + '%');
    setBatteryArc(battery);

    var batteryState = '无电池';
    if (battery !== null) {
      if (data.charging === true) batteryState = '充电中';
      else if (data.powerSource === 'Battery') batteryState = '电池供电';
      else batteryState = '电源供电';
    }
    setText(dom.battState, batteryState);

    setThermalChip(dom.thermalChip, data.thermalPressure);
  }

  function setThermalChip(node, thermal) {
    if (!node) return;
    var meta = thermal ? THERMAL_LABELS[thermal] : null;
    if (!meta) {
      node.className = 'chip';
      setText(node, DASH);
      node.title = '热压力：未知';
      return;
    }
    node.className = 'chip ' + meta.cls;
    setText(node, meta.label);
    node.title = '热压力：' + meta.label + '（' + thermal + '）';
  }

  function renderUsers(users) {
    setText(dom.userCount, users.length ? users.length + ' 个会话' : '—');
    if (dom.usersEmpty) dom.usersEmpty.hidden = users.length !== 0;
    reconcile(dom.usersList, users, function (user, index) {
      return (user.name || 'user') + '|' + (user.terminal || '') + '|' + index;
    }, createUserNode, updateUserNode);
  }

  function createUserNode() {
    var li = document.createElement('li');
    li.className = 'user-row';

    var avatar = document.createElement('span');
    avatar.className = 'avatar';

    var main = document.createElement('span');
    main.className = 'user-main';
    var name = document.createElement('span');
    name.className = 'user-name';
    var tty = document.createElement('span');
    tty.className = 'user-tty';
    main.append(name, tty);

    var meta = document.createElement('span');
    meta.className = 'user-meta';
    var login = document.createElement('span');
    var idle = document.createElement('span');
    idle.className = 'chip chip-quiet';
    meta.append(login, idle);

    li.append(avatar, main, meta);
    li.__avatar = avatar;
    li.__name = name;
    li.__tty = tty;
    li.__login = login;
    li.__idle = idle;
    return li;
  }

  function updateUserNode(node, user) {
    var name = textOr(user.name);
    node.__name.textContent = name;
    node.__avatar.textContent = (name === DASH ? '?' : name.charAt(0)).toUpperCase();

    var ttyParts = [];
    if (user.terminal !== null && user.terminal !== undefined && String(user.terminal).trim()) {
      ttyParts.push(String(user.terminal).trim());
    }
    if (user.host !== null && user.host !== undefined && String(user.host).trim()) {
      ttyParts.push(String(user.host).trim());
    }
    node.__tty.textContent = ttyParts.length ? ttyParts.join(' · ') : DASH;

    node.__login.textContent = user.loginTime ? timeText(user.loginTime) + ' 登录' : '';

    var idle = user.idle === null || user.idle === undefined ? '' : String(user.idle).trim();
    if (idle && idle !== '.') {
      node.__idle.hidden = false;
      setText(node.__idle, '空闲 ' + idle);
    } else if (idle === '.') {
      node.__idle.hidden = false;
      setText(node.__idle, '在线');
    } else {
      node.__idle.hidden = true;
    }
  }

  function renderProcesses() {
    var payload = state.processes;
    if (!payload || !Array.isArray(payload.rows)) {
      state.processRows = [];
      return;
    }

    var all = payload.rows.filter(function (row) {
      return row && typeof row === 'object';
    });
    var filtered = state.search ? all.filter(matchesSearch) : all;
    state.processRows = filtered;
    // 刷新不会关闭弹窗：即便本次列表里找不到这个 PID（搜索过滤、排序后的
    // top-50 子集、或进程确实刚退出），弹窗仍保持打开；进程是否还活着交给
    // 详情接口的 404 判断（弹窗内会显示「已不存在」），用户可自行关闭。
    if (state.detail && dom.procDialog && dom.procDialog.open) {
      renderDetailDialog();
    }

    var maxRss = 1;
    var maxCpu = 100;
    filtered.forEach(function (row) {
      if (isNum(row.rssBytes) && row.rssBytes > maxRss) maxRss = row.rssBytes;
      if (isNum(row.cpuPercent) && row.cpuPercent > maxCpu) maxCpu = row.cpuPercent;
    });
    var scale = { maxRss: maxRss, maxCpu: maxCpu };

    reconcile(dom.procBody, filtered, function (row, index) {
      return isNum(row.pid) ? 'p' + row.pid : 'n' + index;
    }, createProcessRow, function (node, row) {
      updateProcessRow(node, row, scale);
    });
    updateStopButtons();

    if (dom.procEmpty) dom.procEmpty.hidden = filtered.length !== 0;
    var total = isNum(payload.total) ? payload.total : all.length;
    updateProcSummary(filtered.length, total);
  }

  /* ------------------------ 进程详情弹窗 ---------------------------- */

  /** 弹窗打开时的详情状态：{ pid, row, detail, loading, timer }。 */
  var detailPending = 0;

  var STATE_LABELS = {
    R: '运行中',
    S: '睡眠',
    D: '不可中断',
    T: '已停止',
    t: '跟踪中',
    Z: '僵尸',
    I: '空闲',
    X: '已退出',
  };

  /** CPU 时间（秒）-> "1 小时 23 分 45 秒"。 */
  function cpuTimeText(seconds) {
    var n = num(seconds);
    if (n === null || n < 0) return DASH;
    var total = Math.floor(n);
    var days = Math.floor(total / 86400);
    var hours = Math.floor((total % 86400) / 3600);
    var minutes = Math.floor((total % 3600) / 60);
    var secs = total % 60;
    if (days > 0) return days + ' 天 ' + hours + ' 小时 ' + minutes + ' 分';
    if (hours > 0) return hours + ' 小时 ' + minutes + ' 分 ' + secs + ' 秒';
    if (minutes > 0) return minutes + ' 分 ' + secs + ' 秒';
    return secs + ' 秒';
  }

  function stateText(state) {
    if (typeof state !== 'string' || !state) return DASH;
    var label = STATE_LABELS[state.charAt(0)];
    return label ? label + ' (' + state + ')' : state;
  }

  /** 当前进程行（表格显示的字段）。 */
  function rowByPid(pid) {
    var rows = Array.isArray(state.processRows) ? state.processRows : [];
    for (var i = 0; i < rows.length; i += 1) {
      if (isNum(rows[i].pid) && Number(rows[i].pid) === pid) return rows[i];
    }
    return null;
  }

  /** 进程详情的一行字段定义：label, value, 用于 DOM 和复制文本。 */
  function detailFields(row) {
    var merged = state.detail && state.detail.detail ? state.detail.detail : {};
    var r = row || {};
    function pick(key) {
      // 如果字段既出现在表格行又出现在详情接口（如 name），优先用详情接口的值；
      // 否则详情接口的 cmdline/argv 等补充字段在解析期间也能显示出来。
      return merged[key] !== undefined && merged[key] !== null ? merged[key] : r[key];
    }
    return [
      { label: '进程名', value: textOr(pick('name')) },
      { label: 'PID', value: isNum(pick('pid')) ? String(pick('pid')) : DASH },
      { label: '父进程 PID', value: isNum(pick('ppid')) ? String(pick('ppid')) : DASH },
      { label: '用户', value: isNum(pick('uid')) ? textOr(pick('user')) + '（UID ' + pick('uid') + '）' : textOr(pick('user')) },
      { label: '状态', value: stateText(pick('state')) },
      { label: '当前 CPU', value: pct(pick('cpuPercent')) },
      { label: '内存 (RSS)', value: bytes(pick('rssBytes')) },
      { label: '内存占比', value: pct(pick('memoryPercent')) },
      { label: '虚拟内存 (VSZ)', value: bytes(pick('vsizeBytes')) },
      { label: '能耗影响', value: isNum(pick('powerImpact')) ? pick('powerImpact').toFixed(1) : DASH },
      { label: '线程数', value: isNum(pick('threads')) ? String(pick('threads')) : DASH },
      { label: '磁盘写入', value: diskIoDetailValue(pick('diskWriteBytes')) },
      { label: '磁盘读取', value: diskIoDetailValue(pick('diskReadBytes')) },
      { label: '启动时间', value: dateTimeText(pick('startedAt'), true) },
      { label: '运行时长', value: textOr(pick('elapsed')) },
      { label: 'CPU 时间', value: cpuTimeText(pick('cpuTime')) },
    ];
  }

  function renderDetailFacts(row) {
    if (!dom.procDialogFacts) return;
    var fields = detailFields(row);
    var fragment = document.createDocumentFragment();
    fields.forEach(function (field) {
      var item = document.createElement('div');
      item.className = 'proc-detail-item';
      var dt = document.createElement('dt');
      dt.textContent = field.label;
      var dd = document.createElement('dd');
      dd.textContent = field.value;
      item.append(dt, dd);
      fragment.appendChild(item);
    });
    dom.procDialogFacts.replaceChildren(fragment);
  }

  function renderDetailDialog() {
    if (!dom.procDialog) return;
    var detail = state.detail;
    if (!detail) return;
    var row = rowByPid(detail.pid);
    var merged = detail.detail || {};
    var name = (row && row.name) || merged.name || '进程 ' + detail.pid;
    setText(dom.procDialogTitle, '进程详情 · ' + name);
    setText(dom.procDialogSub, 'PID ' + detail.pid + (row && row.user ? ' · ' + row.user : ''));
    var cmdline = typeof merged.cmdline === 'string' && merged.cmdline.length > 0
      ? merged.cmdline
      : (typeof merged.command === 'string' ? merged.command : (row && row.command) || '');
    setText(dom.procDialogCmd, cmdline || DASH);
    if (dom.procDialogCmd) dom.procDialogCmd.title = cmdline || '';
    renderDetailFacts(row || {});
    if (dom.procDialogCopy) {
      dom.procDialogCopy.disabled = !row && !detail.detail;
    }
  }

  /** 打开某个进程的详情弹窗；数据缺失时请求主机详情接口。 */
  function openProcessDetail(pid) {
    if (!dom.procDialog || !isNum(pid) || pid <= 0) return;
    var current = state.detail;
    if (current && current.pid === pid && dom.procDialog.open) {
      if (!current.detail) loadProcessDetail(pid);
      else renderDetailDialog();
      return;
    }
    state.detail = { pid: pid, detail: null };
    var row = rowByPid(pid);
    renderDetailDialog();
    if (typeof dom.procDialog.showModal === 'function') {
      if (!dom.procDialog.open) dom.procDialog.showModal();
    } else {
      dom.procDialog.setAttribute('open', 'open');
    }
    loadProcessDetail(pid);
  }

  function loadProcessDetail(pid) {
    var token = ++detailPending;
    var row = rowByPid(pid);
    var fallback = row ? { pid: row.pid, command: row.command, name: row.name, user: row.user } : null;
    if (row && !state.detail.detail) {
      // 先展示表格已有的行信息，详情接口返回后再补全。
      state.detail = { pid: pid, detail: fallback };
      renderDetailDialog();
    }
    fetch(apiPath('/api/process-detail?pid=' + encodeURIComponent(String(pid))), {
      cache: 'no-store',
      headers: { accept: 'application/json' },
    }).then(function (response) {
      return response.json().then(function (body) {
        return { status: response.status, body: body };
      }).catch(function () {
        return { status: response.status, body: null };
      });
    }).then(function (result) {
      if (token !== detailPending || !state.detail || state.detail.pid !== pid) return;
      if (result.status === 404) {
        state.detail.detail = null;
        renderDetailDialog();
        setText(dom.procDialogSub, 'PID ' + pid + ' 已不存在');
        return;
      }
      if (result.status < 200 || result.status >= 300 || !result.body || result.body.ok !== true) {
        throw new Error('HTTP ' + result.status);
      }
      state.detail = { pid: pid, detail: result.body };
      renderDetailDialog();
    }).catch(function () {
      if (token !== detailPending || !state.detail || state.detail.pid !== pid) return;
      // 详情接口失败时保留表格行信息 + 未找到提示。
      renderDetailDialog();
    });
  }

  function closeProcessDetail() {
    if (!dom.procDialog) return;
    if (typeof dom.procDialog.close === 'function') {
      if (dom.procDialog.open) dom.procDialog.close();
    } else {
      dom.procDialog.removeAttribute('open');
    }
    state.detail = null;
    detailPending += 1;
  }

  /** 详情里的磁盘字段：null 表示该进程磁盘计数不可用（通常是权限受限）。 */
  function diskIoDetailValue(value) {
    var n = num(value);
    if (n === null) return DASH + '（不可用）';
    return bytes(n);
  }

  /** 详情弹窗内的复制文本：每个字段一行「标签：值」。 */
  function processDetailCopyText() {
    var detail = state.detail;
    if (!detail) return '';
    var row = rowByPid(detail.pid) || {};
    var merged = detail.detail || {};
    var lines = ['# dsh-systeminfo 进程详情 PID ' + detail.pid + ' · ' + location.hostname + (location.port ? ':' + location.port : '')];
    var name = (row && row.name) || merged.name;
    if (name) lines.push('进程：' + name + '（PID ' + detail.pid + '）');
    var cmdline = typeof merged.cmdline === 'string' && merged.cmdline.length > 0
      ? merged.cmdline
      : (typeof merged.command === 'string' ? merged.command : (row && row.command) || '');
    if (cmdline) lines.push('启动命令：' + cmdline);
    detailFields(row).forEach(function (field) {
      lines.push(field.label + '：' + field.value);
    });
    return lines.join('\n');
  }

  function handleCopyProcessDetail() {
    if (!state.detail) return;
    copyWithFallback(processDetailCopyText()).then(function () {
      if (dom.procDialogCopy) {
        var label = dom.procDialogCopy.querySelector('span');
        dom.procDialogCopy.classList.add('is-copied');
        if (label) label.textContent = '已复制';
        showToast('已复制进程 ' + state.detail.pid + ' 的详情', 'ok');
        window.setTimeout(function () {
          if (!dom.procDialogCopy) return;
          dom.procDialogCopy.classList.remove('is-copied');
          if (label) label.textContent = '复制';
        }, 1600);
      }
    }).catch(function () {
      showToast('复制失败：浏览器未允许写入剪贴板', 'error');
    });
  }

  function copyWithFallback(text) {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      return navigator.clipboard.writeText(text);
    }
    return new Promise(function (resolve, reject) {
      var area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      var copied = false;
      try {
        copied = document.execCommand('copy');
      } catch (error) {
        copied = false;
      }
      document.body.removeChild(area);
      if (copied) resolve();
      else reject(new Error('copy failed'));
    });
  }

  function matchesSearch(row) {
    if (!state.search) return true;
    var haystack = [row.pid, row.name, row.command, row.user].filter(function (value) {
      return value !== null && value !== undefined;
    }).join(' ').toLowerCase();
    return haystack.indexOf(state.search) !== -1;
  }

  function updateProcSummary(shown, total) {
    var summary = state.snapshot && state.snapshot.processSummary ? state.snapshot.processSummary : {};
    var parts = ['显示 ' + shown + ' / ' + intText(total) + ' 个进程'];
    if (isNum(summary.running)) parts.push('运行 ' + intText(summary.running));
    if (isNum(summary.sleeping)) parts.push('睡眠 ' + intText(summary.sleeping));
    if (isNum(summary.threads)) parts.push(intText(summary.threads) + ' 线程');
    setText(dom.procSummary, parts.join(' · '));
  }

  /* ------------------------- 进程 STOP（结束进程） ---------------------- */

  /** 短暂提示（成功/失败），不中断轮询。 */
  function showToast(message, kind) {
    if (!dom.toast) return;
    dom.toast.textContent = message;
    dom.toast.setAttribute('data-kind', kind || 'ok');
    dom.toast.hidden = false;
    if (toastTimer) window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(function () {
      dom.toast.hidden = true;
    }, kind === 'error' ? 6000 : 3500);
  }

  /** 结束二次确认状态（4 秒超时或已执行），并恢复按钮文案。 */
  function resetKillPending() {
    if (killPending.timer) {
      window.clearTimeout(killPending.timer);
      killPending.timer = 0;
    }
    killPending.pid = null;
    updateStopButtons();
  }

  /** 按确认状态投影所有 STOP 按钮（行每 2s 重建，文案统一从这里刷新）。 */
  function updateStopButtons() {
    if (!dom.procBody) return;
    var buttons = dom.procBody.querySelectorAll('.stop-btn');
    for (var index = 0; index < buttons.length; index += 1) {
      var button = buttons[index];
      var pid = Number(button.dataset.pid);
      var confirming = killPending.pid !== null && pid === killPending.pid;
      button.textContent = confirming ? '确认 STOP?' : 'STOP';
      button.classList.toggle('is-confirming', confirming);
      button.disabled = button.dataset.busy === '1';
      button.setAttribute('aria-label', (confirming ? '确认结束进程 ' : '结束进程 ') + pid);
      button.title = confirming
        ? '再次点击确认结束进程 ' + pid + '（4 秒内有效）'
        : '结束进程 ' + pid + '（需要二次确认）';
    }
  }

  /** 点击 STOP：第一次进入确认态，4 秒内再次点击才真正发送。 */
  function handleStopClick(button) {
    var pid = Number(button.dataset.pid);
    if (!Number.isInteger(pid) || pid <= 0) return;
    if (button.dataset.busy === '1') return;
    if (killPending.pid === pid) {
      resetKillPending();
      stopProcess(pid, button.dataset.name || '');
      return;
    }
    if (killPending.timer) window.clearTimeout(killPending.timer);
    killPending.pid = pid;
    killPending.timer = window.setTimeout(function () {
      killPending.pid = null;
      killPending.timer = 0;
      updateStopButtons();
    }, KILL_CONFIRM_MS);
    updateStopButtons();
  }

  /** 请求 Host 结束一个进程；成功后立即刷新进程列表与摘要。 */
  function stopProcess(pid, name) {
    if (dom.procBody) {
      var busyButtons = dom.procBody.querySelectorAll('.stop-btn');
      for (var index = 0; index < busyButtons.length; index += 1) {
        if (Number(busyButtons[index].dataset.pid) === pid) busyButtons[index].dataset.busy = '1';
      }
    }
    updateStopButtons();
    fetch(apiPath('/api/kill'), {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-dsh-systeminfo-action': 'kill' },
      body: JSON.stringify({ pid: pid }),
      cache: 'no-store',
    }).then(function (response) {
      return response.json().then(function (body) {
        return { status: response.status, body: body };
      }).catch(function () {
        return { status: response.status, body: null };
      });
    }).then(function (result) {
      var body = result.body || {};
      if (result.status < 200 || result.status >= 300 || body.ok !== true) {
        var reason = body && body.error && body.error.message ? body.error.message : 'HTTP ' + result.status;
        throw new Error(reason);
      }
      showToast('已结束进程 ' + pid + (name ? '（' + name + '）' : '') + ' · ' + (body.signal || 'SIGTERM'), 'ok');
      refreshNow();
    }).catch(function (error) {
      showToast('结束进程 ' + pid + ' 失败：' + (error && error.message ? error.message : error), 'error');
    }).finally(function () {
      if (!dom.procBody) return;
      var button = dom.procBody.querySelector('.stop-btn[data-pid="' + pid + '"]');
      if (button) button.dataset.busy = '';
      updateStopButtons();
    });
  }

  function createCellBar() {
    var wrap = document.createElement('div');
    wrap.className = 'cell-bar';
    var bar = document.createElement('div');
    bar.className = 'bar';
    var fill = document.createElement('i');
    fill.className = 'bar-fill';
    bar.appendChild(fill);
    var value = document.createElement('span');
    value.className = 'cell-val';
    wrap.append(bar, value);
    return { wrap: wrap, fill: fill, value: value };
  }

  function createProcessRow() {
    var tr = document.createElement('tr');
    tr.className = 'proc-row';
    tr.tabIndex = 0;
    tr.title = '点击查看进程详情';

    var nameCell = document.createElement('td');
    nameCell.className = 'cell-name';
    var name = document.createElement('span');
    name.className = 'proc-name';
    var command = document.createElement('span');
    command.className = 'proc-cmd';
    nameCell.append(name, command);

    var pidCell = document.createElement('td');
    pidCell.className = 'proc-pid';
    var userCell = document.createElement('td');
    userCell.className = 'proc-user';

    var cpuCell = document.createElement('td');
    var cpu = createCellBar();
    cpuCell.appendChild(cpu.wrap);

    var memCell = document.createElement('td');
    var mem = createCellBar();
    memCell.appendChild(mem.wrap);

    var powerCell = document.createElement('td');
    powerCell.className = 'proc-power';

    var diskWriteCell = document.createElement('td');
    diskWriteCell.className = 'proc-io';
    var diskReadCell = document.createElement('td');
    diskReadCell.className = 'proc-io';

    var actionCell = document.createElement('td');
    actionCell.className = 'proc-actions';
    var stopButton = document.createElement('button');
    stopButton.type = 'button';
    stopButton.className = 'stop-btn';
    stopButton.textContent = 'STOP';
    stopButton.title = '结束进程（需要二次确认）';
    actionCell.appendChild(stopButton);

    tr.append(nameCell, pidCell, userCell, cpuCell, memCell, powerCell, diskWriteCell, diskReadCell, actionCell);
    tr.dataset.pid = '';
    tr.__parts = {
      name: name, command: command, pid: pidCell, user: userCell, cpu: cpu, mem: mem, power: powerCell,
      diskWrite: diskWriteCell, diskRead: diskReadCell,
      stop: stopButton,
    };
    return tr;
  }

  function updateProcessRow(tr, row, scale) {
    var parts = tr.__parts;
    var procName = textOr(row.name !== null && row.name !== undefined && String(row.name).trim() ? row.name : row.command);
    parts.name.textContent = procName;

    var commandValue = typeof row.command === 'string' ? row.command : '';
    var showCommand = commandValue.length > 0 && commandValue !== procName;
    parts.command.textContent = showCommand ? commandValue : '';
    parts.command.hidden = !showCommand;

    parts.pid.textContent = isNum(row.pid) ? String(row.pid) : DASH;
    parts.user.textContent = textOr(row.user);

    var cpuPercent = num(row.cpuPercent);
    setBar(parts.cpu.fill, cpuPercent, 30, 90, scale.maxCpu);
    parts.cpu.value.textContent = pct(cpuPercent);
    parts.cpu.wrap.title = 'CPU 占用 ' + pct(cpuPercent);

    var rss = num(row.rssBytes);
    setBar(parts.mem.fill, rss, 2, 6, scale.maxRss);
    parts.mem.fill.className = 'bar-fill ' + levelClass(num(row.memoryPercent), 2, 6);
    parts.mem.value.textContent = bytes(rss);
    parts.mem.wrap.title = '常驻内存 ' + bytes(rss) + '，占系统内存 ' + pct(row.memoryPercent);

    var power = num(row.powerImpact);
    parts.power.textContent = power === null ? DASH : power.toFixed(1);
    parts.power.classList.toggle('is-hot', power !== null && power >= 50);
    parts.power.title = power === null ? '无能耗数据' : '能耗影响 ' + power.toFixed(1);

    var diskWrite = num(row.diskWriteBytes);
    parts.diskWrite.textContent = diskWrite === null ? DASH : bytes(diskWrite);
    parts.diskWrite.title = diskWrite === null ? '无磁盘写入数据（该进程磁盘计数不可用，通常是需要更高权限读取其他用户的进程）' : '累计写入 ' + bytes(diskWrite);
    var diskRead = num(row.diskReadBytes);
    parts.diskRead.textContent = diskRead === null ? DASH : bytes(diskRead);
    parts.diskRead.title = diskRead === null ? '无磁盘读取数据（该进程磁盘计数不可用，通常是需要更高权限读取其他用户的进程）' : '累计读取 ' + bytes(diskRead);

    parts.stop.dataset.pid = isNum(row.pid) ? String(row.pid) : '';
    parts.stop.dataset.name = procName;
    parts.stop.disabled = false;

    tr.dataset.pid = isNum(row.pid) ? String(row.pid) : '';
    tr.title = procName + ' · ' + (isNum(row.pid) ? 'PID ' + row.pid : 'PID 未知') +
      (showCommand ? ' · ' + commandValue : '') + ' · 用户 ' + textOr(row.user) + ' · 点击查看详情';
  }

  function renderEnergyPanel(energy) {
    var data = energy && typeof energy === 'object' ? energy : {};
    var processes = Array.isArray(data.processes) ? data.processes.filter(function (row) {
      return row && typeof row === 'object';
    }) : [];

    var ranked = processes.filter(function (row) {
      return isNum(row.powerImpact);
    }).sort(function (a, b) {
      return b.powerImpact - a.powerImpact;
    }).slice(0, 10);
    var estimated = ranked.some(function (row) {
      return row.powerEstimated === true;
    });

    var max = 0;
    ranked.forEach(function (row) {
      if (row.powerImpact > max) max = row.powerImpact;
    });

    setText(dom.energyPanelSource, textOr(data.source));
    if (dom.energyPanelSource) dom.energyPanelSource.title = '数据来源：' + textOr(data.source);
    setText(dom.enSystemPower, watts(data.systemPowerWatts));
    setText(dom.enSystemLoad, watts(data.systemLoadWatts));
    setText(dom.enBatteryPower, watts(data.batteryWatts));
    setText(dom.enPowerSource, POWER_SOURCE_LABELS[data.powerSource] || DASH);

    var battery = num(data.batteryPercent);
    var levelText = battery === null ? DASH : battery.toFixed(0) + '%';
    if (battery !== null && data.charging === true) levelText += '（充电中）';
    setText(dom.enBatteryLevel, levelText);

    setThermalChip(dom.enThermal, data.thermalPressure);

    var summaryParts = [];
    if (processes.length) summaryParts.push(processes.length + ' 个进程有能耗样本');
    if (estimated) summaryParts.push('按 CPU 占用估算');
    if (data.powerSource) summaryParts.push(POWER_SOURCE_LABELS[data.powerSource] || '未知电源');
    if (data.available === false && !processes.length) summaryParts.push('能耗采集不可用');
    setText(dom.energySummary, summaryParts.length ? summaryParts.join(' · ') : '—');

    setText(dom.rankCount, ranked.length ? '前 ' + ranked.length + ' 名 · ' + (estimated ? '能耗影响估值' : '能耗影响值') : '—');
    if (dom.energyEmpty) dom.energyEmpty.hidden = ranked.length !== 0;

    reconcile(dom.energyRank, ranked, function (row, index) {
      return isNum(row.pid) ? 'p' + row.pid : 'n' + index;
    }, createRankNode, function (node, row, index) {
      updateRankNode(node, row, index, max);
    });
  }

  function createRankNode() {
    var li = document.createElement('li');
    li.className = 'rank-row';
    var rank = document.createElement('span');
    rank.className = 'rank-idx';
    var name = document.createElement('span');
    name.className = 'rank-name';
    var bar = document.createElement('div');
    bar.className = 'rank-bar';
    var fill = document.createElement('i');
    bar.appendChild(fill);
    var value = document.createElement('span');
    value.className = 'rank-val';
    li.append(rank, name, bar, value);
    li.__rank = rank;
    li.__name = name;
    li.__fill = fill;
    li.__value = value;
    return li;
  }

  function updateRankNode(node, row, index, max) {
    var name = textOr(row.name !== null && row.name !== undefined && String(row.name).trim() ? row.name : row.command);
    node.__rank.textContent = String(index + 1);
    node.__name.textContent = name;
    if (typeof row.command === 'string' && row.command !== name) node.__name.title = row.command;
    node.__fill.style.width = max > 0 ? clamp((row.powerImpact / max) * 100, 0, 100).toFixed(2) + '%' : '0%';
    node.__value.textContent = row.powerImpact.toFixed(1);
    node.title = name + ' · ' + (row.powerEstimated === true ? '能耗影响（估算）' : '能耗影响') + ' ' +
      row.powerImpact.toFixed(1) + ' · CPU ' + pct(row.cpuPercent);
  }

  var lastAnnounceAt = 0;

  function announce(snapshot) {
    var now = Date.now();
    if (now - lastAnnounceAt < 10000) return;
    lastAnnounceAt = now;
    var parts = ['已刷新 ' + timeText(new Date())];
    if (snapshot.cpu && isNum(snapshot.cpu.usagePercent)) parts.push('CPU ' + snapshot.cpu.usagePercent.toFixed(1) + '%');
    if (snapshot.memory && isNum(snapshot.memory.usedPercent)) parts.push('内存 ' + snapshot.memory.usedPercent.toFixed(1) + '%');
    setText(dom.srStatus, parts.join('，'));
  }

  /* ---------------------------- 8. 交互 -------------------------------- */

  function flashRefresh() {
    if (!dom.refreshBtn) return;
    dom.refreshBtn.classList.add('is-spinning');
    window.setTimeout(function () {
      if (dom.refreshBtn) dom.refreshBtn.classList.remove('is-spinning');
    }, 720);
  }

  function syncThemeUi() {
    var theme = document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
    if (dom.themeBtn) {
      dom.themeBtn.setAttribute('aria-label', theme === 'light' ? '切换为深色主题' : '切换为浅色主题');
      dom.themeBtn.setAttribute('aria-pressed', theme === 'light' ? 'true' : 'false');
      dom.themeBtn.title = theme === 'light' ? '切换为深色主题' : '切换为浅色主题';
    }
    if (dom.themeColorMeta) dom.themeColorMeta.setAttribute('content', theme === 'light' ? '#eef1f6' : '#080b11');
  }

  function activateSort(sort) {
    if (sort !== 'cpu' && sort !== 'memory' && sort !== 'power' && sort !== 'diskWrite' && sort !== 'diskRead') return;
    var changed = state.sort !== sort;
    state.sort = sort;

    var tabs = dom.procTabs ? Array.prototype.slice.call(dom.procTabs.querySelectorAll('.tab')) : [];
    tabs.forEach(function (tab) {
      var active = tab.dataset.sort === sort;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', active ? 'true' : 'false');
      tab.tabIndex = active ? 0 : -1;
    });
    if (dom.procTableWrap) dom.procTableWrap.setAttribute('aria-labelledby', 'tab-' + sort);

    if (changed) {
      lastRun.processes = performance.now();
      loadProcesses(true);
    }
  }

  function bindEvents() {
    if (dom.refreshBtn) {
      dom.refreshBtn.addEventListener('click', function () {
        flashRefresh();
        refreshNow();
      });
    }

    if (dom.bannerRetry) {
      dom.bannerRetry.addEventListener('click', function () {
        failures.clear();
        bannerDismissed = false;
        updateBanner();
        updateLive();
        refreshNow();
      });
    }

    if (dom.bannerClose) {
      dom.bannerClose.addEventListener('click', function () {
        bannerDismissed = true;
        hideBanner();
      });
    }

    if (dom.themeBtn) {
      dom.themeBtn.addEventListener('click', function () {
        var next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
        document.documentElement.setAttribute('data-theme', next);
        document.documentElement.setAttribute('data-theme-source', 'manual');
        try {
          window.sessionStorage.setItem('dsh-systeminfo.theme', next);
        } catch (error) { /* 隐私模式忽略 */ }
        syncThemeUi();
      });
    }

    if (window.matchMedia) {
      var media = window.matchMedia('(prefers-color-scheme: dark)');
      var onSchemeChange = function (event) {
        if (document.documentElement.getAttribute('data-theme-source') !== 'system') return;
        document.documentElement.setAttribute('data-theme', event.matches ? 'dark' : 'light');
        syncThemeUi();
      };
      if (typeof media.addEventListener === 'function') media.addEventListener('change', onSchemeChange);
      else if (typeof media.addListener === 'function') media.addListener(onSchemeChange);
    }

    if (dom.procBody) {
      dom.procBody.addEventListener('click', function (event) {
        var target = event.target;
        if (!target || typeof target.closest !== 'function') return;
        var button = target.closest('button.stop-btn');
        if (button) {
          handleStopClick(button);
          return;
        }
        var tr = target.closest('tr.proc-row');
        if (tr) {
          var pid = Number(tr.dataset.pid);
          if (Number.isInteger(pid) && pid > 0) openProcessDetail(pid);
        }
      });
      dom.procBody.addEventListener('keydown', function (event) {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        var target = event.target;
        if (!target || typeof target.closest !== 'function') return;
        var tr = target.closest('tr.proc-row');
        if (!tr || target.closest('button')) return;
        event.preventDefault();
        var pid = Number(tr.dataset.pid);
        if (Number.isInteger(pid) && pid > 0) openProcessDetail(pid);
      });
    }

    if (dom.procDialog) {
      if (dom.procDialogClose) dom.procDialogClose.addEventListener('click', closeProcessDetail);
      if (dom.procDialogDismiss) dom.procDialogDismiss.addEventListener('click', closeProcessDetail);
      if (dom.procDialogCopy) dom.procDialogCopy.addEventListener('click', handleCopyProcessDetail);
      // 点击遮罩关闭（只有 event.target 为 dialog 本身时才算遮罩点击）。
      dom.procDialog.addEventListener('click', function (event) {
        if (event.target === dom.procDialog) closeProcessDetail();
      });
      // Escape 关闭：原生 dialog 会派发 cancel，这里显式处理以兼容非 showModal 的降级路径。
      dom.procDialog.addEventListener('cancel', function (event) {
        event.preventDefault();
        closeProcessDetail();
      });
      dom.procDialog.addEventListener('keydown', function (event) {
        if (event.key === 'Escape') {
          event.preventDefault();
          closeProcessDetail();
        }
      });
      dom.procDialog.addEventListener('close', function () {
        state.detail = null;
        detailPending += 1;
      });
    }

    if (dom.procTabs) {
      var tabs = Array.prototype.slice.call(dom.procTabs.querySelectorAll('.tab'));
      tabs.forEach(function (tab) {
        tab.addEventListener('click', function () {
          activateSort(tab.dataset.sort);
        });
      });
      dom.procTabs.addEventListener('keydown', function (event) {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight' && event.key !== 'Home' && event.key !== 'End') return;
        event.preventDefault();
        var current = tabs.indexOf(document.activeElement);
        if (current < 0) current = 0;
        var next = current;
        if (event.key === 'ArrowRight') next = (current + 1) % tabs.length;
        else if (event.key === 'ArrowLeft') next = (current - 1 + tabs.length) % tabs.length;
        else if (event.key === 'Home') next = 0;
        else next = tabs.length - 1;
        tabs[next].focus();
        activateSort(tabs[next].dataset.sort);
      });
    }

    if (dom.procLimit) {
      dom.procLimit.addEventListener('change', function () {
        var next = Number(dom.procLimit.value);
        state.limit = Number.isFinite(next) && next > 0 ? clamp(next, 1, 200) : 50;
        lastRun.processes = performance.now();
        loadProcesses(true);
      });
    }

    if (dom.procSearch) {
      var searchTimer = 0;
      dom.procSearch.addEventListener('input', function () {
        var value = dom.procSearch.value;
        window.clearTimeout(searchTimer);
        searchTimer = window.setTimeout(function () {
          state.search = value.trim().toLowerCase();
          renderProcesses();
        }, 120);
      });
      dom.procSearch.addEventListener('keydown', function (event) {
        if (event.key !== 'Escape') return;
        event.preventDefault();
        dom.procSearch.value = '';
        state.search = '';
        renderProcesses();
        dom.procSearch.blur();
      });
    }

    document.addEventListener('keydown', function (event) {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      if (dom.procDialog && dom.procDialog.open && event.key === 'Escape') return;
      var target = event.target;
      if (target) {
        var tag = target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return;
      }
      if (event.key === 'r' || event.key === 'R') {
        event.preventDefault();
        flashRefresh();
        refreshNow();
      }
    });

    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        stopPolling();
        return;
      }
      for (var source in lastRun) lastRun[source] = -Infinity;
      startPolling();
    });

    window.addEventListener('online', function () {
      refreshNow();
    });

    window.addEventListener('pagehide', function () {
      stopPolling();
      inflight.forEach(function (controller) {
        controller.abort();
      });
      inflight.clear();
    });
  }

  /* ---------------------------- 9. 启动 -------------------------------- */

  function init() {
    DOM_IDS.forEach(function (id) {
      dom[id] = getById(id);
    });

    syncThemeUi();
    setText(dom.apiBase, BASE || '/');
    if (dom.procLimit) {
      var limit = Number(dom.procLimit.value);
      state.limit = Number.isFinite(limit) && limit > 0 ? limit : 50;
    }
    updateLive();

    bindEvents();
    startPolling();
    loadHealth(true);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init, { once: true });
  } else {
    init();
  }
})();
