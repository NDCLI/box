import { render } from 'solid-js/web'
import ViewerPage from './pages/ViewerPage'
import css from './styles.css?inline'

/**
 * @param {HTMLElement} host
 * @param {any} source
 * @param {((text: string) => string) | null} [translate]
 */
export function mountViewer(host, source, translate) {
  const shadow = host.shadowRoot || host.attachShadow({ mode: 'open' })
  shadow.replaceChildren()
  const style = document.createElement('style')
  style.textContent = css.replace(':root', ':host') + `
    :host {
      display: block;
      min-height: 0;
      overflow: hidden;
      font-family: var(--font-sans, 'Inter', 'Segoe UI', sans-serif);
      color: var(--text-primary, #f1f5f9);
      background: var(--bg-viewport, #070a10);
      --accent: var(--accent-primary, #3b82f6);
      --accent2: var(--accent-primary-hover, #60a5fa);
      --success: var(--status-success, #10b981);
    }
    .viewer-shell { flex-direction: column; min-height: 0; height: 100%; overflow: hidden; background: var(--bg-viewport, #070a10); }
    :host(:fullscreen), .viewer-shell:fullscreen { width: 100vw; height: 100vh; min-height: 100vh; background: var(--bg-viewport, #070a10); }
    .viewer-panel { position: relative; flex: 1 1 0; height: auto; min-height: 0; background: var(--bg-surface, #121824); backdrop-filter: none; }
    .viewer-error { padding: 8px 14px; color: var(--status-danger-text, #fda4af); background: var(--status-danger-subtle, rgba(244,63,94,0.16)); border-bottom: 1px solid var(--status-danger-border, rgba(244,63,94,0.4)); font-size: 12px; }
    .viewer-error button { margin-left: 10px; padding: 3px 8px; border-radius: 6px; border: 1px solid var(--border-strong, #33415c); background: var(--bg-surface, #121824); color: var(--text-primary, #f1f5f9); font-size: 11px; font-weight: 600; }
    .viewer-toolbar { min-height: 36px; height: 38px; padding: 2px 10px; gap: 10px; box-shadow: none; background: var(--bg-surface-elevated, #171f2e); border-bottom: 1px solid var(--border-subtle, #222c3f); }
    .viewer-eyebrow { display: none; }
    .viewer-toolbar-leading { flex: 1; gap: 10px; }
    .viewer-title-block { flex: 1; }
    .viewer-title-block strong { max-width: none; font-size: 12px; color: var(--text-primary, #f1f5f9); font-family: var(--font-mono, monospace); }
    .viewer-filename { color: var(--text-secondary, #94a3b8); font-size: 11px; }
    .viewer-nav-controls, .viewer-zoom-controls { padding: 2px; gap: 2px; border-radius: 7px; border: 1px solid var(--border-subtle, #222c3f); background: var(--bg-surface, #121824); }
    .viewer-icon-btn { width: 24px; height: 24px; font-size: 18px; color: var(--text-primary, #f1f5f9); }
    .viewer-counter { min-width: 62px; font-size: 11px; color: var(--text-secondary, #94a3b8); font-variant-numeric: tabular-nums; }
    .viewer-toolbar-actions { gap: 6px; }
    .viewer-tool-btn, .viewer-zoom-value { min-width: 24px; height: 24px; font-size: 11px; color: var(--text-primary, #f1f5f9); }
    .viewer-zoom-value { min-width: 44px; color: var(--text-secondary, #94a3b8); }
    .viewer-icon-btn:hover:not(:disabled), .viewer-tool-btn:hover, .viewer-zoom-value:hover, .viewer-fit-btn:hover, .viewer-fullscreen-btn:hover { border-color: var(--accent-border, rgba(59,130,246,0.4)); background: var(--accent-subtle, rgba(59,130,246,0.14)); color: var(--accent-text, #93c5fd); }
    .viewer-fit-btn { min-height: 28px; padding: 2px 10px; font-size: 11px; font-weight: 600; border-radius: 6px; border: 1px solid var(--border-strong, #33415c); background: var(--bg-surface, #121824); color: var(--text-primary, #f1f5f9); }
    .viewer-fullscreen-btn { width: 28px; height: 28px; padding: 0; flex-shrink: 0; display: inline-flex; align-items: center; justify-content: center; border-radius: 6px; border: 1px solid var(--border-strong, #33415c); background: var(--bg-surface, #121824); color: var(--text-primary, #f1f5f9); }
    .viewer-fullscreen-btn.active { border-color: var(--accent-primary, #3b82f6); background: var(--accent-primary, #3b82f6); color: #ffffff; }
    .viewer-load-status { padding: 3px 8px; font-size: 11px; font-weight: 500; border-color: var(--status-warning-border, rgba(245,158,11,0.36)); background: var(--status-warning-subtle, rgba(245,158,11,0.14)); color: var(--status-warning-text, #fcd34d); }
    .viewer-load-status-ready { border-color: var(--status-success-border, rgba(16,185,129,0.34)); background: var(--status-success-subtle, rgba(16,185,129,0.14)); color: var(--status-success-text, #6ee7b7); }
    .viewer-stage { background: var(--bg-viewport, #070a10); }
    .viewer-meta { display: flex; padding: 3px 10px; min-height: 30px; height: 34px; gap: 8px; background: var(--bg-surface-elevated, #171f2e); border-top: 1px solid var(--border-subtle, #222c3f); }
    .viewer-meta-content { flex: 1; min-width: 0; display: flex; flex-wrap: nowrap; align-items: center; gap: 8px; }
    .viewer-current-name { flex: 0 1 auto; max-width: 35%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; }
    .viewer-search-input { min-width: 0; min-height: 24px; height: 24px; padding: 2px 8px; font-size: 11.5px; border-radius: 6px; border: 1px solid var(--border-strong, #33415c); background: var(--bg-input, #0d131f); color: var(--text-primary, #f1f5f9); }
    .viewer-search-input::placeholder { color: var(--text-muted, #64748b); }
    .viewer-search-input:focus { border-color: var(--border-focus, #3b82f6); background: var(--bg-input, #0d131f); box-shadow: 0 0 0 3px var(--accent-subtle, rgba(59,130,246,0.14)); }
    .viewer-toolbar .box-toggle-btn { height: 28px; padding: 2px 10px; font-size: 11px; font-weight: 600; border-radius: 6px; border: 1px solid var(--border-strong, #33415c); background: var(--bg-surface, #121824); color: var(--text-primary, #f1f5f9); }
    .viewer-toolbar .box-toggle-btn.active { border-color: var(--accent-primary, #3b82f6); background: var(--accent-primary, #3b82f6); color: #ffffff; }
    .viewer-toolbar .viewer-sort-btn { display: inline-flex; align-items: center; gap: 5px; height: 28px; padding: 2px 9px; font-size: 11px; font-weight: 600; border-radius: 6px; border: 1px solid var(--border-strong, #33415c); background: var(--bg-surface, #121824); color: var(--text-primary, #f1f5f9); white-space: nowrap; flex-shrink: 0; }
    .viewer-toolbar .viewer-sort-btn:hover { border-color: var(--accent-border, rgba(59,130,246,0.45)); background: var(--accent-subtle, rgba(59,130,246,0.14)); color: var(--accent-text, #93c5fd); }
    .viewer-toolbar .viewer-sort-btn.active { border-color: var(--accent-primary, #3b82f6); background: var(--accent-primary, #3b82f6); color: #ffffff; }
    .viewer-sort-icon { flex-shrink: 0; }
    .viewer-toolbar .box-color-btn { position: relative; display: inline-flex; align-items: center; gap: 5px; height: 28px; padding: 2px 9px; font-size: 11px; font-weight: 600; border-radius: 6px; border: 1px solid var(--border-strong, #33415c); background: var(--bg-surface, #121824); color: var(--text-primary, #f1f5f9); }
    .viewer-toolbar .box-color-btn:hover { border-color: var(--accent-border, rgba(59,130,246,0.45)); background: var(--accent-subtle, rgba(59,130,246,0.14)); color: var(--accent-text, #93c5fd); }
    .viewer-toolbar .box-color-btn.active { border-color: var(--accent-primary, #3b82f6); background: var(--accent-primary, #3b82f6); color: #ffffff; }
    .viewer-toolbar .box-color-btn.is-adjusted:not(.active) { border-color: var(--accent-border, rgba(59,130,246,0.55)); color: var(--accent-text, #93c5fd); }
    .viewer-toolbar .box-color-btn.is-adjusted::after { content: ""; width: 6px; height: 6px; border-radius: 999px; background: var(--status-warning, #f59e0b); flex-shrink: 0; }
    .box-color-icon { flex-shrink: 0; }
    .viewer-toolbar .viewer-shortcuts-btn { position: relative; display: inline-flex; align-items: center; gap: 5px; height: 28px; padding: 2px 9px; font-size: 11px; font-weight: 600; border-radius: 6px; border: 1px solid var(--border-strong, #33415c); background: var(--bg-surface, #121824); color: var(--text-primary, #f1f5f9); white-space: nowrap; flex-shrink: 0; }
    .viewer-toolbar .viewer-shortcuts-btn:hover { border-color: var(--accent-border, rgba(59,130,246,0.45)); background: var(--accent-subtle, rgba(59,130,246,0.14)); color: var(--accent-text, #93c5fd); }
    .viewer-toolbar .viewer-shortcuts-btn.active { border-color: var(--accent-primary, #3b82f6); background: var(--accent-primary, #3b82f6); color: #ffffff; }
    .viewer-shortcuts-icon { flex-shrink: 0; }
    .box-history-group { display: inline-flex; align-items: center; padding: 2px; gap: 2px; border-radius: 7px; border: 1px solid var(--border-subtle, #222c3f); background: var(--bg-surface, #121824); }
    .box-history-btn { width: 24px; height: 24px; display: inline-flex; align-items: center; justify-content: center; border: 1px solid transparent; border-radius: 5px; background: transparent; color: var(--text-primary, #f1f5f9); font-size: 13px; line-height: 1; }
    .box-history-btn:hover:not(:disabled) { border-color: var(--accent-border, rgba(59,130,246,0.4)); background: var(--accent-subtle, rgba(59,130,246,0.14)); color: var(--accent-text, #93c5fd); }
    .box-history-btn:disabled { opacity: 0.35; cursor: not-allowed; }
    .viewer-annotation-bar { display: flex; flex: 0 0 auto; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 6px; min-height: 34px; padding: 3px 10px; background: var(--bg-surface, #121824); border-bottom: 1px solid var(--border-subtle, #222c3f); z-index: 2; }
    .viewer-annot-group { display: flex; align-items: center; gap: 5px; flex-wrap: wrap; }
    .viewer-mode-group { display: inline-flex; padding: 2px; gap: 2px; border-radius: 6px; border: 1px solid var(--border-subtle, #222c3f); background: var(--bg-surface-elevated, #171f2e); }
    .viewer-mode-btn { width: 28px; height: 24px; padding: 0; display: inline-flex; align-items: center; justify-content: center; border-radius: 4px; border: 1px solid transparent; background: transparent; color: var(--text-secondary, #94a3b8); cursor: pointer; }
    .viewer-mode-btn:hover:not(:disabled) { color: var(--text-primary, #f1f5f9); background: var(--bg-surface-hover, rgba(255,255,255,0.06)); }
    .viewer-mode-btn.active { background: var(--accent-primary, #3b82f6); color: var(--text-inverse, #ffffff); }
    .viewer-mode-btn:disabled { opacity: 0.35; cursor: not-allowed; }
    .viewer-label-picker { display: inline-flex; align-items: center; gap: 5px; padding: 2px 6px 2px 7px; height: 26px; border-radius: 6px; border: 1px solid var(--border-strong, #33415c); background: var(--bg-surface-elevated, #171f2e); font-size: 11px; color: var(--text-secondary, #94a3b8); }
    .viewer-label-dot { width: 8px; height: 8px; border-radius: 999px; flex-shrink: 0; border: 1px solid var(--border-strong, rgba(255,255,255,0.35)); }
    .viewer-label-select { height: 20px; max-width: 145px; border: none; background: transparent; color: var(--text-primary, #f1f5f9); font-size: 11.5px; font-weight: 600; outline: none; cursor: pointer; }
    .viewer-label-select:disabled { opacity: 0.45; cursor: not-allowed; }
    .viewer-label-select option { background: var(--bg-surface, #121824); color: var(--text-primary, #f1f5f9); }
    .viewer-annotation-bar .box-label-change-select { height: 26px; max-width: 145px; padding: 2px 6px; border-radius: 6px; border: 1px solid var(--border-strong, #33415c); background: var(--bg-surface-elevated, #171f2e); color: var(--text-primary, #f1f5f9); font-size: 11.5px; font-weight: 600; outline: none; cursor: pointer; }
    .viewer-annotation-bar .box-label-change-select:hover:not(:disabled) { border-color: var(--accent-border, rgba(59,130,246,0.45)); }
    .viewer-annotation-bar .box-label-change-select:disabled { opacity: 0.45; cursor: not-allowed; }
    .viewer-annotation-bar .box-label-change-select option { background: var(--bg-surface, #121824); color: var(--text-primary, #f1f5f9); }
    .viewer-annotation-bar .box-copy-btn, .viewer-annotation-bar .box-remember-btn, .viewer-annotation-bar .box-delete-btn { width: 28px; height: 26px; padding: 0; display: inline-flex; align-items: center; justify-content: center; border-radius: 6px; flex-shrink: 0; cursor: pointer; }
    .viewer-annotation-bar .box-copy-btn { border: 1px solid var(--status-success-border, rgba(16,185,129,0.45)); background: var(--status-success-subtle, rgba(16,185,129,0.16)); color: var(--status-success-text, #6ee7b7); }
    .viewer-annotation-bar .box-copy-btn:hover:not(:disabled) { background: var(--status-success, #10b981); border-color: var(--status-success, #10b981); color: #ffffff; }
    .viewer-annotation-bar .box-copy-btn.active { background: var(--status-success, #10b981); border-color: var(--status-success, #10b981); color: #ffffff; }
    .viewer-annotation-bar .box-copy-btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .viewer-annotation-bar .box-remember-btn { border: 1px solid var(--accent-border, rgba(59,130,246,0.45)); background: var(--accent-subtle, rgba(59,130,246,0.14)); color: var(--accent-text, #93c5fd); }
    .viewer-annotation-bar .box-remember-btn:hover:not(:disabled) { background: var(--accent-primary, #3b82f6); border-color: var(--accent-primary, #3b82f6); color: #ffffff; }
    .viewer-annotation-bar .box-remember-btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .viewer-annotation-bar .box-delete-btn { border: 1px solid var(--status-danger-border, rgba(244,63,94,0.48)); background: var(--status-danger-subtle, rgba(244,63,94,0.16)); color: var(--status-danger-text, #fda4af); }
    .viewer-annotation-bar .box-delete-btn:hover:not(:disabled) { background: var(--status-danger, #f43f5e); border-color: var(--status-danger, #f43f5e); color: #ffffff; }
    .viewer-annotation-bar .box-delete-btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .viewer-annotation-bar .box-unhide-btn { height: 26px; padding: 2px 10px; font-size: 11px; font-weight: 600; border-radius: 999px; border: 1px solid var(--accent-border, rgba(59,130,246,0.45)); background: var(--accent-subtle, rgba(59,130,246,0.16)); color: var(--accent-text, #93c5fd); cursor: pointer; white-space: nowrap; }
    .viewer-annotation-bar .box-unhide-btn:hover { background: var(--accent-primary, #3b82f6); border-color: var(--accent-primary, #3b82f6); color: #ffffff; }
    .box-paste-group { display: inline-flex; align-items: center; border-radius: 6px; overflow: hidden; border: 1px solid var(--status-warning-border, rgba(245,158,11,0.5)); background: var(--status-warning-subtle, rgba(245,158,11,0.16)); }
    .box-paste-btn { min-width: 28px; height: 24px; padding: 0 6px; display: inline-flex; align-items: center; justify-content: center; gap: 3px; font-size: 11px; font-weight: 600; border: none; background: transparent; color: var(--status-warning-text, #fcd34d); cursor: pointer; }
    .box-paste-btn:hover:not(:disabled) { background: var(--status-warning, #f59e0b); color: #ffffff; }
    .box-paste-btn:disabled { opacity: 0.5; cursor: not-allowed; }
    .box-paste-count { font-size: 10px; font-weight: 700; line-height: 1; padding: 1px 4px; border-radius: 999px; background: rgba(245,158,11,0.28); color: inherit; }
    .box-paste-clear { height: 24px; width: 20px; font-size: 14px; line-height: 1; border: none; border-left: 1px solid var(--status-warning-border, rgba(245,158,11,0.35)); background: transparent; color: var(--status-warning-text, #fcd34d); cursor: pointer; }
    .box-paste-clear:hover:not(:disabled) { background: var(--status-danger-subtle, rgba(244,63,94,0.25)); color: var(--status-danger-text, #fda4af); }
    .viewer-annot-hint { margin-left: auto; font-size: 11px; color: var(--text-muted, #94a3b8); font-family: var(--font-mono, monospace); white-space: nowrap; }
    .viewer-annot-syncing { color: var(--status-warning-text, #fcd34d); font-weight: 600; }
    .viewer-stage-wrap { position: relative; flex: 1 1 auto; min-height: 0; display: flex; flex-direction: column; overflow: hidden; }
    .copy-box-popover { position: absolute; top: 10px; right: 12px; z-index: 40; width: 310px; padding: 12px; border-radius: 10px; border: 1px solid var(--border-strong, #33415c); background: var(--bg-surface-elevated, #171f2e); box-shadow: var(--shadow-popover, 0 12px 28px rgba(0,0,0,0.45)); display: flex; flex-direction: column; gap: 10px; font-size: 12px; color: var(--text-primary, #f1f5f9); }
    .copy-box-header { display: flex; flex-direction: column; gap: 2px; }
    .copy-box-header strong { font-size: 12.5px; color: var(--text-primary, #ffffff); }
    .copy-box-sub { font-size: 11px; color: var(--text-secondary, #94a3b8); }
    .copy-box-row { display: flex; align-items: center; gap: 8px; }
    .copy-box-row label { font-size: 11.5px; color: var(--text-secondary, #94a3b8); white-space: nowrap; }
    .copy-box-row input { width: 76px; height: 28px; padding: 2px 8px; border-radius: 6px; border: 1px solid var(--border-strong, #33415c); background: var(--bg-input, #0d131f); color: var(--text-primary, #f1f5f9); font-size: 12px; }
    .copy-box-max { font-size: 11px; color: var(--text-muted, #64748b); }
    .copy-box-preview { padding: 6px 8px; border-radius: 6px; background: var(--accent-subtle, rgba(59,130,246,0.1)); border: 1px solid var(--accent-border, rgba(59,130,246,0.28)); font-size: 11px; color: var(--accent-text, #bfdbfe); line-height: 1.4; }
    .copy-box-checkbox { display: flex; align-items: center; gap: 6px; font-size: 11.5px; color: var(--text-secondary, #94a3b8); cursor: pointer; }
    .copy-box-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 2px; }
    .copy-box-cancel, .copy-box-confirm { height: 28px; padding: 0 12px; border-radius: 6px; font-size: 11.5px; font-weight: 600; border: 1px solid var(--border-strong, #33415c); }
    .copy-box-cancel { background: var(--bg-surface, #121824); color: var(--text-secondary, #94a3b8); }
    .copy-box-confirm { background: var(--accent-primary, #3b82f6); border-color: var(--accent-primary, #3b82f6); color: #ffffff; }
    .copy-box-confirm:disabled { opacity: 0.5; cursor: not-allowed; }
    .copy-box-notice { position: absolute; top: 10px; right: 12px; z-index: 39; display: flex; align-items: center; gap: 10px; max-width: 380px; padding: 8px 12px; border-radius: 8px; font-size: 11.5px; font-weight: 500; box-shadow: var(--shadow-popover, 0 8px 20px rgba(0,0,0,0.35)); }
    .copy-box-notice-success { background: var(--status-success-subtle, rgba(16,185,129,0.18)); border: 1px solid var(--status-success-border, rgba(16,185,129,0.45)); color: var(--status-success-text, #6ee7b7); }
    .copy-box-notice-info { background: var(--accent-subtle, rgba(59,130,246,0.18)); border: 1px solid var(--accent-border, rgba(59,130,246,0.45)); color: var(--accent-text, #93c5fd); }
    .copy-box-notice-error { background: var(--status-danger-subtle, rgba(244,63,94,0.18)); border: 1px solid var(--status-danger-border, rgba(244,63,94,0.45)); color: var(--status-danger-text, #fda4af); }
    .copy-box-notice-close { background: none; border: none; color: inherit; font-size: 15px; line-height: 1; padding: 0 2px; cursor: pointer; }
    .color-settings-popover { position: absolute; top: 10px; right: 12px; z-index: 41; width: 274px; padding: 11px 13px; border-radius: 10px; border: 1px solid var(--border-strong, #33415c); background: var(--bg-surface-elevated, #171f2e); box-shadow: var(--shadow-popover, 0 12px 28px rgba(0,0,0,0.45)); display: flex; flex-direction: column; gap: 10px; font-size: 12px; color: var(--text-primary, #f1f5f9); }
    .color-settings-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .color-settings-header strong { font-size: 12.5px; font-weight: 600; color: var(--text-primary, #ffffff); }
    .color-settings-header-actions { display: inline-flex; align-items: center; gap: 6px; }
    .color-settings-reset { height: 22px; padding: 0 8px; border-radius: 5px; border: 1px solid var(--border-strong, #33415c); background: var(--bg-surface, #121824); color: var(--text-secondary, #94a3b8); font-size: 11px; font-weight: 600; }
    .color-settings-reset:hover:not(:disabled) { border-color: var(--accent-border, rgba(59,130,246,0.45)); color: var(--accent-text, #93c5fd); }
    .color-settings-reset:disabled { opacity: 0.4; cursor: not-allowed; }
    .color-settings-close { width: 22px; height: 22px; display: inline-flex; align-items: center; justify-content: center; border: none; border-radius: 5px; background: transparent; color: var(--text-secondary, #94a3b8); font-size: 16px; line-height: 1; }
    .color-settings-close:hover { background: var(--bg-surface-hover, rgba(255,255,255,0.08)); color: var(--text-primary, #ffffff); }
    .color-settings-list { display: flex; flex-direction: column; gap: 9px; }
    .color-slider-row { display: grid; grid-template-columns: 76px minmax(0, 1fr) 40px; align-items: center; gap: 8px; font-size: 11.5px; color: var(--text-secondary, #94a3b8); }
    .color-slider-label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .color-slider-value { text-align: right; font-family: var(--font-mono, monospace); font-size: 11px; color: var(--text-primary, #f1f5f9); font-variant-numeric: tabular-nums; }
    .color-slider-input { -webkit-appearance: none; appearance: none; width: 100%; height: 4px; border-radius: 999px; background: linear-gradient(to right, var(--accent-primary, #3b82f6) 0%, var(--accent-primary, #3b82f6) var(--slider-pct, 50%), var(--border-strong, #33415c) var(--slider-pct, 50%), var(--border-strong, #33415c) 100%); outline: none; cursor: pointer; }
    .color-slider-input:focus-visible { outline: 2px solid var(--border-focus, #3b82f6); outline-offset: 4px; }
    .color-slider-input::-webkit-slider-thumb { -webkit-appearance: none; appearance: none; width: 13px; height: 13px; border-radius: 999px; background: #ffffff; border: 2px solid var(--accent-primary, #3b82f6); box-shadow: 0 1px 3px rgba(0,0,0,0.35); cursor: pointer; transition: transform 120ms ease; }
    .color-slider-input::-webkit-slider-thumb:hover { transform: scale(1.12); }
    .color-slider-input::-moz-range-thumb { width: 13px; height: 13px; border-radius: 999px; background: #ffffff; border: 2px solid var(--accent-primary, #3b82f6); box-shadow: 0 1px 3px rgba(0,0,0,0.35); cursor: pointer; }
    .shortcuts-settings-popover { position: absolute; top: 10px; right: 12px; z-index: 41; width: 274px; padding: 11px 13px; border-radius: 10px; border: 1px solid var(--border-strong, #33415c); background: var(--bg-surface-elevated, #171f2e); box-shadow: var(--shadow-popover, 0 12px 28px rgba(0,0,0,0.45)); display: flex; flex-direction: column; gap: 10px; font-size: 12px; color: var(--text-primary, #f1f5f9); }
    .shortcuts-settings-header { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
    .shortcuts-settings-header strong { font-size: 12.5px; font-weight: 600; color: var(--text-primary, #ffffff); }
    .shortcuts-settings-header-actions { display: inline-flex; align-items: center; gap: 6px; }
    .shortcuts-settings-reset { height: 22px; padding: 0 8px; border-radius: 5px; border: 1px solid var(--border-strong, #33415c); background: var(--bg-surface, #121824); color: var(--text-secondary, #94a3b8); font-size: 11px; font-weight: 600; cursor: pointer; }
    .shortcuts-settings-reset:hover { border-color: var(--accent-border, rgba(59,130,246,0.45)); color: var(--accent-text, #93c5fd); }
    .shortcuts-settings-close { width: 22px; height: 22px; display: inline-flex; align-items: center; justify-content: center; border: none; border-radius: 5px; background: transparent; color: var(--text-secondary, #94a3b8); font-size: 16px; line-height: 1; cursor: pointer; }
    .shortcuts-settings-close:hover { background: var(--bg-surface-hover, rgba(255,255,255,0.08)); color: var(--text-primary, #ffffff); }
    .shortcuts-space-toggle { display: flex; align-items: center; gap: 8px; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--border-subtle, #222c3f); background: var(--bg-surface, #121824); font-size: 11.5px; color: var(--text-primary, #f1f5f9); cursor: pointer; user-select: none; }
    .shortcuts-space-checkbox { accent-color: var(--accent-primary, #3b82f6); cursor: pointer; }
    .shortcuts-settings-list { display: flex; flex-direction: column; gap: 7px; }
    .shortcuts-settings-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; font-size: 11.5px; color: var(--text-secondary, #94a3b8); }
    .shortcuts-settings-label { white-space: nowrap; }
    .shortcuts-key-btn { min-width: 82px; height: 26px; padding: 0 9px; border-radius: 6px; border: 1px solid var(--border-strong, #33415c); background: var(--bg-surface, #121824); color: var(--text-primary, #f1f5f9); font-family: var(--font-mono, monospace); font-size: 11px; font-weight: 600; cursor: pointer; text-align: center; }
    .shortcuts-key-btn:hover { border-color: var(--accent-border, rgba(59,130,246,0.45)); color: var(--accent-text, #93c5fd); }
    .shortcuts-key-btn.capturing { border-color: var(--status-warning, #f59e0b); background: var(--status-warning-subtle, rgba(245,158,11,0.16)); color: var(--status-warning-text, #fcd34d); }
    .viewer-job-lock-group { display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0; }
    .viewer-job-lock-select { height: 28px; max-width: 195px; padding: 2px 8px; border-radius: 6px; border: 1px solid var(--border-strong, #33415c); background: var(--bg-surface, #121824); color: var(--text-primary, #f1f5f9); font-size: 11px; font-weight: 600; outline: none; cursor: pointer; }
    .viewer-job-lock-select:hover { border-color: var(--accent-border, rgba(59,130,246,0.45)); }
    .viewer-job-lock-select.is-active { border-color: var(--accent-border, rgba(59,130,246,0.55)); background: var(--accent-subtle, rgba(59,130,246,0.14)); color: var(--accent-text, #93c5fd); }
    .viewer-job-lock-select option { background: var(--bg-surface, #121824); color: var(--text-primary, #f1f5f9); }
    .viewer-job-locked-badge { display: inline-flex; align-items: center; height: 24px; padding: 0 8px; border-radius: 999px; border: 1px solid var(--status-warning-border, rgba(245,158,11,0.45)); background: var(--status-warning-subtle, rgba(245,158,11,0.16)); color: var(--status-warning-text, #fcd34d); font-size: 11px; font-weight: 600; white-space: nowrap; }
    .viewer-mask-overlay-bar { position: absolute; top: 10px; left: 12px; z-index: 38; display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; padding: 5px 8px; border-radius: 9px; border: 1px solid var(--border-strong, #33415c); background: var(--bg-surface-elevated, rgba(23,31,46,0.92)); box-shadow: var(--shadow-popover, 0 8px 24px rgba(0,0,0,0.4)); font-size: 11px; color: var(--text-primary, #f1f5f9); }
    .viewer-mask-overlay-summary { font-family: var(--font-mono, monospace); font-size: 10.5px; font-weight: 600; color: var(--status-warning-text, #fcd34d); padding: 1px 6px; border-radius: 5px; background: var(--status-warning-subtle, rgba(245,158,11,0.16)); border: 1px solid var(--status-warning-border, rgba(245,158,11,0.36)); }
    .viewer-mask-toggle-btn { display: inline-flex; align-items: center; gap: 5px; height: 22px; padding: 0 7px; border-radius: 5px; border: 1px solid var(--border-strong, #33415c); background: var(--bg-surface, #121824); color: var(--text-primary, #f1f5f9); font-size: 11px; font-weight: 500; cursor: pointer; }
    .viewer-mask-toggle-btn.is-hidden { opacity: 0.5; text-decoration: line-through; }
    .viewer-mask-swatch { display: inline-block; width: 9px; height: 9px; border-radius: 2px; border: 1px solid rgba(255,255,255,0.45); flex-shrink: 0; }
    .viewer-mask-close-btn { width: 20px; height: 20px; display: inline-flex; align-items: center; justify-content: center; border-radius: 4px; border: none; background: transparent; color: var(--text-secondary, #94a3b8); font-size: 15px; line-height: 1; cursor: pointer; }
    .viewer-mask-close-btn:hover { background: var(--bg-surface-hover, rgba(255,255,255,0.1)); color: var(--text-primary, #ffffff); }
    .viewer-brush-controls { display: inline-flex; align-items: center; gap: 5px; height: 26px; padding: 0 7px; border-radius: 6px; border: 1px solid var(--accent-border, rgba(59,130,246,0.4)); background: var(--bg-surface-elevated, #171f2e); font-size: 11px; color: var(--text-secondary, #94a3b8); }
    .viewer-brush-slider { width: 68px; height: 4px; accent-color: var(--accent-primary, #3b82f6); cursor: pointer; }
    .viewer-brush-size { min-width: 30px; font-family: var(--font-mono, monospace); font-size: 10.5px; color: var(--text-primary, #f1f5f9); text-align: right; font-variant-numeric: tabular-nums; }
    .viewer-brush-shape-btn { width: 20px; height: 20px; display: inline-flex; align-items: center; justify-content: center; border-radius: 4px; border: 1px solid transparent; background: transparent; color: var(--text-secondary, #94a3b8); cursor: pointer; font-size: 10px; line-height: 1; }
    .viewer-brush-shape-btn.active { border-color: var(--accent-border, rgba(59,130,246,0.5)); background: var(--accent-subtle, rgba(59,130,246,0.18)); color: var(--accent-text, #93c5fd); }
    .color-settings-section { margin-top: 2px; padding-top: 9px; border-top: 1px solid var(--border-subtle, #222c3f); display: flex; flex-direction: column; gap: 8px; }
    .color-settings-section-title { font-size: 10.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.05em; color: var(--text-muted, #64748b); }
    .appearance-color-by { display: grid; grid-template-columns: repeat(3, 1fr); border-radius: 6px; border: 1px solid var(--border-strong, #33415c); overflow: hidden; background: var(--bg-surface, #121824); }
    .appearance-color-by button { height: 24px; border: none; border-right: 1px solid var(--border-subtle, #222c3f); background: transparent; color: var(--text-secondary, #94a3b8); font-size: 11px; font-weight: 600; cursor: pointer; }
    .appearance-color-by button:last-child { border-right: none; }
    .appearance-color-by button:hover { color: var(--text-primary, #f1f5f9); background: var(--bg-surface-hover, rgba(255,255,255,0.06)); }
    .appearance-color-by button.active { color: var(--accent-text, #93c5fd); background: var(--accent-subtle, rgba(59,130,246,0.2)); }
    .viewer-overlap-mode-group { display: inline-flex; align-items: center; padding: 1px; border-radius: 5px; border: 1px solid var(--border-subtle, #222c3f); background: var(--bg-surface, #121824); }
    .viewer-overlap-mode-btn { height: 20px; padding: 0 6px; border: none; border-radius: 4px; background: transparent; color: var(--text-secondary, #94a3b8); font-size: 10.5px; font-weight: 600; cursor: pointer; white-space: nowrap; }
    .viewer-overlap-mode-btn.active { background: var(--accent-primary, #3b82f6); color: #ffffff; }
    .viewer-overlap-mode-btn.is-cut.active { background: var(--status-warning, #f59e0b); color: #0b0f17; }
    .mask-rules-popover { max-height: calc(100% - 20px); overflow-y: auto; position: absolute; top: 10px; left: 12px; z-index: 42; width: 320px; padding: 12px; border-radius: 10px; border: 1px solid var(--border-strong, #33415c); background: var(--bg-surface-elevated, #171f2e); box-shadow: var(--shadow-popover, 0 12px 28px rgba(0,0,0,0.45)); display: flex; flex-direction: column; gap: 9px; font-size: 11.5px; color: var(--text-primary, #f1f5f9); }
    .mask-rules-chips { display: flex; flex-wrap: wrap; gap: 5px; max-height: 110px; overflow-y: auto; }
    .mask-rules-chip { display: inline-flex; align-items: center; gap: 4px; padding: 2px 6px; border-radius: 999px; border: 1px solid var(--accent-border, rgba(59,130,246,0.4)); background: var(--accent-subtle, rgba(59,130,246,0.14)); color: var(--accent-text, #93c5fd); font-size: 10.5px; font-family: var(--font-mono, monospace); }
    .mask-rules-chip button { border: none; background: transparent; color: inherit; cursor: pointer; font-size: 12px; line-height: 1; padding: 0 1px; }
    .mask-rules-add-row { display: flex; align-items: center; gap: 5px; }
    .mask-rules-add-row input { flex: 1; min-width: 0; height: 24px; padding: 2px 6px; border-radius: 5px; border: 1px solid var(--border-strong, #33415c); background: var(--bg-input, #0d131f); color: var(--text-primary, #f1f5f9); font-size: 11px; }
    .mask-rules-add-row button { height: 24px; padding: 0 8px; border-radius: 5px; border: 1px solid var(--accent-border, rgba(59,130,246,0.5)); background: var(--accent-primary, #3b82f6); color: #ffffff; font-size: 11px; font-weight: 600; cursor: pointer; }
    .viewer-mask-floating-toolbar { position: absolute; top: 12px; left: 50%; transform: translateX(-50%); z-index: 40; display: inline-flex; align-items: center; gap: 3px; padding: 4px 6px; border-radius: 12px; border: 1px solid var(--border-strong, #33415c); background: var(--bg-surface-elevated, rgba(23,31,46,0.96)); box-shadow: var(--shadow-popover, 0 10px 28px rgba(0,0,0,0.45)); }
    .viewer-mask-ft-btn { width: 32px; height: 30px; display: inline-flex; align-items: center; justify-content: center; border-radius: 8px; border: 1px solid transparent; background: transparent; color: var(--text-primary, #f1f5f9); cursor: pointer; transition: background 120ms ease, color 120ms ease; }
    .viewer-mask-ft-btn.is-handle { cursor: grab; touch-action: none; font-size: 18px; width: 22px; }
    .viewer-mask-ft-btn.is-continue { color: var(--status-success-text, #6ee7b7); }
    .viewer-mask-ft-btn:disabled { opacity: 0.45; cursor: default; }
    .viewer-mask-ft-size { width: 50px; height: 26px; padding: 0 3px; border: 1px solid var(--border-strong, #33415c); color: inherit; background: transparent; border-radius: 5px; font: inherit; }
    .viewer-mask-ft-btn:hover { background: var(--bg-surface-hover, rgba(255,255,255,0.08)); }
    .viewer-mask-ft-btn.active { background: var(--accent-subtle, rgba(59,130,246,0.22)); border-color: var(--accent-border, rgba(59,130,246,0.5)); color: var(--accent-text, #93c5fd); }
    .viewer-mask-ft-btn.is-done { color: var(--status-success-text, #6ee7b7); }
    .viewer-mask-ft-btn.is-done:hover { background: var(--status-success-subtle, rgba(16,185,129,0.2)); }
    .viewer-mask-ft-divider { width: 1px; height: 18px; margin: 0 2px; background: var(--border-subtle, #222c3f); }
  `
  const element = document.createElement('div')
  element.style.height = '100%'
  shadow.append(style, element)
  let viewerApi = null
  const dispose = render(() => <ViewerPage source={source} initialRouteState={{ index: source.initialIndex || 0 }} onRegisterApi={(api) => { viewerApi = api }} />, element)
  const originals = new WeakMap()
  const attrOriginals = new WeakMap()
  const TRANSLATABLE_ATTRS = ['title', 'placeholder', 'aria-label']
  let activeTranslate = typeof translate === 'function' ? translate : null
  let observer = null

  const localizeTextNode = (node) => {
    const previous = originals.get(node)
    const current = node.textContent
    const original = previous && current === previous.translated ? previous.original : current
    const translated = activeTranslate ? activeTranslate(original) : original
    originals.set(node, { original, translated })
    if (current !== translated) node.textContent = translated
  }
  const localizeElementAttrs = (el, attrs = TRANSLATABLE_ATTRS) => {
    let saved = attrOriginals.get(el)
    for (const attr of attrs) {
      if (!el.hasAttribute(attr)) continue
      if (!saved) {
        saved = {}
        attrOriginals.set(el, saved)
      }
      const current = el.getAttribute(attr) || ''
      const prev = saved[attr]
      const original = prev && current === prev.translated ? prev.original : current
      const translated = activeTranslate ? activeTranslate(original) : original
      saved[attr] = { original, translated }
      if (current !== translated) el.setAttribute(attr, translated)
    }
  }
  const localizeSubtree = (root) => {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
    while (walker.nextNode()) {
      localizeTextNode(walker.currentNode)
    }
    if (root.nodeType === 1) {
      localizeElementAttrs(root)
      root.querySelectorAll('[title], [placeholder], [aria-label]').forEach((el) => {
        localizeElementAttrs(el)
      })
    }
  }

  const attachObserver = () => {
    if (observer) return
    observer = new MutationObserver((records) => {
      if (!activeTranslate) return
      try {
        for (const record of records) {
          if (record.type === 'characterData') {
            if (record.target.nodeType === 3 && record.target.isConnected) {
              localizeTextNode(record.target)
            }
          } else if (record.type === 'attributes') {
            if (record.target.nodeType === 1 && record.attributeName && record.target.isConnected) {
              localizeElementAttrs(record.target, [record.attributeName])
            }
          } else if (record.type === 'childList') {
            for (const added of record.addedNodes) {
              if (!added.isConnected) continue
              if (added.nodeType === 3) localizeTextNode(added)
              else if (added.nodeType === 1) localizeSubtree(added)
            }
          }
        }
      } finally {
        observer?.takeRecords()
      }
    })
    observer.observe(element, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: TRANSLATABLE_ATTRS })
  }

  const detachObserver = () => {
    if (!observer) return
    observer.disconnect()
    observer = null
  }

  const applyTranslate = (nextTranslate) => {
    const nextFn = typeof nextTranslate === 'function' ? nextTranslate : null
    const wasActive = Boolean(activeTranslate)
    activeTranslate = nextFn
    if (activeTranslate) {
      localizeSubtree(element)
      observer?.takeRecords()
      attachObserver()
    } else {
      detachObserver()
      if (wasActive) {
        localizeSubtree(element)
      }
    }
  }

  if (activeTranslate) {
    applyTranslate(activeTranslate)
  }

  return {
    dispose: () => { detachObserver(); dispose(); shadow.replaceChildren() },
    setTranslate: (nextTranslate) => applyTranslate(nextTranslate),
    updateAnnotations: (nextAnnotations) => viewerApi?.updateAnnotations?.(nextAnnotations),
    focusTarget: (target) => viewerApi?.focusTarget?.(target) === true,
    setIssues: (nextIssues) => viewerApi?.setIssues?.(nextIssues),
    getEditState: () => viewerApi?.getEditState(),
    savePendingChanges: async () => (await viewerApi?.savePendingChanges()) === true,
  }
}
