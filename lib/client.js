/**
 * dsh-systeminfo — browser (client) half.
 *
 * Hand-written ModuleLoader bundle (no TypeScript, no bundler, no JSX). It
 * contributes one `sidebar.footer.action` entry — a gauge icon that opens a
 * self-managed overlay embedding the Host-served dashboard at `/systeminfo/`.
 *
 * Contract: docs/ARCHITECTURE.md §8. Only `react` / `react-dom` are required;
 * both are seeds of the frozen client module table (client/web/src/seed.ts).
 * Everything that touches the DOM happens inside `apply`'s effects, never at
 * factory evaluation time.
 */
window.__ModuleLoader__.load({
  id: 'dsh-systeminfo',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports

    const React = require('react')
    const ReactDOM = require('react-dom')

    /** Host route prefix serving the dashboard (ARCHITECTURE.md §5). */
    const BASE_PATH = '/systeminfo/'
    /** Host endpoint that opens the dashboard in the OS default browser. */
    const OPEN_ENDPOINT = '/systeminfo/api/open'
    /** Id of the injected style element; a second apply replaces the first. */
    const STYLE_ID = 'dsh-systeminfo-modal-styles'
    /** Above the shell's menus/popovers (installed plugins use this level too). */
    const OVERLAY_Z_INDEX = 2147483000
    /** Wait this long for the embed before offering the browser fallback. */
    const FRAME_TIMEOUT_MS = 12000
    /** Visible label and accessible name of the entry, dialog, and iframe. */
    const LABEL = '系统信息'

    const h = React.createElement

    /* ------------------------------------------------------------------ */
    /* Theme detection                                                     */
    /* ------------------------------------------------------------------ */

    /** Normalize a dark/light scheme word; anything else is not a decision. */
    function normalizeScheme(value) {
      if (typeof value !== 'string') return null
      const scheme = value.trim().toLowerCase()
      if (scheme === 'dark' || scheme === 'light') return scheme
      return null
    }

    /** Read `color-scheme` from the document's computed style, if exposed. */
    function computedColorScheme(root) {
      try {
        const view = root.ownerDocument === null || root.ownerDocument === undefined
          ? null
          : root.ownerDocument.defaultView
        if (view === null || typeof view.getComputedStyle !== 'function') return null
        return normalizeScheme(view.getComputedStyle(root).colorScheme)
      } catch (error) {
        return null
      }
    }

    /**
     * Resolve the active palette for the embedded dashboard.
     *
     * Order: an explicit `data-theme` / `data-ds-theme-source` attribute, then
     * root inline `color-scheme` (what the DSH ThemePresenter writes), then a
     * `dark`/`light` class marker, then the DSH palette attribute on `<body>`
     * (`data-ds-dark-theme`), then the OS preference. Read fresh on every open.
     *
     * @returns {'dark' | 'light'}
     */
    function detectTheme() {
      try {
        const root = document.documentElement
        if (root !== null && root !== undefined) {
          const explicit = normalizeScheme(root.getAttribute('data-theme'))
            || normalizeScheme(root.getAttribute('data-ds-theme-source'))
          if (explicit !== null) return explicit
          const inline = root.style === undefined || root.style === null
            ? null
            : normalizeScheme(root.style.colorScheme)
          if (inline !== null) return inline
          const classes = root.classList
          if (classes !== undefined && classes !== null) {
            if (classes.contains('dark') || classes.contains('dark-theme') || classes.contains('theme-dark')) return 'dark'
            if (classes.contains('light') || classes.contains('light-theme') || classes.contains('theme-light')) return 'light'
          }
          const computed = computedColorScheme(root)
          if (computed !== null) return computed
        }
        const body = document.body
        if (body !== undefined && body !== null) {
          if (body.hasAttribute('data-ds-dark-theme')) return 'dark'
          const classes = body.classList
          if (classes !== undefined && classes !== null
            && (classes.contains('dark') || classes.contains('dark-theme') || classes.contains('theme-dark'))) return 'dark'
        }
      } catch (error) {
        // Fall through to the media query.
      }
      try {
        if (typeof matchMedia === 'function' && matchMedia('(prefers-color-scheme: dark)').matches) return 'dark'
      } catch (error) {
        // Default to light.
      }
      return 'light'
    }

    /**
     * Build the same-origin dashboard URL for the embed.
     *
     * @param {'dark' | 'light'} theme - Resolved palette.
     * @param {number} [refreshToken] - Bumped by the refresh button so the src changes.
     * @returns {string} URL starting with `/systeminfo/?embed=1&theme=`.
     */
    function dashboardUrl(theme, refreshToken) {
      const scheme = theme === 'dark' ? 'dark' : 'light'
      const token = typeof refreshToken === 'number' && refreshToken > 0 ? refreshToken : 0
      return `${BASE_PATH}?embed=1&theme=${scheme}${token > 0 ? `&refresh=${token}` : ''}`
    }

    /**
     * Whether this page runs inside the DSH desktop shell (Electron). There
     * `window.open` is intercepted by the main process and may not reach the
     * user's default browser, so the host route is used instead.
     *
     * @returns {boolean}
     */
    function runsInElectronShell() {
      try {
        return typeof navigator !== 'undefined' && /Electron\//u.test(navigator.userAgent ?? '')
      } catch (error) {
        return false
      }
    }

    /** Plain `window.open` fallback; a blocked popup stays a no-op. */
    function openDashboardWithWindow() {
      try {
        const opened = window.open(BASE_PATH, '_blank', 'noopener,noreferrer')
        if (opened !== null && typeof opened === 'object') opened.opener = null
      } catch (error) {
        // Popup blocked: the modal itself still shows the dashboard.
      }
    }

    /**
     * Open the dashboard in the user's browser.
     *
     * In a normal browser a popup from this click is the best result (a new
     * tab). Inside the Electron shell the Host is asked to launch the OS
     * browser instead; if that route is unavailable (old host build, mounted
     * elsewhere) the popup fallback still runs.
     */
    function openDashboardInBrowser() {
      if (!runsInElectronShell()) {
        openDashboardWithWindow()
        return
      }
      try {
        fetch(OPEN_ENDPOINT, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
          cache: 'no-store',
        }).then((response) => {
          if (!response.ok) openDashboardWithWindow()
        }).catch(() => {
          openDashboardWithWindow()
        })
      } catch (error) {
        openDashboardWithWindow()
      }
    }

    /* ------------------------------------------------------------------ */
    /* Icons                                                               */
    /* ------------------------------------------------------------------ */

    /** Shared inline-SVG scaffold: stroke, currentColor, decorative. */
    function strokeSvg(size, children) {
      return h('svg', {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false',
        className: 'dsh-sysinfo-icon',
      }, children)
    }

    /** Gauge / speedometer glyph: arc, needle, hub. */
    function GaugeIcon({ size = 18 }) {
      return strokeSvg(size, [
        h('path', { key: 'arc', d: 'M4.5 17.5a7.5 7.5 0 0 1 15 0' }),
        h('path', { key: 'needle', d: 'M12 17.5 16.2 12.2' }),
        h('circle', { key: 'hub', cx: 12, cy: 17.5, r: 1.35, fill: 'currentColor', stroke: 'none' }),
      ])
    }

    /** Arrow leaving a box: "open in browser". */
    function ExternalIcon({ size = 15 }) {
      return strokeSvg(size, [
        h('path', { key: 'shaft', d: 'M14 3h7v7' }),
        h('path', { key: 'line', d: 'M21 3l-9 9' }),
        h('path', { key: 'box', d: 'M19 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2h5' }),
      ])
    }

    /** Two circular arrows: reload. */
    function RefreshIcon({ size = 15 }) {
      return strokeSvg(size, [
        h('path', { key: 'top', d: 'M3 12a9 9 0 0 1 15.36-6.36L21 8' }),
        h('path', { key: 'top-cap', d: 'M21 3v5h-5' }),
        h('path', { key: 'bottom', d: 'M21 12a9 9 0 0 1-15.36 6.36L3 16' }),
        h('path', { key: 'bottom-cap', d: 'M3 21v-5h5' }),
      ])
    }

    /** Plain × glyph: close. */
    function CloseIcon({ size = 16 }) {
      return strokeSvg(size, [
        h('path', { key: 'one', d: 'M6 6l12 12' }),
        h('path', { key: 'two', d: 'M18 6L6 18' }),
      ])
    }

    /* ------------------------------------------------------------------ */
    /* Styles                                                              */
    /* ------------------------------------------------------------------ */

    const MODAL_CSS = `
.dsh-sysinfo-icon {
  display: block;
  flex: none;
}

.dsh-sysinfo-trigger {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 8px;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--dsw-alias-label-primary, inherit);
  font-family: inherit;
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
  user-select: none;
  -webkit-user-select: none;
  transition: background-color 120ms var(--ds-ease-in-out, ease);
}

@media (hover: hover) {
  .dsh-sysinfo-trigger:hover {
    background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12));
  }
}

.dsh-sysinfo-trigger:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d6bfe));
  outline-offset: 2px;
}

.dsh-sysinfo-trigger--wide {
  width: 100%;
  height: 42px;
  margin: 8px 0 0;
  padding: 0 10px;
  justify-content: flex-start;
  border-radius: 12px;
}

.dsh-sysinfo-trigger--rail {
  width: 36px;
  height: 36px;
  border-radius: 50%;
}

.dsh-sysinfo-trigger-label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsh-sysinfo-overlay {
  position: fixed;
  inset: 0;
  z-index: ${OVERLAY_Z_INDEX};
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 24px;
  background: var(--dsw-alias-bg-mask-3, rgba(0, 0, 0, 0.48));
  color: var(--dsw-alias-label-primary, inherit);
  animation: dsh-sysinfo-fade 140ms var(--ds-ease-in-out, ease);
}

.dsh-sysinfo-panel {
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  width: min(1280px, 92vw);
  height: min(820px, 88vh);
  max-width: 100%;
  max-height: 100%;
  overflow: hidden;
  border: 1px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, 0.24));
  border-radius: 16px;
  background: var(--dsw-alias-bg-layer-1, #ffffff);
  box-shadow: var(--dsw-elevation-prominent, 0 18px 48px rgba(0, 0, 0, 0.24));
  outline: none;
  animation: dsh-sysinfo-pop 160ms var(--ds-ease-in-out, ease);
}

.dsh-sysinfo-header {
  flex: none;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 12px 14px 12px 18px;
  border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128, 128, 128, 0.18));
}

.dsh-sysinfo-heading {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.dsh-sysinfo-heading-icon {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: 9px;
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.1));
  color: var(--dsw-alias-label-secondary, inherit);
}

.dsh-sysinfo-heading-text {
  min-width: 0;
}

.dsh-sysinfo-title {
  margin: 0;
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 16px;
  font-weight: 600;
  line-height: 22px;
}

.dsh-sysinfo-subtitle {
  margin: 1px 0 0;
  color: var(--dsw-alias-label-tertiary, rgba(128, 128, 128, 0.9));
  font-size: 12px;
  line-height: 16px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dsh-sysinfo-actions {
  flex: none;
  display: flex;
  align-items: center;
  gap: 6px;
}

.dsh-sysinfo-button {
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  height: 32px;
  padding: 0 10px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--dsw-alias-label-secondary, inherit);
  font-family: inherit;
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 120ms var(--ds-ease-in-out, ease), color 120ms var(--ds-ease-in-out, ease);
}

.dsh-sysinfo-button:hover {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12));
  color: var(--dsw-alias-label-primary, inherit);
}

.dsh-sysinfo-button:focus-visible {
  outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d6bfe));
  outline-offset: 2px;
}

.dsh-sysinfo-button--icon {
  width: 32px;
  padding: 0;
}

.dsh-sysinfo-button--close:hover {
  background: var(--dsw-alias-interactive-bg-hover-danger, rgba(236, 19, 19, 0.1));
}

.dsh-sysinfo-button--primary {
  background: var(--dsw-alias-interactive-bg-hover, rgba(128, 128, 128, 0.12));
  border-color: var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.28));
  color: var(--dsw-alias-label-primary, inherit);
}

.dsh-sysinfo-frame-wrap {
  position: relative;
  flex: 1 1 auto;
  min-height: 0;
  background: var(--dsw-alias-bg-base, #ffffff);
}

.dsh-sysinfo-frame {
  display: block;
  width: 100%;
  height: 100%;
  border: 0;
  background: transparent;
}

.dsh-sysinfo-frame-state {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 24px;
  text-align: center;
  background: var(--dsw-alias-bg-base, #ffffff);
  color: var(--dsw-alias-label-secondary, inherit);
  font-size: 13px;
  line-height: 1.6;
}

.dsh-sysinfo-spinner {
  width: 22px;
  height: 22px;
  border: 2px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.3));
  border-top-color: var(--dsw-alias-label-secondary, currentColor);
  border-radius: 50%;
  animation: dsh-sysinfo-spin 900ms linear infinite;
}

.dsh-sysinfo-frame-note,
.dsh-sysinfo-fallback-text {
  margin: 0;
  max-width: 46ch;
}

.dsh-sysinfo-fallback-title {
  margin: 0;
  color: var(--dsw-alias-label-primary, inherit);
  font-size: 14px;
  font-weight: 600;
}

@keyframes dsh-sysinfo-fade {
  from { opacity: 0; }
}

@keyframes dsh-sysinfo-pop {
  from {
    opacity: 0;
    transform: scale(0.985) translateY(4px);
  }
}

@keyframes dsh-sysinfo-spin {
  to { transform: rotate(360deg); }
}

@media (max-width: 760px) {
  .dsh-sysinfo-panel {
    width: 100%;
    height: 100%;
    border-radius: 0;
  }

  .dsh-sysinfo-subtitle {
    display: none;
  }
}

@media (max-width: 560px) {
  .dsh-sysinfo-button-label {
    display: none;
  }

  .dsh-sysinfo-button {
    width: 32px;
    padding: 0;
  }
}

@media (prefers-reduced-motion: reduce) {
  .dsh-sysinfo-panel,
  .dsh-sysinfo-spinner {
    animation: none;
  }

  .dsh-sysinfo-trigger,
  .dsh-sysinfo-button {
    transition: none;
  }
}
`

    const MODAL_STYLESHEET = MODAL_CSS

    /**
     * Append the bundled stylesheet to the document head.
     *
     * @returns {() => void} Disposer removing this apply's style element.
     */
    function installModalStyles() {
      if (typeof document === 'undefined' || document === null) return () => {}
      const head = document.head
      if (head === undefined || head === null) return () => {}
      const stale = document.getElementById(STYLE_ID)
      if (stale !== null) stale.remove()
      const style = document.createElement('style')
      style.id = STYLE_ID
      style.textContent = MODAL_STYLESHEET
      head.appendChild(style)
      return () => {
        if (style.parentNode !== null) style.parentNode.removeChild(style)
      }
    }

    /* ------------------------------------------------------------------ */
    /* Dialog                                                              */
    /* ------------------------------------------------------------------ */

    /**
     * Accessible modal content: header (title, hint, actions) over the embed.
     * Pure content — the caller portals it and owns the open state.
     *
     * @param {object} props
     * @param {'dark' | 'light'} props.theme - Palette for the embed.
     * @param {number} props.refreshToken - Bumped to force the iframe to reload.
     * @param {() => void} props.onClose - Close the dialog.
     * @param {() => void} props.onRefresh - Reload the embed.
     * @param {() => void} props.onOpenInBrowser - Open the dashboard in a tab.
     */
    function SystemInfoDialog({ theme, refreshToken, onClose, onRefresh, onOpenInBrowser }) {
      const panelRef = React.useRef(null)
      const closeRef = React.useRef(null)
      const frameRef = React.useRef(null)
      const [frameState, setFrameState] = React.useState('loading')
      const src = dashboardUrl(theme, refreshToken)

      React.useEffect(() => {
        const panel = panelRef.current
        const previousActive = document.activeElement
        if (closeRef.current !== null && typeof closeRef.current.focus === 'function') closeRef.current.focus()

        const body = document.body
        const previousOverflow = body.style.overflow
        const previousPaddingRight = body.style.paddingRight
        const scrollbarGap = window.innerWidth - document.documentElement.clientWidth
        body.style.overflow = 'hidden'
        if (scrollbarGap > 0) body.style.paddingRight = `${scrollbarGap}px`

        /** ESC closes; Tab is confined to the dialog's controls. */
        function onKeyDown(event) {
          if (event.key === 'Escape') {
            event.preventDefault()
            event.stopPropagation()
            onClose()
            return
          }
          if (event.key !== 'Tab' || panel === null) return
          const candidates = panel.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')
          const focusable = []
          for (let index = 0; index < candidates.length; index += 1) {
            const element = candidates[index]
            if (element.disabled === true) continue
            focusable.push(element)
          }
          if (focusable.length === 0) return
          const first = focusable[0]
          const last = focusable[focusable.length - 1]
          const active = document.activeElement
          if (event.shiftKey) {
            if (active === first || !panel.contains(active)) {
              event.preventDefault()
              last.focus()
            }
          } else if (active === last || !panel.contains(active)) {
            event.preventDefault()
            first.focus()
          }
        }

        document.addEventListener('keydown', onKeyDown, true)
        return () => {
          document.removeEventListener('keydown', onKeyDown, true)
          body.style.overflow = previousOverflow
          body.style.paddingRight = previousPaddingRight
          if (previousActive !== null && previousActive !== undefined
            && typeof previousActive.focus === 'function') previousActive.focus()
        }
      }, [onClose])

      // A new src is a fresh load: re-arm the loading/fallback presentation.
      React.useEffect(() => {
        setFrameState('loading')
      }, [src])

      // Listen natively: React 18 registers an emulated `load` listener for
      // iframes but no `error` listener, and load/error do not bubble, so the
      // fallback must be wired on the element itself.
      React.useEffect(() => {
        const frame = frameRef.current
        if (frame === null) return undefined
        const onLoad = () => { setFrameState('ready') }
        const onError = () => { setFrameState('failed') }
        frame.addEventListener('load', onLoad)
        frame.addEventListener('error', onError)
        return () => {
          frame.removeEventListener('load', onLoad)
          frame.removeEventListener('error', onError)
        }
      }, [src])

      React.useEffect(() => {
        if (frameState !== 'loading') return undefined
        const timer = setTimeout(() => {
          setFrameState((state) => (state === 'loading' ? 'failed' : state))
        }, FRAME_TIMEOUT_MS)
        return () => { clearTimeout(timer) }
      }, [frameState])

      return h('div', {
        className: 'dsh-sysinfo-overlay',
        onClick: (event) => { if (event.target === event.currentTarget) onClose() },
      }, h('div', {
        ref: panelRef,
        className: 'dsh-sysinfo-panel',
        role: 'dialog',
        'aria-modal': 'true',
        'aria-label': LABEL,
      }, h('header', { className: 'dsh-sysinfo-header' },
        h('div', { className: 'dsh-sysinfo-heading' },
          h('span', { className: 'dsh-sysinfo-heading-icon', 'aria-hidden': 'true' },
            h(GaugeIcon, { size: 18 })),
          h('div', { className: 'dsh-sysinfo-heading-text' },
            h('h2', { className: 'dsh-sysinfo-title' }, LABEL),
            h('p', { className: 'dsh-sysinfo-subtitle' },
              'CPU、内存、GPU、进程、能耗与磁盘的实时概览'))),
        h('div', { className: 'dsh-sysinfo-actions' },
          h('button', {
            type: 'button',
            className: 'dsh-sysinfo-button',
            title: '在新的浏览器标签页打开仪表盘',
            onClick: onOpenInBrowser,
          }, h(ExternalIcon, { size: 15 }),
          h('span', { className: 'dsh-sysinfo-button-label' }, '在浏览器打开')),
          h('button', {
            type: 'button',
            className: 'dsh-sysinfo-button',
            title: '重新加载仪表盘',
            onClick: onRefresh,
          }, h(RefreshIcon, { size: 15 }),
          h('span', { className: 'dsh-sysinfo-button-label' }, '刷新')),
          h('button', {
            ref: closeRef,
            type: 'button',
            className: 'dsh-sysinfo-button dsh-sysinfo-button--icon dsh-sysinfo-button--close',
            'aria-label': '关闭',
            title: '关闭',
            onClick: onClose,
          }, h(CloseIcon, { size: 16 })))),
        h('div', { className: 'dsh-sysinfo-frame-wrap' },
          h('iframe', {
            ref: frameRef,
            className: 'dsh-sysinfo-frame',
            title: `${LABEL}仪表盘`,
            src,
            referrerPolicy: 'no-referrer',
          }),
          frameState === 'loading' && h('div', {
            className: 'dsh-sysinfo-frame-state',
            role: 'status',
          }, h('span', { className: 'dsh-sysinfo-spinner', 'aria-hidden': 'true' }),
          h('p', { className: 'dsh-sysinfo-frame-note' }, '正在加载系统信息…')),
          frameState === 'failed' && h('div', {
            className: 'dsh-sysinfo-frame-state',
            role: 'alert',
          }, h('p', { className: 'dsh-sysinfo-fallback-title' }, '仪表盘暂时无法在此处显示'),
          h('p', { className: 'dsh-sysinfo-fallback-text' },
            '服务可能仍在启动或页面未能加载。可以稍后点击「刷新」，或在新标签页打开完整仪表盘。'),
          h('button', {
            type: 'button',
            className: 'dsh-sysinfo-button dsh-sysinfo-button--primary',
            onClick: onOpenInBrowser,
          }, '在浏览器打开')))),
      )
    }

    /**
     * Portal the dialog to `document.body` so the sidebar's overflow clip and
     * stacking context cannot cut it off.
     *
     * @param {object} props - All {@link SystemInfoDialog} props.
     */
    function SystemInfoOverlay(props) {
      if (typeof document === 'undefined' || document === null || document.body === null) return null
      return ReactDOM.createPortal(h(SystemInfoDialog, props), document.body)
    }

    /* ------------------------------------------------------------------ */
    /* Sidebar footer action                                               */
    /* ------------------------------------------------------------------ */

    /**
     * Sidebar foot entry: gauge icon plus label when wide, icon-only in the rail.
     * Owns the modal open state and recomputes the palette on each open.
     *
     * @param {{ wide?: boolean }} props - Sidebar column state.
     */
    function SystemInfoAction({ wide }) {
      const [open, setOpen] = React.useState(false)
      const [theme, setTheme] = React.useState('light')
      const [refreshToken, setRefreshToken] = React.useState(0)

      const openModal = React.useCallback(() => {
        setTheme(detectTheme())
        setRefreshToken(0)
        setOpen(true)
      }, [])
      const closeModal = React.useCallback(() => { setOpen(false) }, [])
      const refresh = React.useCallback(() => { setRefreshToken((token) => token + 1) }, [])
      const openInBrowser = React.useCallback(() => { openDashboardInBrowser() }, [])

      return h(React.Fragment, null,
        h('button', {
          type: 'button',
          className: wide
            ? 'dsh-sysinfo-trigger dsh-sysinfo-trigger--wide'
            : 'dsh-sysinfo-trigger dsh-sysinfo-trigger--rail',
          'aria-label': LABEL,
          'aria-haspopup': 'dialog',
          'aria-expanded': open ? 'true' : 'false',
          title: LABEL,
          onClick: openModal,
        },
        h(GaugeIcon, { size: wide ? 16 : 18 }),
        wide && h('span', { className: 'dsh-sysinfo-trigger-label' }, LABEL)),
        open && h(SystemInfoOverlay, {
          theme,
          refreshToken,
          onClose: closeModal,
          onRefresh: refresh,
          onOpenInBrowser: openInBrowser,
        }))
    }

    /* ------------------------------------------------------------------ */
    /* Plugin lifecycle                                                    */
    /* ------------------------------------------------------------------ */

    /**
     * Register the sidebar entry and own the modal stylesheet.
     *
     * Declares `slots` in {@link inject}, but tolerates a context without the
     * service so a partially composed runtime cannot crash activation.
     *
     * @param {object} ctx - Client Cordis context.
     */
    function apply(ctx) {
      if (ctx === undefined || ctx === null) return
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => installModalStyles(), 'dsh-systeminfo: modal styles')
      } else {
        installModalStyles()
      }
      if (ctx.slots === undefined || ctx.slots === null) return
      if (typeof ctx.slots.inject !== 'function' || typeof ctx.slots.register !== 'function') return
      ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
        name: 'sidebar.footer.action',
        id: 'systeminfo',
        order: 90,
        label: '系统信息',
      }, SystemInfoAction))
    }

    exports.inject = ['slots']
    exports.apply = apply
    /*
     * Headless-test seam: the pieces the verification harness renders without a
     * browser. The loader ignores unknown exports; nothing in the GUI uses this.
     */
    exports.__test__ = {
      SystemInfoAction,
      SystemInfoDialog,
      SystemInfoOverlay,
      GaugeIcon,
      BASE_PATH,
      STYLE_ID,
      detectTheme,
      dashboardUrl,
    }

    return module.exports
  },
})