// ==UserScript==
// @name         yotsubagpu
// @namespace    ear1
// @version      2.31
// @description  Pure-DOM Colab GPU helper: Discord or desktop notifications for GPU claims (flags downgrade/CPU fallback) & human checks, optional polite GPU retry with Change-runtime-type recovery & High-RAM preservation, and optional idle auto-disconnect to save compute units.
// @license      MIT
// @homepageURL  https://github.com/sotsuba/yotsubagpu
// @supportURL   https://github.com/sotsuba/yotsubagpu/issues
// @updateURL    https://raw.githubusercontent.com/sotsuba/yotsubagpu/main/yotsubagpu.user.js
// @downloadURL  https://raw.githubusercontent.com/sotsuba/yotsubagpu/main/yotsubagpu.user.js
// @match        https://colab.research.google.com/*
// @noframes
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_notification
// @connect      discord.com
// @connect      discordapp.com
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';
  if (window.top !== window.self) return;

  // ---------------------------------------------------------------------------
  // Constants & regexes
  // ---------------------------------------------------------------------------
  const CAPTCHA_PATTERNS = /not a robot|still there|are you a robot|recaptcha|xác minh|bạn vẫn ở đó/i;
  const LIMIT_STOP_PATTERNS = /usage limits?|too many sessions|quota|limit reached|giới hạn sử dụng|quá nhiều phiên|vượt quá giới hạn/i;
  const BACKEND_FAIL_PATTERNS = /failed to assign a backend|no backend with gpu available|would you like to use a runtime with no accelerator|không thể chỉ định phụ trợ|không có phụ trợ.*gpu/i;
  const PERMISSION_PATTERNS = /(?:permit|allow) this notebook to access|authorize colab to access|drive authorization required|cho phép sổ (?:tay|ghi chú) này/i;
  const CONNECTING_UI_RE = /\b(?:connecting|reconnecting|allocating|initializing|busy)\b|đang kết nối|đang khởi tạo|đang phân bổ/i;

  const REPEAT_MS = 5 * 60 * 1000;        // human check reminder: 5 min, then doubling up to 1 h
  const GPU_NAME_WAIT_MS = 15 * 1000;     // wait briefly for <colab-runtime-status> to render GPU model
  const CPU_FALLBACK_WAIT_MS = 10 * 1000; // wall-clock wait before confirming CPU fallback (background-tab safe)
  const REQUEST_TTL_MS = 2 * 60 * 1000;   // remember GPU shown on Connect button
  const STUCK_CONNECTING_MS = 90 * 1000;  // recover/alert if Colab frontend freezes on "Connecting..." > 90s
  const MID_RUN_WINDOW_MS = 25 * 1000;    // detect unexpected disconnect shortly after a cell was running
  const USER_ACTIVE_DEFER_MS = 10 * 1000; // defer automated UI clicks/reloads while user moves/clicks/types
  const USER_INTERVENE_BACKOFF_MS = 15 * 1000; // back off cleanly if user interrupts an in-flight menu/dialog step
  const RUN_SETTLE_MS = 4 * 1000;         // a run counts as finished once two ticks in a row see nothing running
  const RUN_NOTIFY_MIN_MS = 30 * 1000;    // shorter runs are not worth a message
  const AWAY_MS = 30 * 1000;              // no input in this tab for this long = the user is not watching it
  const PERMISSION_WAIT_MS = 20 * 1000;   // give the user a moment to answer a permission dialog themselves
  const AUTO_OFF_DEFAULT_MIN = 5;
  const AUTO_OFF_NO_RUN_MIN = 30;         // minimum wait while nothing has run yet, so a fresh GPU is not dropped
  const DISCORD_SILENT = 4096;            // message flag: post without a push notification
  const ONLINE_SETTLE_MS = 30 * 1000;     // after the network returns, let Colab reconnect before retrying
  const MOVE_THROTTLE_MS = 500;           // throttle high-frequency pointermove/wheel tracking

  const MIN_RETRY_INTERVAL_SEC = 30;
  const MIN_RETRY_INTERVAL_MS = MIN_RETRY_INTERVAL_SEC * 1000;
  const DEFAULT_RETRY_INTERVAL_SEC = 30;
  const DEFAULT_RETRY_INTERVAL_MS = DEFAULT_RETRY_INTERVAL_SEC * 1000;
  const RETRY_JITTER_STD_MS = 10 * 1000;  // Gaussian jitter std (~±10s around base interval)
  const MIN_EFFECTIVE_RETRY_MS = 15 * 1000; // hard safety floor on negative Gaussian tail
  const DEFAULT_RETRY_ATTEMPTS = 30;
  const MAX_RETRY_ATTEMPTS = 30;

  const NOTIFY_COLORS = {
    green: 0x22c55e,
    orange: 0xf97316,
    yellow: 0xeab308,
    red: 0xef4444,
    blue: 0x3b82f6,
    gray: 0x64748b,
  };

  const SESSION_RETRY_KEY = 'colab_notify_tab_retry_state';
  const NOTEBOOK_CONFIGS_KEY = 'notebookConfigs';
  const TITLE_PREFIX_RE = /^(?:\[(?:Retry|Idle|Auto-off)[^\]]*\]\s*)+/;
  const STATS_KEY = 'gpuStatsLog';
  const STATS_MAX_EVENTS = 5000;
  const STATS_PANEL_ID = 'yotsubagpu-stats-panel';
  const STATS_RANGES = [['24h', 864e5], ['7d', 7 * 864e5], ['30d', 30 * 864e5], ['All', 0]];
  // Colab copies/pastes cells as an nbformat cell array under this MIME type on the
  // copy/paste DOM events, so scripted ClipboardEvents can move cells without the system clipboard.
  const IPYNB_MIME = 'application/ipynb';
  const CELL_SELECTOR = '.notebook-cell[id^="cell-"]';
  const REPLACE_PANEL_ID = 'yotsubagpu-replace-panel';
  const REPLACE_BACKUP_KEY = 'replaceBackup';
  const TOOLBAR_HOST_ID = 'yotsubagpu-toolbar';
  const TOOLBAR_SYNC_MS = 1000;           // countdown refresh; also re-mounts if Colab re-renders its toolbar
  const TOAST_MS = 5000;

  const GPU_MODEL_RE = /\b(?:(?:NVIDIA|Tesla|GeForce|Quadro)\s+)*(B200|H200|H100|A100|A10G?|L40S?|L4|V100|P100|P4|K80|T4|G4|RTX\s*(?:PRO\s*)?\d{3,4}(?:\s*(?:Ti|Super|Ada))?)\b/i;
  const GPU_GENERIC_RE = /\bGPU\b/i;
  const NO_GPU_RE = /\b(?:no|without|non-?)\s*gpu\b/i;
  const TPU_RE = /\b(?:TPU|V[2-6]E?\d?(?:[_-]\d+)?)\b/i;
  const HIGH_RAM_RE = /\bhigh[- ]?ram\b|ram cao/i;
  const CONNECTED_RE = /\bconnected\b|đã kết nối/i;
  const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
  const ACCOUNT_ARIA_RE = /google account|tài khoản google/i;
  const DISCONNECTED_RE = /\b(?:disconnected|not connected|connecting|reconnecting|allocating|initializing)\b|ngắt kết nối|chưa kết nối|đang kết nối|đang khởi tạo|đang phân bổ/i;

  const MENU_TAGS = new Set(['MD-MENU-ITEM', 'PAPER-ITEM', 'MENUITEM', 'BUTTON']);
  const BTN_TAGS = new Set([
    'BUTTON', 'MD-TEXT-BUTTON', 'MD-FILLED-BUTTON', 'MD-FILLED-TONAL-BUTTON',
    'MD-OUTLINED-BUTTON', 'MD-ELEVATED-BUTTON', 'MWC-BUTTON', 'PAPER-BUTTON', 'COLAB-BUTTON',
  ]);
  const DISCONNECT_CONFIRM_DLG_RE = /disconnect and delete|delete (?:this )?runtime|terminate (?:this )?runtime|runtime state will be lost|local files will be lost|ngắt kết nối và xóa|xóa thời gian chạy|chấm dứt thời gian chạy/i;
  const DISCONNECT_CONFIRM_BTN_RE = /^(?:yes(?:\s*,\s*.*)?|ok|confirm|delete|disconnect(?:\s+and\s+delete)?|terminate|continue|có|đồng ý|xóa)$/i;
  const DISCONNECT_WAIT_MS = 15 * 1000;
  const RUNTIME_TAGS = new Set([
    'COLAB-RUNTIME-STATUS',
    'COLAB-CONNECT-BUTTON',
    'COLAB-USAGE-DISPLAY',
    'COLAB-RESOURCES-PANEL',
    'COLAB-SYSTEM-METRICS',
  ]);
  const SKIP_WALK_TAGS = new Set([
    'SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT', 'SVG', 'PATH', 'CANVAS', 'CODE', 'TEXTAREA',
  ]);
  const SKIP_WALK_CLASSES = ['monaco-editor', 'markdown', 'view-lines', 'output-iframe-container'];

  // ---------------------------------------------------------------------------
  // Runtime state (tab-scoped)
  // ---------------------------------------------------------------------------
  let shownSince = 0;
  let lastSent = 0;
  let connectingSince = 0;
  let stuckNotified = false;
  let cpuFallbackSince = 0;

  let activeGpu = null;        // { gpu, claimedAt }
  let sawDisconnected = false; // a claim only counts as a request if this tab saw the runtime disconnected first
  let pendingClaim = null;     // { requestedGpu, startedAt } while waiting for GPU model text
  let pendingTimer = 0;
  let lastRequestedGpu = null; // { gpu, ts } captured from disconnected Connect badge

  let lastCellRunningAt = 0;   // wall-clock timestamp when a cell was last observed running
  let ourDisconnectUntil = 0;  // grace window when we triggered a disconnect intentionally
  let lastHumanActivityAt = 0; // any trusted mouse/wheel/keyboard activity
  let lastHumanInputAt = 0;    // trusted click/keydown (can dismiss menus/dialogs mid-action)
  let lastMoveTrackAt = 0;

  let idleSince = 0;           // wall-clock timestamp when connected runtime became idle (0 running cells)
  let idleWarned = false;
  let idleDisconnectAt = 0;    // guaranteed disconnect timestamp (always >= warnTime + leadMs)
  let idleBusy = false;
  let idleFailedAt = 0;
  let autoOffMsg = null;       // Discord message that announced the pending disconnect; edited with the outcome

  let run = null;              // { startedAt, lastAt, endedAt, cells, errorsBefore } while cells are running
  let ranSinceConnect = false;
  let permissionSince = 0;
  let permissionNotified = false;
  let captchaReminders = 0;

  let lastKnownBaseTitle = '';
  let cachedAccountLabel = '';
  let lastTitleContext = { domConnected: false, connectingUi: false, userPaused: false };
  let isUpdatingTitle = false;
  let titleGuardWindowStart = 0;
  let titleGuardHits = 0;
  let titleObserver = null;
  let headObserver = null;
  let observedTitleEl = null;
  let observedHeadEl = null;

  let retryState = {
    active: false, attempts: 0, maxAttempts: DEFAULT_RETRY_ATTEMPTS, baseMs: DEFAULT_RETRY_INTERVAL_MS,
    nextAt: 0, busy: false, targetIndex: 0, needSwitchTarget: false, disconnectFailures: 0,
    verifiedDisconnectedTarget: false,
  };

  let wasOffline = false;

  let toolbarUi = null;        // parts built by buildToolbarUi(), once mounted
  let toastUntil = 0;
  let openMenuName = '';       // '' | 'retry' | 'off'

  // ---------------------------------------------------------------------------
  // Tampermonkey menu commands
  // ---------------------------------------------------------------------------
  GM_registerMenuCommand('Set Discord webhook', () => {
    const url = prompt('Discord webhook URL:', GM_getValue('webhook', ''));
    if (url !== null) GM_setValue('webhook', url.trim());
  });

  GM_registerMenuCommand('Toggle desktop notifications', () => {
    const next = !desktopNotificationsOn();
    GM_setValue('desktopNotify', next);
    const discord = GM_getValue('webhook', '') ? 'ON' : 'OFF (no webhook set)';
    alert(`Desktop notifications: ${next ? 'ON' : 'OFF'}\nDiscord: ${discord}`);
  });

  GM_registerMenuCommand('Set mention (e.g. <@123>)', () => {
    const m = prompt('Mention text (empty = none):', GM_getValue('mention', ''));
    if (m !== null) GM_setValue('mention', m.trim());
  });

  GM_registerMenuCommand('Toggle mention on GPU claim', () => {
    const next = !GM_getValue('mentionOnGpu', true);
    GM_setValue('mentionOnGpu', next);
    alert(`Mention on GPU claim: ${next ? 'ON' : 'OFF'}`);
  });

  GM_registerMenuCommand('Check detected GPU status', () => {
    const dom = detectDomRuntime();
    const targets = getTargetGpus();
    const req = getRecentRequestedGpu();
    const cfg = getNotebookConfig();
    const retryInfo = retryState.active
      ? `ON (${retryState.attempts}/${retryState.maxAttempts}, next in ${Math.max(0, Math.round((retryState.nextAt - Date.now()) / 1000))}s)`
      : `OFF (saved: ${cfg.intervalSec}s, max ${cfg.maxAttempts})`;
    const idleInfo = cfg.idleDisconnectMin > 0
      ? (idleSince
          ? `ON (${cfg.idleDisconnectMin}m, idle ${Math.round((Date.now() - idleSince) / 60000)}m${idleWarned ? ', WARNING SENT' : ''})`
          : `ON (${cfg.idleDisconnectMin}m, not idle)`)
      : 'OFF';
    const msg = [
      `DOM: connected=${dom.connected}, isGpu=${dom.isGpu}, gpu=${dom.gpuName || 'none'}`,
      `UI: connecting=${isConnectingUi()}, connectBtn=${findConnectButton() ? 'found' : 'none'}, running=${isAnyCellRunning()}`,
      `Active: ${activeGpu ? activeGpu.gpu : 'none'} | Requested: ${req || 'none'} | High-RAM: ${cfg.wantHighRam ? 'yes' : 'no'}`,
      `Targets (this notebook): ${targets.length ? targets.join(', ') : 'auto/any'}`,
      `Account: ${detectAccountLabel() || 'unknown'}`,
      `Polite retry: ${retryInfo}`,
      `Auto-off: ${idleInfo}`,
      `Desktop notifications: ${desktopNotificationsOn() ? 'ON' : 'OFF'} | Webhook: ${GM_getValue('webhook', '') ? 'set' : 'NOT SET'} | Mention: ${GM_getValue('mention', '') || 'none'}`,
    ].join('\n');
    console.info('[yotsubagpu]', msg, { dom, activeGpu, pendingClaim, lastRequestedGpu, targets, cfg, retryState });
    alert(msg);
  });

  GM_registerMenuCommand('Send test notification', () => {
    const dom = document.body ? detectDomRuntime() : { connected: false, isGpu: false, gpuName: '' };
    const gpuLabel = dom.gpuName || (dom.isGpu ? 'Unknown GPU' : 'None');
    notify('🔵 Test message', {
      color: NOTIFY_COLORS.blue,
      details: `Notifications are working. Detected GPU: ${gpuLabel}.`,
    });
  });

  GM_registerMenuCommand('Show GPU stats', () => showStatsPanel());

  GM_registerMenuCommand('Send GPU stats to Discord (7d)', () => sendStatsToDiscord('7d'));

  // ---------------------------------------------------------------------------
  // Per-notebook config & formatting helpers
  // ---------------------------------------------------------------------------
  function notebookKey() {
    return (location.pathname || '/').replace(/\/+$/, '') || '/';
  }

  function getNotebookConfig() {
    const all = GM_getValue(NOTEBOOK_CONFIGS_KEY, {}) || {};
    const entry = (all && typeof all === 'object' && all[notebookKey()]) || {};
    const idleRaw = Number(entry.idleDisconnectMin);
    return {
      targetGpus: typeof entry.targetGpus === 'string' ? entry.targetGpus : '',
      intervalSec: Math.max(MIN_RETRY_INTERVAL_SEC, Number(entry.intervalSec) || DEFAULT_RETRY_INTERVAL_SEC),
      maxAttempts: Math.min(MAX_RETRY_ATTEMPTS, Math.max(1, Number(entry.maxAttempts) || DEFAULT_RETRY_ATTEMPTS)),
      // Ticked by the user in the retry menu -> always on. Otherwise follow whatever Colab shows.
      highRamPinned: Boolean(entry.highRamPinned),
      wantHighRam: Boolean(entry.highRamPinned || entry.wantHighRam),
      autoOffMin: Math.max(2, Math.round(Number(entry.autoOffMin) || (idleRaw > 0 ? idleRaw : AUTO_OFF_DEFAULT_MIN))),
      idleDisconnectMin: Number.isFinite(idleRaw) && idleRaw > 0 ? Math.max(2, Math.round(idleRaw)) : 0,
    };
  }

  function saveNotebookConfig(patch) {
    const all = Object.assign({}, GM_getValue(NOTEBOOK_CONFIGS_KEY, {}) || {});
    const cur = getNotebookConfig();
    all[notebookKey()] = Object.assign({}, cur, patch);
    GM_setValue(NOTEBOOK_CONFIGS_KEY, all);
  }

  function formatGpuName(raw) {
    if (!raw) return '';
    return String(raw).replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  }

  function normalizeTargetEntry(s) {
    return formatGpuName(s)
      .replace(HIGH_RAM_RE, '')
      .replace(/^(?:NVIDIA|Tesla|GeForce|Quadro)\s+/i, '')
      .replace(/\s+GPU$/i, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toUpperCase();
  }

  function getTargetGpus() {
    const raw = getNotebookConfig().targetGpus;
    if (!raw || !raw.trim()) return [];
    return raw.split(/[,;|]+/).map(normalizeTargetEntry).filter(Boolean);
  }

  function escapeRegExp(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function isTargetGpu(gpu, targets) {
    if (!targets.length) return true;
    const norm = normalizeTargetEntry(gpu);
    return targets.some((t) => norm === t || new RegExp(`\\b${escapeRegExp(t)}\\b`).test(norm));
  }

  function getRecentRequestedGpu() {
    if (!lastRequestedGpu) return '';
    if (Date.now() - lastRequestedGpu.ts > REQUEST_TTL_MS) {
      lastRequestedGpu = null;
      return '';
    }
    return lastRequestedGpu.gpu;
  }

  function cleanDocumentTitle() {
    const stripped = (document.title || '').replace(TITLE_PREFIX_RE, '').trim();
    if (stripped) lastKnownBaseTitle = stripped;
    return stripped;
  }

  function notebookName() {
    const base = cleanDocumentTitle() || lastKnownBaseTitle;
    const raw = base.replace(/\s*-\s*(?:Google\s+)?Colab(?:oratory)?\s*$/i, '').trim();
    return raw || 'Colab notebook';
  }

  function retryPhase(now, ctx = lastTitleContext) {
    if (isOffline()) return 'offline';
    if (retryState.busy) return 'working';
    if (!ctx.domConnected && ctx.connectingUi) return 'connecting';
    if (ctx.userPaused && now >= retryState.nextAt) return 'paused';
    return `${Math.max(0, Math.round((retryState.nextAt - now) / 1000))}s`;
  }

  function computeTabTitlePrefix(now, ctx = lastTitleContext) {
    if (retryState.active) {
      return `[Retry ${retryState.attempts}/${retryState.maxAttempts} • ${retryPhase(now, ctx)}] `;
    }
    if (idleWarned && idleDisconnectAt > 0) {
      const remSec = Math.max(0, Math.round((idleDisconnectAt - now) / 1000));
      const remLabel = remSec >= 90 ? `${Math.ceil(remSec / 60)}m` : `${remSec}s`;
      return `[Auto-off in ${remLabel}] `;
    }
    return '';
  }

  function setDocumentTitleGuarded(desired) {
    if (document.title === desired) return false;
    isUpdatingTitle = true;
    try {
      document.title = desired;
      if (titleObserver && typeof titleObserver.takeRecords === 'function') titleObserver.takeRecords();
      if (headObserver && typeof headObserver.takeRecords === 'function') headObserver.takeRecords();
    } finally {
      isUpdatingTitle = false;
    }
    return true;
  }

  function applyTabTitle(now = Date.now()) {
    const base = cleanDocumentTitle() || lastKnownBaseTitle;
    if (!base) return;
    const prefix = computeTabTitlePrefix(now, lastTitleContext);
    setDocumentTitleGuarded(prefix + base);
  }

  function onTitleMutated() {
    if (isUpdatingTitle) return;
    const now = Date.now();
    const prefix = computeTabTitlePrefix(now, lastTitleContext);
    if (!prefix) {
      cleanDocumentTitle();
      return;
    }
    // Circuit-breaker in case Colab updates document.title in a tight loop.
    if (now - titleGuardWindowStart > 1000) {
      titleGuardWindowStart = now;
      titleGuardHits = 0;
    }
    if (titleGuardHits >= 8) return;
    const base = cleanDocumentTitle() || lastKnownBaseTitle;
    if (!base) return;
    const desired = prefix + base;
    if (document.title !== desired) {
      titleGuardHits += 1;
      setDocumentTitleGuarded(desired);
    }
  }

  function bindTitleElementObserver() {
    if (typeof MutationObserver === 'undefined' || typeof document.querySelector !== 'function') return;
    const titleEl = document.querySelector('title');
    if (titleEl === observedTitleEl && titleObserver && (!titleEl || titleEl.isConnected !== false)) return;
    if (titleObserver) {
      try { titleObserver.disconnect(); } catch {}
      titleObserver = null;
    }
    observedTitleEl = titleEl || null;
    if (!titleEl) return;
    titleObserver = new MutationObserver(onTitleMutated);
    titleObserver.observe(titleEl, { childList: true, characterData: true, subtree: true });
  }

  function ensureTitleObserver() {
    if (typeof MutationObserver === 'undefined') return;
    const head = document.head;
    if (head && (head !== observedHeadEl || !headObserver || head.isConnected === false)) {
      if (headObserver) {
        try { headObserver.disconnect(); } catch {}
        headObserver = null;
      }
      observedHeadEl = head;
      headObserver = new MutationObserver(() => {
        bindTitleElementObserver();
        onTitleMutated();
      });
      headObserver.observe(head, { childList: true });
    }
    bindTitleElementObserver();
  }

  function updateTabTitle(dom, now, connectingUi = null, userPaused = false) {
    lastTitleContext = {
      domConnected: Boolean(dom && dom.connected),
      connectingUi: connectingUi !== null ? Boolean(connectingUi) : isConnectingUi(),
      userPaused: Boolean(userPaused),
    };
    ensureTitleObserver();
    applyTabTitle(now);
  }

  // Google's account chip concatenates "…@gmail.com" with "Google Account", so the
  // greedy TLD match yields "…@gmail.comGoogle"; drop that glued-on suffix.
  function cleanEmail(raw) {
    const s = String(raw || '');
    const trimmed = s.replace(/Google$/, '');
    return trimmed !== s && /\.[a-z]{2,}$/i.test(trimmed) ? trimmed : s;
  }

  function findAccountEmail() {
    const emailIn = (text) => {
      const m = (text || '').match(EMAIL_RE);
      return m ? cleanEmail(m[0]) : '';
    };
    if (!document.body) return '';
    if (typeof document.querySelectorAll === 'function') {
      for (const el of document.querySelectorAll('#gb a[aria-label], .gb_gd, a[aria-label*="@"]')) {
        const email = emailIn(`${el.getAttribute('aria-label') || ''} ${el.textContent || ''}`);
        if (email) return email;
      }
    }
    for (const el of walk(document)) {
      const aria = el.getAttribute('aria-label') || '';
      const email = (ACCOUNT_ARIA_RE.test(aria) && emailIn(aria))
        || (el.classList && el.classList.contains('gb_gd') && emailIn(el.textContent));
      if (email) return email;
    }
    return '';
  }

  function detectAccountLabel() {
    if (cachedAccountLabel) return cachedAccountLabel;
    try { cachedAccountLabel = findAccountEmail(); } catch {}
    if (cachedAccountLabel) return cachedAccountLabel;
    const authMatch = String(location.href || '').match(/[?&]authuser=([^&#]+)/i);
    if (authMatch) {
      try { return `authuser=${decodeURIComponent(authMatch[1])}`; } catch { return `authuser=${authMatch[1]}`; }
    }
    return '';
  }

  function withQuery(url, param) {
    return `${url}${url.includes('?') ? '&' : '?'}${param}`;
  }

  function buildWebhookUrl(rawUrl) {
    if (!rawUrl || /[?&]with_components=/i.test(rawUrl)) return rawUrl;
    return withQuery(rawUrl, 'with_components=true');
  }

  function buildNotebookLinkComponent(url = location.href) {
    if (!url || !/^https?:\/\//i.test(url) || url.length > 512) return null;
    return {
      type: 1,
      components: [
        {
          type: 2,
          style: 5,
          label: 'Open notebook',
          url,
        },
      ],
    };
  }

  // Message layout, so the phone/desktop notification alone is enough to decide what to do:
  //   content = outcome + notebook (+ mention)  |  description = what it means / what to do
  //   footer  = GPU + account, the quiet "which tab was this" line
  function buildMessage(title, opts) {
    const { ping = true, silent = false, color = NOTIFY_COLORS.blue, details = '', fields = [], gpu = '' } = opts;
    const mention = ping && !silent ? GM_getValue('mention', '').trim() : '';
    const name = opts.notebook === false ? '' : ` · ${notebookName().replace(/\.ipynb$/i, '')}`;
    const body = { content: `${title}${name} ${mention}`.trim() };
    const embedFields = fields.filter((f) => f && f.name && f.value);
    const footer = [gpu, opts.account === false ? '' : detectAccountLabel()].filter(Boolean).join(' · ');
    if (details || embedFields.length || footer) {
      const embed = { color };
      if (details) embed.description = details;
      if (embedFields.length) embed.fields = embedFields;
      if (footer) embed.footer = { text: footer };
      body.embeds = [embed];
    }
    const linkRow = buildNotebookLinkComponent(location.href);
    if (linkRow) body.components = [linkRow];
    return body;
  }

  function sendWebhook(method, url, body, onOk = () => {}) {
    const post = (targetUrl, payload, allowFallback) => {
      GM_xmlhttpRequest({
        method,
        url: targetUrl,
        headers: { 'Content-Type': 'application/json' },
        data: JSON.stringify(payload),
        onload: (res) => {
          if (res.status === 400 && allowFallback && payload.components) {
            console.warn('[yotsubagpu] webhook rejected components (HTTP 400), retrying without components:', res.responseText);
            const fbEmbed = Object.assign({}, payload.embeds ? payload.embeds[0] : { color: NOTIFY_COLORS.blue });
            fbEmbed.description = [fbEmbed.description, `[Open notebook](<${location.href}>)`].filter(Boolean).join('\n');
            const fallback = Object.assign({}, payload, { embeds: [fbEmbed] });
            delete fallback.components;
            post(url, fallback, false);
            return;
          }
          if (res.status >= 400) console.warn('[yotsubagpu] webhook HTTP', res.status, res.responseText);
          else onOk(res);
        },
        onerror: (e) => console.warn('[yotsubagpu] webhook failed', e),
      });
    };
    post(body.components ? buildWebhookUrl(url) : url, body, true);
  }

  // Until the user picks, desktop notifications stand in for Discord while no webhook is set.
  function desktopNotificationsOn() {
    const saved = GM_getValue('desktopNotify', null);
    return typeof saved === 'boolean' ? saved : !GM_getValue('webhook', '');
  }

  function notifyDesktop(title, { details = '' }) {
    if (typeof GM_notification !== 'function') return;
    // Discord renders <t:unix:R> as a live countdown; a desktop notification needs a plain time.
    const text = details.replace(/<t:(\d+):R>/g, (_, sec) => `at ${new Date(sec * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`);
    GM_notification({
      title,
      text: [notebookName(), text].filter(Boolean).join('\n'),
      onclick: () => window.focus(),
    });
  }

  // Options: ping (mention), silent (no push, Discord only), color, details, fields, gpu, track (returns a handle for updateMessage).
  function notify(title, opts = {}) {
    const url = GM_getValue('webhook', '');
    if (!opts.silent && !opts.discordOnly && desktopNotificationsOn()) notifyDesktop(title, opts);
    if (!url) return null;
    const body = buildMessage(title, opts);
    if (opts.silent) body.flags = DISCORD_SILENT;
    if (!opts.track) {
      sendWebhook('POST', url, body);
      return null;
    }
    const handle = { id: '' };
    sendWebhook('POST', withQuery(url, 'wait=true'), body, (res) => {
      try { handle.id = String(JSON.parse(res.responseText).id || ''); } catch {}
    });
    return handle;
  }

  // Edits never push a notification, so follow-ups stay quiet. False if the message id is not known.
  function updateMessage(handle, title, opts = {}) {
    const url = GM_getValue('webhook', '');
    if (!url || !handle || !handle.id) return false;
    const [base, query] = url.split('?');
    const target = `${base.replace(/\/+$/, '')}/messages/${handle.id}${query ? `?${query}` : ''}`;
    sendWebhook('PATCH', target, buildMessage(title, Object.assign({}, opts, { ping: false })));
    return true;
  }

  // ---------------------------------------------------------------------------
  // GPU request stats (local log in Tampermonkey storage, shared by all tabs)
  //   attempt: one Connect outcome  -> res: ok | wrong | nobackend | unverified
  //   hunt:    one polite-retry run -> res: ok | fail | manual | unverified
  // ---------------------------------------------------------------------------
  function loadStats() {
    const raw = GM_getValue(STATS_KEY, []);
    return Array.isArray(raw) ? raw : [];
  }

  function recordStat(type, data = {}) {
    try {
      const log = loadStats().slice();
      log.push(Object.assign({
        t: Date.now(),
        type,
        acct: detectAccountLabel() || 'unknown',
        nb: notebookName(),
      }, data));
      if (log.length > STATS_MAX_EVENTS) log.splice(0, log.length - STATS_MAX_EVENTS);
      GM_setValue(STATS_KEY, log);
    } catch (err) {
      console.warn('[yotsubagpu] stats record failed', err);
    }
  }

  function recordAttempt(res, got, wanted) {
    recordStat('attempt', {
      res,
      got: got || '',
      wanted: wanted || '',
      retry: Boolean(retryState.active),
      attempt: retryState.active ? retryState.attempts : 0,
    });
  }

  function huntResultFromReason(reason) {
    if (/^claimed /.test(reason)) return 'ok';
    if (/^connected to GPU/.test(reason)) return 'unverified';
    if (/stopped manually|cell is currently running/.test(reason)) return 'manual';
    return 'fail';
  }

  function statsBucket() {
    return { n: 0, ok: 0, wrong: 0, nobackend: 0, unverified: 0 };
  }

  function statsRate(b) {
    const decided = b.ok + b.wrong + b.nobackend;
    return decided ? b.ok / decided : null;
  }

  function fmtPct(r) {
    return r === null || r === undefined ? '—' : `${Math.round(r * 100)}%`;
  }

  function fmtDuration(ms) {
    if (!ms || ms < 0) return '—';
    const m = Math.round(ms / 60000);
    return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}`;
  }

  function fmtTook(ms) {
    return ms < 60000 ? `${Math.max(0, Math.round(ms / 1000))}s` : fmtDuration(ms);
  }

  function computeStats(events, since = 0) {
    const evs = events.filter((e) => e && e.t >= since);
    const total = statsBucket();
    const byAcct = {};
    const byWanted = {};
    const byHour = Array.from({ length: 24 }, statsBucket);
    const got = {};
    const add = (b, e) => {
      b.n += 1;
      if (e.res in b) b[e.res] += 1;
    };
    for (const e of evs) {
      if (e.type !== 'attempt') continue;
      add(total, e);
      add(byAcct[e.acct] || (byAcct[e.acct] = statsBucket()), e);
      const w = e.wanted || 'any';
      add(byWanted[w] || (byWanted[w] = statsBucket()), e);
      add(byHour[new Date(e.t).getHours()], e);
      const g = e.res === 'nobackend' ? 'no backend' : (e.got || 'unknown');
      got[g] = (got[g] || 0) + 1;
    }
    const hunts = evs.filter((e) => e.type === 'hunt');
    const huntOk = hunts.filter((e) => e.res === 'ok');
    const huntFail = hunts.filter((e) => e.res === 'fail');
    const failReasons = {};
    for (const e of huntFail) {
      const r = String(e.reason || 'unknown').replace(/\s*\(.*\)\s*/g, ' ').trim();
      failReasons[r] = (failReasons[r] || 0) + 1;
    }
    const avg = (arr, k) => (arr.length ? arr.reduce((s, e) => s + (Number(e[k]) || 0), 0) / arr.length : 0);
    return {
      total,
      byAcct,
      byWanted,
      byHour,
      got,
      hunts: {
        n: hunts.length,
        ok: huntOk.length,
        fail: huntFail.length,
        manual: hunts.filter((e) => e.res === 'manual').length,
        rate: (huntOk.length + huntFail.length) ? huntOk.length / (huntOk.length + huntFail.length) : null,
        avgAttemptsToOk: avg(huntOk, 'attempts'),
        avgMsToOk: avg(huntOk, 'ms'),
        failReasons,
      },
      recent: evs.slice().sort((a, b) => b.t - a.t).slice(0, 15),
    };
  }

  function statsSince(rangeKey) {
    const r = STATS_RANGES.find(([k]) => k === rangeKey) || STATS_RANGES[1];
    return r[1] ? Date.now() - r[1] : 0;
  }

  function statsToCsv(events) {
    const cols = ['time', 'type', 'account', 'notebook', 'result', 'got', 'wanted', 'attempt', 'retry', 'hunt_attempts', 'hunt_minutes', 'reason'];
    const esc = (v) => {
      const s = v === undefined || v === null ? '' : String(v);
      return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const rows = events.map((e) => [
      new Date(e.t).toISOString(), e.type, e.acct, e.nb, e.res, e.got, e.wanted,
      e.type === 'attempt' ? e.attempt : '', e.type === 'attempt' ? (e.retry ? 1 : 0) : '',
      e.type === 'hunt' ? e.attempts : '', e.type === 'hunt' ? Math.round((e.ms || 0) / 6000) / 10 : '',
      e.reason,
    ].map(esc).join(','));
    return [cols.join(','), ...rows].join('\n');
  }

  function sendStatsToDiscord(rangeKey = '7d') {
    if (!GM_getValue('webhook', '')) {
      alert('Set a Discord webhook in the Tampermonkey menu first.');
      return;
    }
    const s = computeStats(loadStats(), statsSince(rangeKey));
    const t = s.total;
    const acctLines = Object.entries(s.byAcct)
      .sort((a, b) => b[1].n - a[1].n)
      .map(([acct, b]) => `${acct}: ${b.ok}/${b.ok + b.wrong + b.nobackend} (${fmtPct(statsRate(b))})`);
    notify(`📊 GPU stats (${rangeKey}): ${fmtPct(statsRate(t))} success — ${t.ok}/${t.ok + t.wrong + t.nobackend} attempts`, {
      ping: false,
      discordOnly: true,
      color: NOTIFY_COLORS.blue,
      notebook: false,
      account: false,
      details: acctLines.join('\n'),
      fields: [
        { name: 'OK', value: String(t.ok), inline: true },
        { name: 'Wrong GPU', value: String(t.wrong), inline: true },
        { name: 'No backend', value: String(t.nobackend), inline: true },
        { name: 'Hunts', value: `${s.hunts.ok}/${s.hunts.ok + s.hunts.fail} (${fmtPct(s.hunts.rate)})`, inline: true },
        { name: 'Avg to success', value: s.hunts.ok ? `${s.hunts.avgAttemptsToOk.toFixed(1)} tries, ${fmtDuration(s.hunts.avgMsToOk)}` : '—', inline: true },
      ],
    });
  }

  function h(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (k === 'style') n.style.cssText = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v);
    }
    for (const kid of kids.flat()) {
      if (kid === null || kid === undefined || kid === false) continue;
      n.append(typeof kid === 'object' ? kid : document.createTextNode(String(kid)));
    }
    return n;
  }

  function downloadText(text, filename, type) {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const a = h('a', { href: url, download: filename });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  function showStatsPanel(rangeKey = '7d') {
    const old = document.getElementById(STATS_PANEL_ID);
    if (old) old.remove();

    const events = loadStats();
    const s = computeStats(events, statsSince(rangeKey));
    const t = s.total;
    const C = {
      bg: '#1f2329', card: '#2a2f37', line: '#3a404a', text: '#e6e8eb', dim: '#9aa3ad',
      ok: '#4ade80', warn: '#fb923c', bad: '#f87171',
    };
    const rateColor = (r) => (r === null ? C.dim : r >= 0.5 ? C.ok : r >= 0.2 ? C.warn : C.bad);
    const btn = (label, onclick, active = false) => h('button', {
      style: `background:${active ? C.text : C.card};color:${active ? C.bg : C.text};border:1px solid ${C.line};`
        + 'border-radius:6px;padding:3px 9px;font:inherit;cursor:pointer;',
      onclick,
    }, label);
    const tile = (label, value, sub, color = C.text) => h('div', {
      style: `flex:1;min-width:110px;background:${C.card};border-radius:8px;padding:9px 11px;`,
    },
    h('div', { style: `color:${C.dim};font-size:11px;` }, label),
    h('div', { style: `font-size:22px;font-weight:600;color:${color};font-variant-numeric:tabular-nums;` }, value),
    h('div', { style: `color:${C.dim};font-size:11px;` }, sub));
    const th = (x, right) => h('th', { style: `text-align:${right ? 'right' : 'left'};color:${C.dim};font-weight:500;padding:4px 6px;border-bottom:1px solid ${C.line};` }, x);
    const td = (x, right, color) => h('td', { style: `text-align:${right ? 'right' : 'left'};padding:4px 6px;border-bottom:1px solid ${C.line};font-variant-numeric:tabular-nums;${color ? `color:${color};` : ''}` }, x);
    const section = (title, body) => h('div', { style: 'margin-top:14px;' },
      h('div', { style: 'font-weight:600;margin-bottom:4px;' }, title), body);
    const bucketTable = (firstCol, entries) => (entries.length
      ? h('table', { style: 'width:100%;border-collapse:collapse;' },
        h('tr', {}, th(firstCol), th('Tries', 1), th('OK', 1), th('Wrong', 1), th('No backend', 1), th('Rate', 1)),
        entries.map(([k, b]) => h('tr', {},
          td(k), td(b.n, 1), td(b.ok, 1), td(b.wrong, 1), td(b.nobackend, 1),
          td(fmtPct(statsRate(b)), 1, rateColor(statsRate(b))))))
      : h('div', { style: `color:${C.dim};` }, 'No data yet.'));
    const byN = (obj) => Object.entries(obj).sort((a, b) => b[1].n - a[1].n);
    const hours = s.byHour.map((b, i) => [`${String(i).padStart(2, '0')}:00`, b]).filter(([, b]) => b.n > 0);
    const resLabel = (e) => (e.type === 'hunt'
      ? `hunt ${e.res}${e.res === 'ok' ? '' : ` — ${e.reason || ''}`} (${e.attempts}/${e.max})`
      : e.res === 'nobackend' ? 'no backend' : `${e.res}: got ${e.got || '?'}${e.wanted ? `, wanted ${e.wanted}` : ''}`);
    const resColor = (e) => ((e.res === 'ok') ? C.ok : (e.res === 'manual' || e.res === 'unverified') ? C.dim : e.res === 'wrong' ? C.warn : C.bad);

    const panel = h('div', {
      id: STATS_PANEL_ID,
      style: `position:fixed;top:56px;right:16px;z-index:2147483647;width:600px;max-width:calc(100vw - 32px);`
        + `max-height:calc(100vh - 80px);overflow:auto;background:${C.bg};color:${C.text};border:1px solid ${C.line};`
        + 'border-radius:12px;box-shadow:0 12px 40px rgba(0,0,0,.45);padding:14px 16px;'
        + 'font:13px/1.4 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;',
    },
    h('div', { style: 'display:flex;align-items:center;gap:6px;margin-bottom:12px;' },
      h('div', { style: 'font-weight:700;font-size:15px;flex:1;' }, 'GPU request stats'),
      STATS_RANGES.map(([k]) => btn(k, () => showStatsPanel(k), k === rangeKey)),
      btn('✕', () => panel.remove())),
    h('div', { style: 'display:flex;gap:8px;flex-wrap:wrap;' },
      tile('Attempt success', fmtPct(statsRate(t)), `${t.ok} OK / ${t.ok + t.wrong + t.nobackend} tries`, rateColor(statsRate(t))),
      tile('Wrong GPU', String(t.wrong), `no backend: ${t.nobackend}`, t.wrong ? C.warn : C.text),
      tile('Hunt success', fmtPct(s.hunts.rate), `${s.hunts.ok} OK / ${s.hunts.fail} failed · ${s.hunts.manual} stopped`, rateColor(s.hunts.rate)),
      tile('Avg to success', s.hunts.ok ? `${s.hunts.avgAttemptsToOk.toFixed(1)}` : '—',
        s.hunts.ok ? `tries · ${fmtDuration(s.hunts.avgMsToOk)}` : 'no successful hunt yet')),
    section('By account', bucketTable('Account', byN(s.byAcct))),
    section('By wanted GPU', bucketTable('Wanted', byN(s.byWanted))),
    section('Got', h('div', { style: `color:${C.dim};` },
      Object.entries(s.got).sort((a, b) => b[1] - a[1]).map(([g, n]) => `${g} ×${n}`).join('  ·  ') || 'No data yet.')),
    section('By hour of day (local)', bucketTable('Hour', hours)),
    s.hunts.fail ? section('Why hunts failed', h('div', { style: `color:${C.dim};` },
      Object.entries(s.hunts.failReasons).sort((a, b) => b[1] - a[1]).map(([r, n]) => h('div', {}, `${n}× ${r}`)))) : null,
    section('Recent', s.recent.length
      ? h('table', { style: 'width:100%;border-collapse:collapse;' },
        s.recent.map((e) => h('tr', {},
          td(new Date(e.t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })),
          td(e.acct), td(resLabel(e), 0, resColor(e)))))
      : h('div', { style: `color:${C.dim};` }, 'No data yet.')),
    h('div', { style: `display:flex;gap:6px;margin-top:14px;align-items:center;color:${C.dim};font-size:11px;` },
      h('div', { style: 'flex:1;' }, `${events.length} events stored (max ${STATS_MAX_EVENTS}) · this browser profile only`),
      btn('Export CSV', () => {
        downloadText(statsToCsv(events), `yotsubagpu-stats-${new Date().toISOString().slice(0, 10)}.csv`, 'text/csv');
      }),
      btn('Send to Discord', () => sendStatsToDiscord(rangeKey)),
      btn('Clear', () => {
        if (!confirm(`Delete all ${events.length} stored GPU stats events?`)) return;
        GM_setValue(STATS_KEY, []);
        showStatsPanel(rangeKey);
      })));
    document.body.append(panel);
  }

  // ---------------------------------------------------------------------------
  // Replace or append cells from a local .ipynb while the runtime stays connected.
  // Replace flow: Edit > Select all -> scripted copy (backup) -> Edit > Delete -> scripted paste.
  // Append flow:  (expand sections if needed) -> Edit > Select all -> scripted copy (backup)
  //               -> focus last cell -> scripted paste (verified at end).
  // If a paste does not land cleanly, Edit > Undo brings the old cells back.
  // ---------------------------------------------------------------------------
  let replaceBusy = false;

  function getCells() {
    return Array.from(document.querySelectorAll(CELL_SELECTOR) || []);
  }

  function countCells() {
    return getCells().length;
  }

  function hasCollapsedSections() {
    return Array.from(document.querySelectorAll(`${CELL_SELECTOR} .section-header`) || []).some((el) => visible(el));
  }

  function exitActiveEditor() {
    const a = document.activeElement;
    if (!a || (a.tagName !== 'INPUT' && a.tagName !== 'TEXTAREA' && !a.isContentEditable)) return;
    if (typeof a.dispatchEvent === 'function' && typeof KeyboardEvent === 'function') {
      try {
        a.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true, cancelable: true }));
      } catch {}
    }
    if (typeof a.blur === 'function') a.blur();
  }

  function focusNotebookCell(cell) {
    if (!cell) return;
    exitActiveEditor();
    if (typeof cell.scrollIntoView === 'function') {
      try { cell.scrollIntoView({ block: 'nearest' }); } catch {}
    }
    const target = (typeof cell.querySelector === 'function'
      && (cell.querySelector('.cell-contents') || cell.querySelector('.main-content'))) || cell;
    if (typeof target.dispatchEvent === 'function' && typeof MouseEvent === 'function') {
      const fire = centerEventFirer(target);
      fire('pointerdown', 1);
      fire('mousedown', 1);
      fire('pointerup', 0);
      fire('mouseup', 0);
      fire('click', 0);
    } else if (typeof target.click === 'function') {
      target.click();
    }
    exitActiveEditor();
    if (typeof cell.focus === 'function') {
      try { cell.focus(); } catch {}
    }
  }

  function isLastCellFocused(cell) {
    if (!cell) return false;
    if (cell.classList && typeof cell.classList.contains === 'function') {
      if (!cell.classList.contains('focused')) return false;
      const all = getCells();
      if (all.some((c) => c !== cell && c.classList && c.classList.contains('selected'))) return false;
    }
    return true;
  }

  function cellSourceText(cell) {
    const src = cell && cell.source;
    return Array.isArray(src) ? src.join('') : String(src || '');
  }

  function normalizeIpynbCells(nb, dropOutputs = false) {
    const cells = Array.isArray(nb) ? nb : (nb && Array.isArray(nb.cells) ? nb.cells : null);
    if (!cells) {
      throw new Error(nb && nb.worksheets ? 'old nbformat 3 notebook: re-save it with Jupyter first' : 'not a notebook (no "cells" array)');
    }
    return cells
      .filter((c) => c && (c.cell_type === 'code' || c.cell_type === 'markdown' || c.cell_type === 'raw'))
      .map((c) => {
        const out = {
          cell_type: c.cell_type,
          metadata: (c.metadata && typeof c.metadata === 'object') ? c.metadata : {},
          source: c.source === undefined || c.source === null ? '' : c.source,
        };
        if (c.cell_type === 'code') {
          out.execution_count = dropOutputs ? null : (c.execution_count === undefined ? null : c.execution_count);
          out.outputs = dropOutputs || !Array.isArray(c.outputs) ? [] : c.outputs;
        } else if (c.attachments) {
          out.attachments = c.attachments;
        }
        return out;
      });
  }

  function cellsToNotebook(cells) {
    return {
      nbformat: 4,
      nbformat_minor: 0,
      metadata: { colab: { provenance: [] }, kernelspec: { name: 'python3', display_name: 'Python 3' } },
      cells,
    };
  }

  function clipboardEventTarget() {
    const a = document.activeElement;
    const panel = typeof document.getElementById === 'function' ? document.getElementById(REPLACE_PANEL_ID) : null;
    if (a && a !== document.body && a.tagName !== 'INPUT' && a.tagName !== 'TEXTAREA' && !a.isContentEditable
        && !(toolbarUi && a === toolbarUi.host)
        && !(panel && typeof panel.contains === 'function' && panel.contains(a))) {
      return a;
    }
    return document.body;
  }

  function scriptedCopyCells() {
    const dt = new DataTransfer();
    const ev = new ClipboardEvent('copy', { clipboardData: dt, bubbles: true, cancelable: true });
    clipboardEventTarget().dispatchEvent(ev);
    const raw = (ev.clipboardData || dt).getData(IPYNB_MIME);
    if (!raw) return null;
    try {
      const cells = JSON.parse(raw);
      return Array.isArray(cells) ? cells : null;
    } catch {
      return null;
    }
  }

  function scriptedPasteCells(cells) {
    const dt = new DataTransfer();
    dt.setData(IPYNB_MIME, JSON.stringify(cells));
    dt.setData('text/plain', cells.map(cellSourceText).join('\n\n'));
    clipboardEventTarget().dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }

  async function runTopMenuCommand(menuBtnId, cmd, labelRe) {
    const cmdRe = new RegExp(`^${cmd}$`);
    let item = findVisibleByText(MENU_TAGS, labelRe, cmdRe);
    if (!item) {
      const btn = document.getElementById(menuBtnId);
      if (!btn) return false;
      clickMenuItem(btn);
      item = await waitFor(() => findVisibleByText(MENU_TAGS, labelRe, cmdRe), 2500, 100);
    }
    if (!item) return false;
    clickMenuItem(item);
    await sleep(300);
    return true;
  }

  function runEditMenuCommand(cmd, labelRe) {
    return runTopMenuCommand('edit-menu-button', cmd, labelRe);
  }

  function loadReplaceBackup() {
    const b = GM_getValue(REPLACE_BACKUP_KEY, null);
    return b && b.nbKey === notebookKey() && Array.isArray(b.cells) ? b : null;
  }

  async function backupAllCells(before, setStatus = () => {}) {
    setStatus('Selecting all cells…');
    if (!await runEditMenuCommand('select-all', /^select all cells$|chọn tất cả/i)) {
      throw new Error('could not open Edit > Select all cells. Nothing was changed.');
    }
    const backup = scriptedCopyCells();
    if (!backup || backup.length !== before) {
      throw new Error(`Colab did not answer the scripted copy (${backup ? backup.length : 0}/${before} cells). Nothing was changed.`);
    }
    GM_setValue(REPLACE_BACKUP_KEY, { nbKey: notebookKey(), nbName: notebookName(), t: Date.now(), cells: backup });
    return backup;
  }

  function checkNotebookMutateGuards(newCells) {
    if (replaceBusy) throw new Error('a replace/append is already running');
    if (!newCells.length) throw new Error('the file has no cells');
    if (isAnyCellRunning()) throw new Error('a cell is running: stop it first');
    if (retryState.busy || idleBusy) throw new Error('a GPU retry / idle action is in progress: try again in a few seconds');
  }

  async function replaceNotebookCells(newCells, setStatus = () => {}) {
    checkNotebookMutateGuards(newCells);
    replaceBusy = true;
    try {
      const before = countCells();
      if (before > 0) {
        await backupAllCells(before, setStatus);

        setStatus(`Deleting ${before} cells…`);
        if (!await runEditMenuCommand('delete-cell-or-selection', /^delete selected cells$|xóa (?:các )?ô/i)) {
          throw new Error('could not open Edit > Delete selected cells. Nothing was changed.');
        }
        if (!await waitFor(() => countCells() === 0, 4000, 100)) {
          throw new Error(`cells were not deleted (${countCells()} left). Check the notebook; the backup is saved.`);
        }
      }

      setStatus(`Inserting ${newCells.length} cells…`);
      scriptedPasteCells(newCells);
      if (await waitFor(() => countCells() === newCells.length, 6000, 150)) return { before, after: newCells.length };

      const landed = countCells();
      if (before > 0) {
        setStatus('Paste did not land, undoing…');
        await runEditMenuCommand('undo', /^undo/i);
        const restored = await waitFor(() => countCells() === before, 3000, 150);
        throw new Error(restored
          ? `Colab ignored the scripted paste (${landed}/${newCells.length} cells). Old cells restored with Undo.`
          : `Colab ignored the scripted paste (${landed}/${newCells.length} cells) and Undo did not restore. Use "Restore backup" or Edit > Undo.`);
      }
      throw new Error(`Colab ignored the scripted paste (${landed}/${newCells.length} cells).`);
    } finally {
      replaceBusy = false;
    }
  }

  async function appendNotebookCells(newCells, setStatus = () => {}) {
    checkNotebookMutateGuards(newCells);
    replaceBusy = true;
    try {
      if (hasCollapsedSections()) {
        setStatus('Expanding collapsed sections…');
        await runTopMenuCommand('view-menu-button', 'expand-sections', /^expand sections$|mở rộng/i);
        await waitFor(() => !hasCollapsedSections(), 2500, 100);
      }

      const cellsBefore = getCells();
      const before = cellsBefore.length;
      const prevIds = cellsBefore.map((c) => c && c.id).filter(Boolean);

      if (before > 0) {
        await backupAllCells(before, setStatus);

        setStatus('Selecting last cell…');
        const liveCells = getCells();
        const lastCell = liveCells[liveCells.length - 1];
        focusNotebookCell(lastCell);
        if (!await waitFor(() => isLastCellFocused(lastCell), 2000, 50)) {
          throw new Error('could not focus the last cell. Nothing was changed.');
        }
        await sleep(100);
        exitActiveEditor();
        if (typeof lastCell.focus === 'function') {
          try { lastCell.focus(); } catch {}
        }
      }

      setStatus(`Appending ${newCells.length} cells…`);
      scriptedPasteCells(newCells);
      const expected = before + newCells.length;
      if (await waitFor(() => countCells() === expected, 6000, 150)) {
        const afterCells = getCells();
        const appendedAtEnd = prevIds.length !== before
          || prevIds.every((id, i) => afterCells[i] && afterCells[i].id === id);
        if (appendedAtEnd) return { before, added: newCells.length, after: expected };

        setStatus('Cells did not land at the end, undoing…');
        await runEditMenuCommand('undo', /^undo/i);
        const restored = await waitFor(() => countCells() === before, 3000, 150);
        throw new Error(restored
          ? 'Colab pasted the cells in the wrong position instead of the end. Reverted with Undo.'
          : 'Colab pasted the cells in the wrong position and Undo did not revert. Use "Restore" or Edit > Undo.');
      }

      const landed = countCells();
      if (landed === before) {
        throw new Error(`Colab ignored the scripted paste (0/${newCells.length} cells added). Nothing was changed.`);
      }
      setStatus('Paste did not land cleanly, undoing…');
      await runEditMenuCommand('undo', /^undo/i);
      const restored = await waitFor(() => countCells() === before, 3000, 150);
      throw new Error(restored
        ? `Colab pasted ${landed - before}/${newCells.length} cells instead of ${newCells.length}. Reverted with Undo.`
        : `Colab pasted ${landed - before}/${newCells.length} cells and Undo did not revert. Use "Restore" or Edit > Undo.`);
    } finally {
      replaceBusy = false;
    }
  }

  const PANEL_CSS = `
    :host {
      --text: var(--md-sys-color-on-surface, #e3e3e3); --dim: var(--md-sys-color-on-surface-variant, #c4c7c5);
      --line: var(--md-sys-color-outline-variant, #444746); --accent: var(--md-sys-color-primary, #a8c7fa);
      --hover: var(--colab-highlighted-surface-color, rgba(128, 128, 128, .16));
      position: fixed; right: 16px; z-index: 2147483647; box-sizing: border-box;
      width: 380px; max-width: calc(100vw - 32px); padding: 16px; border-radius: 16px;
      background: var(--md-sys-color-surface, #282a2c); color: var(--text);
      box-shadow: 0 0 0 1px var(--line), 0 8px 28px rgba(0, 0, 0, .35);
      font: 14px/20px "Google Sans Text", "Google Sans", Roboto, sans-serif;
    }
    [hidden] { display: none !important; }
    svg { width: 20px; height: 20px; fill: currentColor; flex: none; }
    button { font: inherit; color: inherit; background: transparent; border: 0; cursor: pointer; }
    button:focus-visible, input:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    header { display: flex; align-items: center; justify-content: space-between; }
    .title { font-size: 16px; line-height: 24px; font-weight: 500; }
    .close { display: inline-flex; padding: 6px; margin: -6px; border-radius: 50%; color: var(--dim); }
    .close:hover, .link:hover { background: var(--hover); }
    .desc { margin: 4px 0 16px; color: var(--dim); font-size: 13px; line-height: 18px; overflow-wrap: anywhere; }
    .file {
      display: flex; align-items: center; gap: 12px; box-sizing: border-box; width: 100%; padding: 16px;
      border: 1px dashed var(--md-sys-color-outline, #8e918f); border-radius: 12px; text-align: left;
    }
    .file:hover, .file[data-over] { border-color: var(--accent); background: var(--hover); }
    .file[data-picked] { border-style: solid; border-color: var(--line); padding: 12px 16px; }
    .file svg { width: 24px; height: 24px; color: var(--accent); }
    .file-text { min-width: 0; }
    .file-name { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .file-info { color: var(--dim); font-size: 12px; line-height: 16px; }
    .option { display: flex; align-items: center; gap: 8px; margin-top: 12px; font-size: 13px; cursor: pointer; }
    .option input {
      appearance: none; width: 18px; height: 18px; margin: 0; flex: none; cursor: pointer;
      border: 2px solid var(--dim); border-radius: 3px;
    }
    .option input:checked { border-color: var(--accent); background: var(--accent); }
    .option input:checked::after {
      content: ""; display: block; width: 4px; height: 8px; margin: 0 auto; transform: rotate(45deg);
      border: solid var(--md-sys-color-on-primary, #062e6f); border-width: 0 2px 2px 0;
    }
    .actions { display: flex; gap: 8px; margin-top: 16px; }
    .actions button { flex: 1; height: 36px; border-radius: 18px; font-weight: 500; }
    .primary { background: var(--accent); color: var(--md-sys-color-on-primary, #062e6f); }
    .primary:hover { filter: brightness(1.08); }
    .outlined { box-shadow: inset 0 0 0 1px var(--md-sys-color-outline, #8e918f); color: var(--accent); }
    .outlined:hover { background: var(--hover); }
    .actions button[disabled] { opacity: .4; pointer-events: none; }
    .status { margin-top: 12px; font-size: 13px; line-height: 18px; color: var(--dim); white-space: pre-wrap; overflow-wrap: anywhere; }
    .status:empty, .backup:empty { display: none; }
    .status[data-kind="ok"] { color: color-mix(in srgb, #34a853 65%, var(--text)); }
    .status[data-kind="bad"] { color: var(--md-sys-color-error, #f2b8b5); }
    .backup {
      display: flex; align-items: center; gap: 4px; margin-top: 16px; padding-top: 12px;
      border-top: 1px solid var(--line); color: var(--dim); font-size: 12px; line-height: 16px;
    }
    .backup div { flex: 1; }
    .link { padding: 6px 10px; border-radius: 14px; color: var(--accent); font-weight: 500; }
  `;

  function showReplacePanel() {
    closeReplacePanel();

    let picked = null; // { name, nb }
    const status = h('div', { class: 'status', role: 'status' });
    const setStatus = (msg, kind = '') => {
      status.textContent = msg;
      status.setAttribute('data-kind', kind);
    };
    const desc = h('div', { class: 'desc' });
    const renderDesc = () => {
      desc.textContent = `Into ${notebookName()} (${countCells()} cells). Runtime, GPU and variables are kept.`;
    };
    renderDesc();
    const fileName = h('div', { class: 'file-name' });
    const fileInfo = h('div', { class: 'file-info' });
    const fileInput = h('input', { type: 'file', accept: '.ipynb,application/json', hidden: '' });
    const fileBtn = h('button', { type: 'button', class: 'file', onclick: () => fileInput.click() },
      toolbarIcon('notebook'), h('div', { class: 'file-text' }, fileName, fileInfo));
    const dropOutputs = h('input', { type: 'checkbox' });
    const appendBtn = h('button', { type: 'button', class: 'primary', disabled: '' }, 'Append cells');
    const replaceBtn = h('button', { type: 'button', class: 'outlined', disabled: '' }, 'Replace all cells');
    const option = h('label', { class: 'option' }, dropOutputs, 'Leave out saved outputs');
    const actions = h('div', { class: 'actions' }, replaceBtn, appendBtn);
    const setActionsDisabled = (disabled) => {
      for (const b of [appendBtn, replaceBtn]) {
        if (disabled) b.setAttribute('disabled', '');
        else b.removeAttribute('disabled');
      }
    };
    // Only offer the actions once there is a file to act on.
    const renderFile = (name = '', detail = '') => {
      fileName.textContent = name || 'Choose a .ipynb file';
      fileInfo.textContent = detail || 'or drop it here';
      if (name) fileBtn.setAttribute('data-picked', '');
      else fileBtn.removeAttribute('data-picked');
      option.hidden = !name;
      actions.hidden = !name;
      setActionsDisabled(!name);
    };
    renderFile();

    const loadFile = async (file) => {
      if (!file) return;
      try {
        const nb = JSON.parse(await file.text());
        const cells = normalizeIpynbCells(nb);
        const code = cells.filter((c) => c.cell_type === 'code').length;
        picked = { name: file.name, nb };
        renderFile(file.name, `${cells.length} cells: ${code} code, ${cells.length - code} text. Click to change.`);
        setStatus('');
      } catch (err) {
        picked = null;
        renderFile();
        setStatus(`Cannot read ${file.name}: ${err.message || err}`, 'bad');
      }
    };
    fileInput.addEventListener('change', () => loadFile(fileInput.files && fileInput.files[0]));

    const runImport = async (question, action, describe) => {
      if (!confirm(question)) return;
      setActionsDisabled(true);
      try {
        const res = await action((m) => setStatus(m));
        setStatus(describe(res), 'ok');
        renderDesc();
      } catch (err) {
        setStatus(`Failed: ${err.message || err}`, 'bad');
      } finally {
        renderBackupRow();
        if (picked) setActionsDisabled(false);
      }
    };

    const runReplace = (cells, label) => runImport(
      `Replace all ${countCells()} cells of "${notebookName()}" with ${cells.length} cells from ${label}?\n\nThe runtime stays connected. Current cells are backed up first.`,
      (onStatus) => replaceNotebookCells(cells, onStatus),
      (res) => `Done: ${res.before} → ${res.after} cells. Runtime untouched. Backup of the old cells kept below.`,
    );

    const runAppend = (cells, label) => runImport(
      `Append ${cells.length} cells from ${label} to the end of "${notebookName()}" (currently ${countCells()} cells)?\n\nExisting cells and the runtime stay untouched. Current cells are backed up first.`,
      (onStatus) => appendNotebookCells(cells, onStatus),
      (res) => `Done: ${res.before} → ${res.after} cells (+${res.added} appended). Runtime untouched.${res.before > 0 ? ' Backup of the old cells kept below.' : ''}`,
    );

    appendBtn.addEventListener('click', () => {
      if (!picked) return;
      runAppend(normalizeIpynbCells(picked.nb, dropOutputs.checked), picked.name);
    });
    replaceBtn.addEventListener('click', () => {
      if (!picked) return;
      runReplace(normalizeIpynbCells(picked.nb, dropOutputs.checked), picked.name);
    });

    const backupRow = h('div', { class: 'backup' });
    function renderBackupRow() {
      backupRow.replaceChildren();
      const b = loadReplaceBackup();
      if (!b) return;
      const when = new Date(b.t).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
      backupRow.append(
        h('div', {}, `Backup: ${b.cells.length} cells from ${when}`),
        h('button', {
          type: 'button',
          class: 'link',
          onclick: () => downloadText(JSON.stringify(cellsToNotebook(b.cells), null, 1), `${b.nbName || 'notebook'}-backup.ipynb`, 'application/json'),
        }, 'Download'),
        h('button', { type: 'button', class: 'link', onclick: () => runReplace(b.cells, 'the backup') }, 'Restore'));
    }

    const setOver = (over) => (over ? fileBtn.setAttribute('data-over', '') : fileBtn.removeAttribute('data-over'));
    const panel = h('div', {
      id: REPLACE_PANEL_ID,
      // Keys typed here must not reach Colab's notebook shortcuts.
      onkeydown: (e) => {
        e.stopPropagation();
        if (e.key === 'Escape') closeReplacePanel();
      },
      ondragover: (e) => {
        e.preventDefault();
        e.stopPropagation();
        setOver(true);
      },
      ondragleave: () => setOver(false),
      ondrop: (e) => {
        e.preventDefault();
        e.stopPropagation();
        setOver(false);
        loadFile(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]);
      },
    });
    const top = toolbarUi ? Math.round(toolbarUi.host.getBoundingClientRect().bottom) + 12 : 56;
    panel.style.top = `${top}px`;
    panel.attachShadow({ mode: 'closed' }).append(
      h('style', {}, PANEL_CSS),
      h('header', {},
        h('div', { class: 'title' }, 'Import notebook'),
        h('button', { type: 'button', class: 'close', 'aria-label': 'Close', onclick: closeReplacePanel }, toolbarIcon('close'))),
      desc, fileBtn, fileInput, option, actions, status, backupRow);
    renderBackupRow();
    document.body.append(panel);
  }

  function closeReplacePanel() {
    const open = document.getElementById(REPLACE_PANEL_ID);
    if (open) open.remove();
    syncToolbarUi();
  }

  // ---------------------------------------------------------------------------
  // Buttons inside Colab's own toolbar, just left of the Connect / RAM-Disk area
  // ---------------------------------------------------------------------------
  const RETRY_GPUS = ['T4', 'L4', 'G4', 'A100', 'H100'];
  const TOOLBAR_ICONS = {
    chip: 'M15 9H9v6h6V9zm-2 4h-2v-2h2v2zm8-2V9h-2V7c0-1.1-.9-2-2-2h-2V3h-2v2h-2V3H9v2H7c-1.1 0-2 .9-2 2v2H3v2h2v2H3v2h2v2c0 1.1.9 2 2 2h2v2h2v-2h2v2h2v-2h2c1.1 0 2-.9 2-2v-2h2v-2h-2v-2h2zm-4 6H7V7h10v10z',
    power: 'M13 3h-2v10h2V3zm4.83 2.17-1.42 1.42A6.92 6.92 0 0 1 19 12c0 3.87-3.13 7-7 7A6.995 6.995 0 0 1 7.58 6.58L6.17 5.17A8.932 8.932 0 0 0 3 12a9 9 0 0 0 18 0c0-2.74-1.23-5.18-3.17-6.83z',
    arrow: 'M7 10l5 5 5-5z',
    close: 'M19 6.41 17.59 5 12 10.59 6.41 5 5 6.41 10.59 12 5 17.59 6.41 19 12 13.41 17.59 19 19 17.59 13.41 12z',
    notebook: 'M14 2H6c-1.1 0-1.99.9-1.99 2L4 20c0 1.1.89 2 1.99 2H18c1.1 0 2-.9 2-2V8l-6-6zm4 18H6V4h7v5h5v11zM8 15.01l1.41 1.41L11 14.84V19h2v-4.16l1.59 1.59L16 15.01 12.01 11 8 15.01z',
  };
  const TOOLBAR_CSS = `
    :host { display: inline-flex; align-items: center; gap: 4px; margin-right: 4px; flex: none; }
    button {
      display: inline-flex; align-items: center; justify-content: center; gap: 4px;
      box-sizing: border-box; height: 32px; min-width: 32px; padding: 0 8px 0 4px; border: 0; border-radius: 16px;
      background: transparent; color: var(--colab-primary-text-color, currentColor);
      font: 500 14px/20px "Google Sans Text", "Google Sans", Roboto, sans-serif;
      font-variant-numeric: tabular-nums; white-space: nowrap; cursor: pointer;
    }
    button:hover, button[aria-expanded="true"] { background: var(--colab-highlighted-surface-color, rgba(128, 128, 128, .16)); }
    button:focus-visible { outline: 2px solid var(--md-sys-color-primary, #0b57d0); outline-offset: -2px; }
    .split { display: inline-flex; border-radius: 16px; }
    .split .main { border-radius: 16px 4px 4px 16px; padding-right: 4px; }
    .split .more { border-radius: 4px 16px 16px 4px; min-width: 24px; padding: 0 2px; }
    .split[data-state="on"] { background: var(--md-sys-color-secondary-container, #c2e7ff); }
    .split[data-state="on"] button { color: var(--md-sys-color-on-secondary-container, #004a77); }
    .split[data-state="busy"] { background: var(--md-sys-color-primary, #0b57d0); }
    .split[data-state="busy"] button { color: var(--md-sys-color-on-primary, #fff); }
    .split[data-state="warn"] { background: var(--md-sys-color-error, #b3261e); }
    .split[data-state="warn"] button { color: var(--md-sys-color-surface, #fff); }
    .menu {
      position: fixed; z-index: 2147483647; box-sizing: border-box; width: 324px; padding: 16px; border-radius: 16px;
      background: var(--md-sys-color-surface, #282a2c); color: var(--colab-primary-text-color, #e3e3e3);
      box-shadow: 0 0 0 1px var(--md-sys-color-outline-variant, #444746), 0 8px 28px rgba(0, 0, 0, .35);
      font: 14px/20px "Google Sans Text", "Google Sans", Roboto, sans-serif; white-space: normal;
    }
    .menu h3 { margin: 16px 0 8px; font: inherit; font-size: 12px; line-height: 16px; font-weight: 500; color: var(--md-sys-color-on-surface-variant, #c4c7c5); }
    .menu h3:first-child { margin-top: 0; }
    .menu p { margin: 8px 0 0; font-size: 12px; line-height: 16px; color: var(--md-sys-color-on-surface-variant, #c4c7c5); }
    .chips { display: flex; flex-wrap: wrap; gap: 8px; }
    .chips button { padding: 0 10px; border-radius: 8px; box-shadow: inset 0 0 0 1px var(--md-sys-color-outline, #8e918f); }
    .chips button[aria-pressed="true"] {
      box-shadow: none; background: var(--md-sys-color-secondary-container, #c2e7ff);
      color: var(--md-sys-color-on-secondary-container, #004a77);
    }
    .menu .go { width: 100%; height: 36px; margin-top: 16px; border-radius: 18px; background: var(--md-sys-color-primary, #0b57d0); color: var(--md-sys-color-on-primary, #fff); }
    .menu .go:hover { background: var(--md-sys-color-primary, #0b57d0); filter: brightness(1.08); }
    svg { width: 20px; height: 20px; fill: currentColor; flex: none; }
    @media (max-width: 1100px) { .split[data-state=""] .main span, .import span { display: none; } .import { padding: 0 6px; } }
    .toast {
      position: fixed; z-index: 2147483647; max-width: 360px; padding: 8px 12px; border-radius: 8px;
      background: var(--md-sys-color-inverse-surface, #303030); color: var(--md-sys-color-inverse-on-surface, #f2f2f2);
      font: 13px/1.4 "Google Sans Text", "Google Sans", Roboto, sans-serif;
      box-shadow: 0 4px 16px rgba(0, 0, 0, .3); pointer-events: none;
    }
    .toast:empty { display: none; }
  `;

  function toolbarIcon(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('aria-hidden', 'true');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', TOOLBAR_ICONS[name]);
    svg.append(path);
    return svg;
  }

  function toggleReplacePanel() {
    closeMenu();
    if (document.getElementById(REPLACE_PANEL_ID)) closeReplacePanel();
    else showReplacePanel();
    syncToolbarUi();
  }

  // Split button like Colab's own "Run all": the main part toggles, the arrow opens its settings.
  function buildSplitButton(icon, name, menuName, onclick) {
    const label = h('span', {});
    const main = h('button', { type: 'button', class: 'main', onclick }, toolbarIcon(icon), label);
    const more = h('button', {
      type: 'button',
      class: 'more',
      title: `${name} settings`,
      'aria-label': `${name} settings`,
      'aria-haspopup': 'dialog',
      onclick: () => toggleMenu(menuName),
    }, toolbarIcon('arrow'));
    return { root: h('div', { class: 'split' }, main, more), main, more, label };
  }

  function buildToolbarUi() {
    const retry = buildSplitButton('chip', 'GPU retry', 'retry', togglePoliteRetry);
    const off = buildSplitButton('power', 'Auto-off', 'off', toggleAutoOff);
    const nbBtn = h('button', {
      type: 'button',
      class: 'import',
      title: 'Replace / append notebook from .ipynb (keeps the session)',
      'aria-label': 'Replace or append notebook from .ipynb',
      onclick: toggleReplacePanel,
    }, toolbarIcon('notebook'), h('span', {}, 'Import'));
    const menu = h('div', { class: 'menu', role: 'dialog' });
    menu.hidden = true;
    const toast = h('div', { class: 'toast', role: 'status' });
    const host = h('div', {
      id: TOOLBAR_HOST_ID,
      // Keep Enter/Space on our buttons from also triggering Colab's notebook shortcuts.
      onkeydown: (e) => {
        e.stopPropagation();
        if (e.key === 'Escape') closeMenu();
      },
    });
    // Closed root: walk() cannot see inside, so our own labels never feed the page-state detection.
    host.attachShadow({ mode: 'closed' }).append(h('style', {}, TOOLBAR_CSS), retry.root, off.root, nbBtn, menu, toast);
    return { host, retry, off, nbBtn, menu, toast };
  }

  // Row of chips. `isOn(value)` is re-read after every click, so one refresh covers single- and multi-select.
  function chipRow(values, format, isOn, onPick) {
    const chips = values.map((v) => h('button', { type: 'button', onclick: () => { onPick(v); refresh(); } }, format(v)));
    const refresh = () => chips.forEach((c, i) => c.setAttribute('aria-pressed', String(Boolean(isOn(values[i])))));
    refresh();
    return h('div', { class: 'chips' }, chips);
  }

  function withCurrent(presets, current) {
    return presets.includes(current) ? presets : presets.concat(current).sort((a, b) => a - b);
  }

  function buildRetryMenu() {
    const gpus = RETRY_GPUS.concat(getTargetGpus().filter((g) => !RETRY_GPUS.includes(g)));
    const order = h('p', {});
    const renderOrder = () => {
      const t = getTargetGpus();
      order.textContent = t.length > 1 ? `Tries ${t.join(', then ')}.` : t.length ? `Keeps trying until you get ${t[0]}.` : 'Pick at least one, or any GPU will do.';
    };
    renderOrder();
    const toggleGpu = (g) => {
      const cur = getTargetGpus();
      saveRetrySettings({ targetGpus: (cur.includes(g) ? cur.filter((x) => x !== g) : cur.concat(g)).join(', ') });
      renderOrder();
    };
    const cfg = getNotebookConfig();
    return [
      h('h3', {}, 'GPU, in order of preference'),
      chipRow(gpus, (g) => g, (g) => getTargetGpus().includes(g), toggleGpu),
      order,
      h('h3', {}, 'Memory'),
      chipRow(['High-RAM'], (v) => v, () => getNotebookConfig().wantHighRam, () => {
        const on = !getNotebookConfig().wantHighRam;
        saveRetrySettings({ highRamPinned: on, wantHighRam: on });
      }),
      h('h3', {}, 'Try about every'),
      chipRow(withCurrent([30, 60, 120], cfg.intervalSec), (v) => `${v}s`, (v) => getNotebookConfig().intervalSec === v,
        (v) => saveRetrySettings({ intervalSec: v })),
      h('h3', {}, 'Give up after'),
      chipRow(withCurrent([10, 20, 30], cfg.maxAttempts), (v) => `${v} tries`, (v) => getNotebookConfig().maxAttempts === v,
        (v) => saveRetrySettings({ maxAttempts: v })),
      h('button', { type: 'button', class: 'go', onclick: togglePoliteRetryFromMenu }, retryState.active ? 'Stop GPU retry' : 'Start GPU retry'),
    ];
  }

  function togglePoliteRetryFromMenu() {
    togglePoliteRetry();
    closeMenu();
  }

  function buildAutoOffMenu() {
    const cfg = getNotebookConfig();
    return [
      h('h3', {}, 'Disconnect after a run finishes'),
      chipRow([0].concat(withCurrent([2, 5, 10, 15, 30], cfg.autoOffMin)), (v) => (v ? `${v} min` : 'Off'),
        (v) => getNotebookConfig().idleDisconnectMin === v, (v) => setAutoOff(v)),
      h('p', {}, 'You get a notification first. Moving the mouse in this tab restarts the wait.'),
      h('p', {}, `If nothing has run yet, it waits at least ${AUTO_OFF_NO_RUN_MIN} min. Disconnecting deletes files in /content.`),
    ];
  }

  function toggleMenu(name) {
    const reopen = openMenuName !== name;
    closeMenu();
    if (!reopen || !toolbarUi) return;
    closeReplacePanel();
    const { menu, host, retry, off } = toolbarUi;
    const anchor = (name === 'retry' ? retry : off).root.getBoundingClientRect();
    menu.replaceChildren(...(name === 'retry' ? buildRetryMenu() : buildAutoOffMenu()));
    menu.setAttribute('aria-label', name === 'retry' ? 'GPU retry settings' : 'Auto-off settings');
    menu.style.top = `${Math.round(host.getBoundingClientRect().bottom) + 12}px`;
    menu.style.left = `${Math.max(16, Math.min(Math.round(anchor.left), window.innerWidth - 340))}px`;
    menu.hidden = false;
    openMenuName = name;
    toolbarUi.toast.textContent = '';
    syncToolbarUi();
  }

  function closeMenu() {
    if (!openMenuName) return;
    openMenuName = '';
    toolbarUi.menu.hidden = true;
    syncToolbarUi();
  }

  function setIfChanged(el, attr, value) {
    if (el.getAttribute(attr) !== value) el.setAttribute(attr, value);
  }

  function setTextIfChanged(el, text) {
    if (el.textContent !== text) el.textContent = text;
  }

  function syncToolbarUi() {
    try {
      const connect = document.querySelector('colab-connect-button');
      if (!connect || !connect.parentElement) return;
      if (!toolbarUi) toolbarUi = buildToolbarUi();
      const { host, retry, off, nbBtn, toast } = toolbarUi;
      if (host.parentElement !== connect.parentElement) connect.parentElement.insertBefore(host, connect);

      const now = Date.now();
      const on = retryState.active;
      const target = getTargetGpus().join(', ') || 'any GPU';
      setIfChanged(retry.root, 'data-state', on ? 'busy' : '');
      setIfChanged(retry.main, 'aria-pressed', String(on));
      setIfChanged(retry.main, 'aria-label', `GPU retry (${target})`);
      setIfChanged(retry.main, 'title', on ? `Looking for ${target}. Click to stop.` : `Click to keep trying until you get ${target}.`);
      setIfChanged(retry.more, 'aria-expanded', String(openMenuName === 'retry'));
      setTextIfChanged(retry.label, on ? `GPU ${retryState.attempts}/${retryState.maxAttempts} • ${retryPhase(now)}` : 'GPU retry');

      const cfg = getNotebookConfig();
      const armed = cfg.idleDisconnectMin > 0;
      const counting = armed && idleWarned && idleDisconnectAt > 0 && !idleFailedAt;
      const left = Math.max(0, Math.round((idleDisconnectAt - now) / 1000));
      setIfChanged(off.root, 'data-state', counting ? 'warn' : armed ? 'on' : '');
      setIfChanged(off.main, 'aria-pressed', String(armed));
      setIfChanged(off.main, 'aria-label', armed ? `Auto-off (${cfg.idleDisconnectMin} min)` : 'Auto-off');
      setIfChanged(off.main, 'title', armed
        ? `Disconnects ${cfg.idleDisconnectMin} min after a run finishes. Click to turn off.`
        : `Click to disconnect ${cfg.autoOffMin} min after a run finishes.`);
      setIfChanged(off.more, 'aria-expanded', String(openMenuName === 'off'));
      setTextIfChanged(off.label, counting
        ? `Off in ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`
        : armed ? `Auto-off ${cfg.idleDisconnectMin}m` : 'Auto-off');
      setIfChanged(nbBtn, 'aria-expanded', String(Boolean(document.getElementById(REPLACE_PANEL_ID))));
      if (toastUntil && now >= toastUntil) {
        toastUntil = 0;
        setTextIfChanged(toast, '');
      }
    } catch (err) {
      console.warn('[yotsubagpu] toolbar error:', err);
    }
  }

  function showToast(msg) {
    syncToolbarUi();
    if (!toolbarUi || openMenuName) return; // the open menu already shows the new state
    const { host, toast } = toolbarUi;
    const r = host.getBoundingClientRect();
    toast.style.top = `${Math.round(r.bottom) + 8}px`;
    toast.style.right = `${Math.max(16, Math.round(window.innerWidth - r.right))}px`;
    toast.textContent = msg;
    toastUntil = Date.now() + TOAST_MS;
  }

  // ---------------------------------------------------------------------------
  // DOM & async wait helpers (Shadow-DOM aware)
  // ---------------------------------------------------------------------------
  function isNotHidden(el) {
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility !== 'hidden';
  }

  function visible(el) {
    if (!el || el.hidden || el.getAttribute('hidden') !== null) return false;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') return false;
    if (style.display === 'contents') return true;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function shouldSkipSubtree(el) {
    if (SKIP_WALK_TAGS.has(el.tagName)) return true;
    const cls = el.classList;
    if (cls) {
      for (let i = 0; i < SKIP_WALK_CLASSES.length; i += 1) {
        if (cls.contains(SKIP_WALK_CLASSES[i])) return true;
      }
    }
    return false;
  }

  function* walk(root) {
    if (!root) return;
    const start = root === document ? (document.body || document) : root;
    if (start.children) {
      for (const el of start.children) {
        if (shouldSkipSubtree(el)) continue;
        yield el;
        if (el.shadowRoot) yield* walk(el.shadowRoot);
        if (el.children && el.children.length) yield* walk(el);
      }
      return;
    }
    if (!start.querySelectorAll) return;
    for (const el of start.querySelectorAll('*')) {
      if (shouldSkipSubtree(el)) continue;
      yield el;
      if (el.shadowRoot) yield* walk(el.shadowRoot);
    }
  }

  function waitFor(fn, timeoutMs = 4000, intervalMs = 250) {
    return new Promise((resolve) => {
      const deadline = Date.now() + timeoutMs;
      const poll = () => {
        let val = null;
        try { val = fn(); } catch {}
        if (val) { resolve(val); return; }
        if (Date.now() >= deadline) { resolve(null); return; }
        setTimeout(poll, intervalMs);
      };
      poll();
    });
  }

  function isOffline() {
    return typeof navigator !== 'undefined' && navigator.onLine === false;
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function isDialogEl(el) {
    return el.tagName === 'DIALOG'
      || Boolean(el.tagName && el.tagName.endsWith('-DIALOG'))
      || el.getAttribute('role') === 'dialog' || el.getAttribute('role') === 'alertdialog';
  }

  function resolveDialogRoot(el) {
    let cur = el;
    while (cur && typeof cur.getRootNode === 'function') {
      const root = cur.getRootNode();
      const host = root && root.host;
      if (host && isDialogEl(host)) {
        cur = host;
      } else {
        break;
      }
    }
    return cur;
  }

  function isDialogVisible(el) {
    if (!el || el.hidden || el.getAttribute('hidden') !== null) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    if (el.tagName === 'DIALOG' && el.open === false) return false;
    if (visible(el)) return true;
    // Material Web <md-dialog> can report a 0x0 host rect while its top-layer shadow <dialog open> is visible.
    if (el.shadowRoot && isNotHidden(el)) {
      for (const inner of walk(el.shadowRoot)) {
        if (isDialogEl(inner) && inner.getAttribute('aria-hidden') !== 'true'
            && !(inner.tagName === 'DIALOG' && inner.open === false) && visible(inner)) {
          return true;
        }
      }
    }
    return false;
  }

  // Each visible dialog once, resolved to its outermost host.
  function* visibleDialogs() {
    const seen = new Set();
    for (const el of walk(document)) {
      if (!isDialogEl(el) || !isDialogVisible(el)) continue;
      const dlg = resolveDialogRoot(el);
      if (seen.has(dlg)) continue;
      seen.add(dlg);
      yield dlg;
    }
  }

  function getDialogText(el) {
    const light = (el.innerText || el.textContent || '');
    const shadow = el.shadowRoot ? collectElementText(el) : '';
    return `${light} ${shadow}`.replace(/\s+/g, ' ').trim();
  }

  function isEnabled(el) {
    return !el.disabled
      && el.getAttribute('disabled') === null
      && el.getAttribute('soft-disabled') === null
      && el.getAttribute('aria-disabled') !== 'true'
      && el.getAttribute('data-aria-disabled') !== 'true'
      && !(el.classList && el.classList.contains('goog-menuitem-disabled'));
  }

  function resolveClickable(el) {
    if (!el || !isEnabled(el)) return null;
    if (el.tagName === 'BUTTON') return el;
    if (el.shadowRoot) {
      let sawInnerBtn = false;
      for (const inner of walk(el.shadowRoot)) {
        if (inner.tagName === 'BUTTON') {
          sawInnerBtn = true;
          if (visible(inner) && isEnabled(inner)) return inner;
        }
      }
      if (sawInnerBtn) return null;
    }
    return el;
  }

  function stripHighRamLabel(text) {
    // Colab shows "High-RAM" as a disconnected attribute; "-" is a word boundary so strip it before /\bRAM\b/.
    return String(text || '').replace(/\bhigh[- ]?ram\b/gi, '');
  }

  function collectTooltipText(el, push) {
    push(el.getAttribute('message'));
    push(el.getAttribute('tooltiptext'));
    push(el.textContent);
    if (el.shadowRoot) {
      for (const inner of walk(el.shadowRoot)) {
        push(inner.getAttribute('aria-label'));
        push(inner.getAttribute('title'));
        for (const node of inner.childNodes) {
          if (node.nodeType === Node.TEXT_NODE) push(node.nodeValue);
        }
      }
    }
  }

  function collectElementText(root) {
    const parts = [];
    const push = (s) => { if (s && s.trim()) parts.push(s.trim()); };
    const inspect = (el) => {
      const isTooltip = el.tagName === 'PAPER-TOOLTIP' || el.tagName === 'COLAB-TOOLTIP'
        || el.tagName === 'COLAB-TOOLTIP-TRIGGER'
        || el.getAttribute('role') === 'tooltip' || el.getAttribute('slot') === 'tooltip';
      if (!isTooltip && !visible(el)) return;
      push(el.getAttribute('aria-label'));
      push(el.getAttribute('title'));
      push(el.getAttribute('tooltiptext'));
      push(el.getAttribute('message'));
      if (isTooltip) {
        collectTooltipText(el, push);
      } else {
        for (const node of el.childNodes) {
          if (node.nodeType === Node.TEXT_NODE) push(node.nodeValue);
        }
      }
    };
    if (isNotHidden(root)) {
      push(root.getAttribute('aria-label'));
      push(root.getAttribute('title'));
      push(root.getAttribute('tooltiptext'));
      push(root.getAttribute('message'));
      for (const node of root.childNodes) {
        if (node.nodeType === Node.TEXT_NODE) push(node.nodeValue);
      }
    }
    if (root.shadowRoot) {
      for (const el of walk(root.shadowRoot)) inspect(el);
    }
    for (const el of walk(root)) inspect(el);
    return parts.join(' | ');
  }

  function extractGpuFromText(text) {
    if (!text) return { isGpu: false, gpuName: '' };
    const m = text.match(GPU_MODEL_RE);
    if (m) return { isGpu: true, gpuName: formatGpuName(m[1]) };
    if (GPU_GENERIC_RE.test(text) && !NO_GPU_RE.test(text) && !TPU_RE.test(text)) {
      return { isGpu: true, gpuName: '' };
    }
    return { isGpu: false, gpuName: '' };
  }

  // ---------------------------------------------------------------------------
  // Colab UI state detectors
  // ---------------------------------------------------------------------------
  function isCaptchaFrame(el) {
    return el.tagName === 'IFRAME' && /recaptcha/i.test(el.src || '') && visible(el);
  }

  function checkPresent() {
    for (const el of walk(document)) {
      if (isCaptchaFrame(el)) return true;
    }
    for (const dlg of visibleDialogs()) {
      if (CAPTCHA_PATTERNS.test(getDialogText(dlg))) return true;
    }
    return false;
  }

  function detectLimitDialog() {
    for (const dlg of visibleDialogs()) {
      const text = getDialogText(dlg);
      if (LIMIT_STOP_PATTERNS.test(text)) return text.slice(0, 180);
    }
    return '';
  }

  function isCellInterruptButton(el) {
    if (el.tagName === 'MD-MENU-ITEM' || el.tagName === 'PAPER-ITEM'
        || (el.getAttribute('role') || '').toLowerCase() === 'menuitem') {
      return false;
    }
    const label = (el.getAttribute('aria-label') || el.getAttribute('title') || '').trim();
    return /interrupt execution|dừng thực thi/i.test(label);
  }

  // Colab labels its run button "Run cell" even while the cell runs; the real state is a class inside
  // <colab-run-button>. Checked without visible(): cells in collapsed sections keep running too.
  function runButtonState(el) {
    if (el.tagName !== 'COLAB-RUN-BUTTON' || !el.shadowRoot) return null;
    for (const inner of walk(el.shadowRoot)) {
      const cls = inner.classList;
      if (cls && cls.contains('cell-execution')) {
        return { active: cls.contains('running') || cls.contains('pending'), error: cls.contains('error') };
      }
    }
    return null;
  }

  function isAnyCellRunning() {
    for (const el of walk(document)) {
      const state = runButtonState(el);
      if (state && state.active) return true;
      if (!visible(el) || !isEnabled(el)) continue;
      if (isCellInterruptButton(el)) return true;
    }
    return false;
  }

  function isConnectingUi() {
    for (const el of walk(document)) {
      if ((el.tagName === 'COLAB-CONNECT-BUTTON' || el.tagName === 'COLAB-RUNTIME-STATUS') && isNotHidden(el)) {
        if (CONNECTING_UI_RE.test(collectElementText(el))) return true;
      }
    }
    return false;
  }

  // Feed every element to read(); result() then says whether a runtime is connected and which GPU it shows.
  function createRuntimeReader() {
    let connected = false;
    let connectBtnShowsConnected = false;
    let sawDisconnectedConnectBtn = false;
    let disconnectedHighRam = false;
    let rawText = '';

    return {
      read(el) {
        if (!RUNTIME_TAGS.has(el.tagName) || !isNotHidden(el)) return '';
        const text = collectElementText(el);
        if (!text) return '';
        rawText += ' | ' + text;
        const cleanText = stripHighRamLabel(text);
        if (el.tagName === 'COLAB-USAGE-DISPLAY' && visible(el) && /\bRAM\b/i.test(cleanText)) {
          connected = true;
        } else if (el.tagName === 'COLAB-CONNECT-BUTTON') {
          const showsUsage = /\bRAM\b/i.test(cleanText) && /\b(?:Disk|Ổ đĩa)\b/i.test(cleanText);
          if (showsUsage || (CONNECTED_RE.test(cleanText) && !DISCONNECTED_RE.test(cleanText))) {
            connected = true;
            connectBtnShowsConnected = true;
          } else if (!CONNECTING_UI_RE.test(cleanText) && /\b(?:connect|reconnect|kết nối)\b/i.test(cleanText)) {
            sawDisconnectedConnectBtn = true;
            if (HIGH_RAM_RE.test(text)) disconnectedHighRam = true;
          }
        }
        return text;
      },
      result() {
        const isConnected = connected && (connectBtnShowsConnected || !sawDisconnectedConnectBtn);
        const { isGpu, gpuName } = extractGpuFromText(rawText);
        return {
          connected: isConnected,
          isGpu: isConnected && isGpu,
          gpuName: isConnected ? gpuName : '',
          statusGpuName: gpuName,
          sawDisconnectedConnectBtn: !isConnected && sawDisconnectedConnectBtn,
          hasHighRamAttr: isConnected ? isGpu && HIGH_RAM_RE.test(rawText) : disconnectedHighRam,
          rawText,
        };
      },
    };
  }

  function scanPageState() {
    let captchaOpen = false;
    let limitMsg = '';
    let cellRunning = false;
    let connectingUi = false;
    let backendFailure = null;
    let otherDialogOpen = false;
    const runtime = createRuntimeReader();
    let permissionOpen = false;
    const activeCells = [];
    const errorCells = [];
    const seenDialogs = new Set();

    for (const el of walk(document)) {
      const tag = el.tagName;

      if (!captchaOpen && isCaptchaFrame(el)) {
        captchaOpen = true;
      }

      if (isDialogEl(el) && isDialogVisible(el)) {
        const dlg = resolveDialogRoot(el);
        if (!seenDialogs.has(dlg)) {
          seenDialogs.add(dlg);
          const dText = getDialogText(dlg);
          if (dText) {
            const isCaptchaDlg = CAPTCHA_PATTERNS.test(dText);
            const isLimitDlg = LIMIT_STOP_PATTERNS.test(dText);
            const isBackendFailDlg = BACKEND_FAIL_PATTERNS.test(dText);
            if (!captchaOpen && isCaptchaDlg) captchaOpen = true;
            if (PERMISSION_PATTERNS.test(dText)) permissionOpen = true;
            if (!limitMsg && isLimitDlg) limitMsg = dText.slice(0, 180);
            if (!backendFailure && isBackendFailDlg) backendFailure = dlg;
            if (!isCaptchaDlg && !isLimitDlg && !isBackendFailDlg) otherDialogOpen = true;
          }
        }
      }

      const runState = runButtonState(el);
      if (runState) {
        if (runState.active) cellRunning = true;
        const cell = typeof el.closest === 'function' ? el.closest('.notebook-cell.code') : null;
        if (cell && runState.active) activeCells.push(cell.id);
        if (cell && runState.error) errorCells.push(cell.id);
      }

      if (!cellRunning && visible(el) && isEnabled(el) && isCellInterruptButton(el)) {
        cellRunning = true;
      }

      const runtimeText = runtime.read(el);
      if (runtimeText && (tag === 'COLAB-CONNECT-BUTTON' || tag === 'COLAB-RUNTIME-STATUS') && CONNECTING_UI_RE.test(runtimeText)) {
        connectingUi = true;
      }
    }

    const dom = runtime.result();
    return {
      captchaOpen,
      limitMsg,
      cellRunning: dom.connected && cellRunning,
      permissionOpen,
      activeCells,
      errorCells,
      connectingUi,
      backendFailure,
      otherDialogOpen,
      dom,
    };
  }

  function detectDomRuntime() {
    const runtime = createRuntimeReader();
    for (const el of walk(document)) runtime.read(el);
    return runtime.result();
  }

  // ---------------------------------------------------------------------------
  // GPU claim notifications (pure DOM)
  // ---------------------------------------------------------------------------
  function clearPendingClaim() {
    pendingClaim = null;
    if (pendingTimer) {
      clearTimeout(pendingTimer);
      pendingTimer = 0;
    }
  }

  function schedulePendingCheck() {
    if (pendingTimer || !pendingClaim) return;
    pendingTimer = setTimeout(() => {
      pendingTimer = 0;
      resolvePendingClaim();
    }, 2000);
  }

  function resolvePendingClaim(domOverride = null) {
    if (!pendingClaim || !document.body) return;
    const dom = domOverride || detectDomRuntime();
    if (dom.gpuName) {
      onGpuClaimed(dom.gpuName, pendingClaim.requestedGpu);
    } else if (Date.now() - pendingClaim.startedAt >= GPU_NAME_WAIT_MS) {
      onGpuClaimed('', pendingClaim.requestedGpu);
    } else {
      schedulePendingCheck();
    }
  }

  function plural(n, one, many = `${one}s`) {
    return `${n} ${n === 1 ? one : many}`;
  }

  // One quiet message per hunt, edited after every try, instead of one message per wrong GPU.
  function updateHuntMessage(details, endedTitle = '') {
    const wanted = getTargetGpus().join(', ') || 'a GPU';
    const title = endedTitle || `🔎 Looking for ${wanted}`;
    const opts = {
      color: NOTIFY_COLORS.gray,
      details: `${retryState.attempts} of ${plural(retryState.maxAttempts, 'try', 'tries')}. ${details}`.trim(),
    };
    if (retryState.msg) updateMessage(retryState.msg, title, opts);
    else if (!endedTitle) retryState.msg = notify(title, Object.assign({ silent: true, track: true }, opts));
  }

  function onGpuClaimed(gpuName, requestedGpu = '') {
    const cleanName = formatGpuName(gpuName);
    const reqName = formatGpuName(requestedGpu);
    const now = Date.now();

    if (activeGpu) {
      if (!cleanName || activeGpu.gpu.toLowerCase() === cleanName.toLowerCase()) return;
    }

    // If GPU RAM appeared before <colab-runtime-status> rendered the GPU model name, wait briefly.
    if (!cleanName) {
      const dom = document.body ? detectDomRuntime() : { gpuName: '' };
      if (dom.gpuName) return onGpuClaimed(dom.gpuName, reqName);
      if (!pendingClaim) {
        pendingClaim = { requestedGpu: reqName, startedAt: now };
        schedulePendingCheck();
        return;
      }
      if (reqName && !pendingClaim.requestedGpu) pendingClaim.requestedGpu = reqName;
      if (now - pendingClaim.startedAt < GPU_NAME_WAIT_MS) return;
    }

    const gpu = cleanName || 'Unknown GPU';
    const finalRequested = reqName || (pendingClaim && pendingClaim.requestedGpu) || getRecentRequestedGpu();
    clearPendingClaim();
    activeGpu = { gpu, claimedAt: now };
    const countAsRequest = sawDisconnected || retryState.active;

    const targets = getTargetGpus();
    const hunt = retryState.active && retryState.attempts > 0
      ? `After ${plural(retryState.attempts, 'try', 'tries')} in ${fmtTook(now - (retryState.startedAt || now))}.` : '';
    const isUnknownGpu = gpu === 'Unknown GPU';
    const gotCpu = normalizeTargetEntry(gpu) === 'CPU';
    const missedTarget = !isUnknownGpu && targets.length > 0 && !isTargetGpu(gpu, targets);
    const downgraded = Boolean(finalRequested && !isUnknownGpu
      && normalizeTargetEntry(finalRequested) !== normalizeTargetEntry(gpu));

    if (isUnknownGpu && targets.length > 0) {
      if (countAsRequest) recordAttempt('unverified', gpu, targets.join(', '));
      // Never auto-disconnect or misreport an unverified GPU when Colab omits the model name in the toolbar.
      if (retryState.active) stopPoliteRetry('connected to GPU (model not shown in toolbar — verify in Resources)', false);
      notify('🟡 GPU connected, model unknown', {
        ping: Boolean(GM_getValue('mentionOnGpu', true)),
        color: NOTIFY_COLORS.yellow,
        details: `Wanted ${targets.join(', ')}. Open Resources in Colab to check which GPU you got.`,
      });
    } else if (gotCpu || missedTarget || downgraded) {
      if (retryState.active && targets.length > 1 && retryState.attempts > 0) {
        advanceTargetIndex(targets, finalRequested);
      }
      const wanted = targets.length ? targets.join(', ') : (finalRequested || 'GPU');
      if (countAsRequest) recordAttempt('wrong', gpu, wanted);
      if (retryState.active) {
        updateHuntMessage(`Last result: ${gpu}.`);
      } else {
        notify(`🟠 Got ${gpu}, wanted ${wanted}`, {
          color: NOTIFY_COLORS.orange,
          details: 'Change the runtime type, or turn on GPU retry in the toolbar.',
        });
      }
      if (retryState.active) {
        retryState.nextAt = now + nextRetryDelayMs();
        saveRetryState();
        applyTabTitle(now);
      }
    } else {
      if (countAsRequest) recordAttempt('ok', gpu, targets.join(', ') || finalRequested || gpu);
      if (retryState.active) stopPoliteRetry(`claimed ${gpu}`, false);
      notify(`🟢 ${isUnknownGpu ? 'GPU' : gpu} ready`, {
        ping: Boolean(GM_getValue('mentionOnGpu', true)),
        color: NOTIFY_COLORS.green,
        details: hunt,
      });
    }
  }

  // ---------------------------------------------------------------------------
  // UI element finders & runtime actions (async waitFor-based)
  // ---------------------------------------------------------------------------
  function findConnectButton() {
    for (const host of walk(document)) {
      if (host.tagName !== 'COLAB-CONNECT-BUTTON' || !isNotHidden(host)) continue;
      // Never click inside colab-connect-button if connected or connecting (opens Resources pane!).
      const hostText = stripHighRamLabel(collectElementText(host));
      if (CONNECTED_RE.test(hostText) || CONNECTING_UI_RE.test(hostText) || /\bRAM\b/i.test(hostText)) {
        return null;
      }
      const roots = [host, host.shadowRoot].filter(Boolean);
      for (const r of roots) {
        for (const el of walk(r)) {
          if (!visible(el) || !isEnabled(el)) continue;
          const isBtn = el.tagName === 'BUTTON' || el.tagName === 'PAPER-BUTTON'
            || el.tagName === 'MD-TEXT-BUTTON' || el.tagName === 'COLAB-TOOLBAR-BUTTON'
            || el.getAttribute('role') === 'button';
          if (!isBtn) continue;
          const txt = stripHighRamLabel(
            el.innerText || el.textContent || el.getAttribute('aria-label') || ''
          ).replace(/\s+/g, ' ').trim();
          if (CONNECTED_RE.test(txt) || CONNECTING_UI_RE.test(txt)) continue;
          if (/^(?:connect|reconnect|kết nối|kết nối lại)\b/i.test(txt)) {
            const target = resolveClickable(el);
            if (target) return target;
          }
        }
      }
    }
    return null;
  }

  function findRuntimeMenuTrigger() {
    for (const host of walk(document)) {
      if (!isNotHidden(host)) continue;
      if (host.tagName === 'COLAB-RUNTIME-STATUS' || host.tagName === 'COLAB-CONNECT-BUTTON') {
        const roots = [host, host.shadowRoot].filter(Boolean);
        for (const r of roots) {
          for (const el of walk(r)) {
            if (!visible(el) || !isEnabled(el)) continue;
            if (el.id === 'runtime-options' || el.id === 'connect-dropdown'
                || el.getAttribute('aria-haspopup') === 'menu'
                || el.getAttribute('data-aria-haspopup') === 'menu') {
              const target = resolveClickable(el);
              if (target) return target;
            }
          }
        }
      }
    }
    const topRuntimeBtn = typeof document.getElementById === 'function' ? document.getElementById('runtime-menu-button') : null;
    if (topRuntimeBtn && visible(topRuntimeBtn) && isEnabled(topRuntimeBtn)) {
      return topRuntimeBtn;
    }
    return null;
  }

  function findVisibleByText(tags, regex, cmdRegex = null) {
    for (const el of walk(document)) {
      if (!visible(el) || !isEnabled(el)) continue;
      const okTag = tags.has(el.tagName) || tags.has((el.getAttribute('role') || '').toUpperCase());
      if (!okTag) continue;
      if (cmdRegex) {
        const cmd = (el.getAttribute('command') || '').trim();
        if (cmd && cmdRegex.test(cmd)) return resolveClickable(el) || el;
      }
      const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (regex.test(txt)) return resolveClickable(el) || el;
    }
    return null;
  }

  // Returns fire(type, buttons) for synthetic pointer/mouse events at the center of `el`.
  // Omits `view: window`: in Tampermonkey/Violentmonkey sandboxes `window` is a Proxy,
  // which makes `new PointerEvent`/`new MouseEvent` throw a WebIDL TypeError.
  // Center coords keep Closure's MenuItem.handleMouseUp from mistaking the click for the
  // menu-opening mouseup at the same (0, 0) coordinates.
  function centerEventFirer(el) {
    const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
    const base = {
      bubbles: true,
      cancelable: true,
      button: 0,
      clientX: rect ? Math.round((rect.left || 0) + (rect.width || 0) / 2) : 0,
      clientY: rect ? Math.round((rect.top || 0) + (rect.height || 0) / 2) : 0,
    };
    return (type, buttons) => {
      try {
        const Ctor = type.startsWith('pointer') ? PointerEvent : MouseEvent;
        el.dispatchEvent(new Ctor(type, buttons === undefined ? base : Object.assign({ buttons }, base)));
      } catch {}
    };
  }

  function clickMenuItem(el) {
    if (!el) return;
    const isGoog = Boolean(
      el.classList && (el.classList.contains('goog-menuitem') || el.classList.contains('goog-menu-button'))
    );
    if (isGoog && typeof el.dispatchEvent === 'function') {
      const fire = centerEventFirer(el);
      fire('pointerover');
      fire('pointerdown', 1);
      fire('mouseover');
      fire('mousedown', 1);
      fire('pointerup', 0);
      fire('mouseup', 0);
      // Google Closure activates goog-menuitem on mousedown+mouseup (hiding the menu)
      // and opens goog-menu-button on mousedown (setting aria-expanded="true").
      // Only fall back to .click() if neither happened.
      if (typeof el.click === 'function' && el.isConnected !== false && visible(el)
          && el.getAttribute('aria-expanded') !== 'true') {
        el.click();
      }
      return;
    }
    if (el.tagName === 'MD-MENU-ITEM' && el.shadowRoot) {
      for (const inner of walk(el.shadowRoot)) {
        if (inner.getAttribute('role') === 'menuitem' && visible(inner) && isEnabled(inner)) {
          inner.click();
          return;
        }
      }
    }
    if (typeof el.click === 'function') el.click();
  }

  function findDialogButton(dlg, regex, requireEnabled = true) {
    const rootDlg = resolveDialogRoot(dlg);
    const roots = [rootDlg, rootDlg && rootDlg.shadowRoot].filter(Boolean);
    for (const root of roots) {
      for (const b of walk(root)) {
        if (!visible(b)) continue;
        const isBtn = BTN_TAGS.has(b.tagName) || b.getAttribute('role') === 'button';
        if (!isBtn) continue;
        if (requireEnabled && !isEnabled(b)) continue;
        const bt = (b.innerText || b.textContent || b.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
        if (regex.test(bt)) return resolveClickable(b) || b;
      }
    }
    return null;
  }

  function findRuntimeTypeDialog() {
    return findDialogByText(null, /change runtime type|hardware accelerator|thay đổi loại thời gian chạy|trình tăng tốc phần cứng/i);
  }

  function findDialogByText(excludeDlg, textRe) {
    const excluded = excludeDlg ? resolveDialogRoot(excludeDlg) : null;
    for (const dlg of visibleDialogs()) {
      if (dlg !== excluded && textRe.test(getDialogText(dlg))) return dlg;
    }
    return null;
  }

  function findByIdInDialog(dlg, el, forId) {
    if (!forId) return null;
    if (dlg.shadowRoot) {
      if (typeof dlg.shadowRoot.getElementById === 'function') {
        const found = dlg.shadowRoot.getElementById(forId);
        if (found) return found;
      }
      if (typeof dlg.shadowRoot.querySelector === 'function') {
        const found = dlg.shadowRoot.querySelector(`#${forId}`);
        if (found) return found;
      }
    }
    if (typeof el.getRootNode === 'function') {
      const root = el.getRootNode();
      if (root && root !== document && typeof root.getElementById === 'function') {
        const found = root.getElementById(forId);
        if (found) return found;
      }
    }
    if (typeof dlg.querySelector === 'function') {
      const found = dlg.querySelector(`#${forId}`);
      if (found) return found;
    }
    return typeof document.getElementById === 'function' ? document.getElementById(forId) : null;
  }

  function inspectRuntimeDialogOptions(dlg, targets) {
    const rootDlg = resolveDialogRoot(dlg);
    const candidates = targets.length ? targets : ['L4', 'A100', 'T4', 'H100', 'G4'];
    const ACCEL_OPT_RE = /\b(?:CPU|GPU|TPU)\b/i;
    const options = [];
    const coveredControls = new Set();
    const coveredLabels = new Set();

    const getHost = (el) => {
      if (!el || typeof el.getRootNode !== 'function') return null;
      const root = el.getRootNode();
      return (root && root.host) || null;
    };

    for (const root of [rootDlg, rootDlg && rootDlg.shadowRoot].filter(Boolean)) {
      for (const el of walk(root)) {
        // Real Colab DOM: <mwc-formfield label="L4 GPU"><mwc-radio value="GPU,L4">...</mwc-radio></mwc-formfield>
        if (el.tagName === 'MWC-FORMFIELD') {
          let radio = null;
          let nativeInput = null;
          for (const child of walk(el)) {
            if (!radio && (child.tagName === 'MWC-RADIO' || child.tagName === 'MD-RADIO'
                || child.tagName === 'PAPER-RADIO-BUTTON' || child.getAttribute('role') === 'radio')) {
              radio = child;
            }
            if (!nativeInput && child.tagName === 'INPUT'
                && (child.type === 'radio' || child.getAttribute('type') === 'radio')) {
              nativeInput = child;
            }
            if (radio && nativeInput) break;
          }
          if (el.shadowRoot) {
            for (const sEl of walk(el.shadowRoot)) {
              if (sEl.tagName === 'LABEL') coveredLabels.add(sEl);
            }
          }
          if (!radio && !nativeInput) continue;
          const control = radio || nativeInput;
          coveredControls.add(control);
          if (nativeInput) coveredControls.add(nativeInput);
          const isVis = visible(el) || visible(control) || (nativeInput ? visible(nativeInput) : false);
          if (!isVis) continue;
          const txt = (
            el.getAttribute('label')
            || control.getAttribute('aria-label')
            || (nativeInput && nativeInput.getAttribute('aria-label'))
            || collectElementText(el)
            || el.innerText || el.textContent || ''
          ).replace(/\s+/g, ' ').trim();
          const enabled = isEnabled(el) && isEnabled(control) && (!nativeInput || isEnabled(nativeInput));
          const clickEl = (nativeInput && visible(nativeInput) && isEnabled(nativeInput))
            ? nativeInput
            : (visible(control) ? control : el);
          options.push({ txt, clickEl, control, enabled });
          continue;
        }

        const isRadioInput = el.tagName === 'INPUT'
          && (el.type === 'radio' || el.getAttribute('type') === 'radio');
        const isRadioEl = el.tagName === 'MWC-RADIO' || el.tagName === 'MD-RADIO'
          || el.tagName === 'PAPER-RADIO-BUTTON' || el.getAttribute('role') === 'radio'
          || isRadioInput;
        if (isRadioEl) {
          if (coveredControls.has(el)) continue;
          const host = getHost(el);
          if (host && coveredControls.has(host)) continue;
          if (!visible(el)) continue;
          const txt = (
            el.getAttribute('aria-label')
            || el.getAttribute('label')
            || el.innerText || el.textContent
            || el.getAttribute('value') || ''
          ).replace(/\s+/g, ' ').trim();
          const control = host && (host.tagName === 'MWC-RADIO' || host.tagName === 'MD-RADIO') ? host : el;
          const enabled = isEnabled(el) && (!host || isEnabled(host));
          options.push({ txt, clickEl: el, control, enabled });
          continue;
        }

        if (el.tagName === 'LABEL') {
          if (coveredLabels.has(el)) continue;
          const host = getHost(el);
          if (host && host.tagName === 'MWC-FORMFIELD') continue;
          if (!visible(el)) continue;
          const txt = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').replace(/\s+/g, ' ').trim();
          let control = el;
          const forId = el.getAttribute('for');
          if (forId) {
            const linked = findByIdInDialog(rootDlg, el, forId);
            if (linked) control = linked;
          } else {
            for (const child of walk(el)) {
              if (child.tagName === 'MD-RADIO' || child.tagName === 'MWC-RADIO'
                  || child.tagName === 'INPUT' || child.getAttribute('role') === 'radio') {
                control = child;
                break;
              }
            }
          }
          const enabled = isEnabled(el) && isEnabled(control);
          options.push({ txt, clickEl: el, control, enabled });
        }
      }
    }

    const totalOptions = options.filter((o) => ACCEL_OPT_RE.test(o.txt) || GPU_MODEL_RE.test(o.txt)).length;
    let matchedDisabled = false;
    for (const target of candidates) {
      const re = new RegExp(`\\b${escapeRegExp(target)}\\b`, 'i');
      for (const o of options) {
        if (!re.test(o.txt) || TPU_RE.test(o.txt)) continue;
        if (o.enabled) {
          return { opt: { clickEl: o.clickEl, control: o.control, gpu: target }, totalOptions, matchedDisabled };
        }
        matchedDisabled = true;
      }
    }
    return { opt: null, totalOptions, matchedDisabled };
  }

  function isSwitchChecked(ctrl) {
    return Boolean(
      ctrl.selected
      || ctrl.checked
      || ctrl.getAttribute('selected') !== null
      || ctrl.getAttribute('checked') !== null
      || ctrl.getAttribute('aria-checked') === 'true'
    );
  }

  function ensureHighRamToggle(dlg, wantHighRam) {
    if (!wantHighRam) return false;
    const rootDlg = resolveDialogRoot(dlg);
    const SWITCH_TAGS = new Set(['MD-SWITCH', 'MWC-SWITCH', 'PAPER-TOGGLE-BUTTON', 'MD-CHECKBOX', 'INPUT']);
    for (const root of [rootDlg, rootDlg && rootDlg.shadowRoot].filter(Boolean)) {
      for (const el of walk(root)) {
        if (!visible(el)) continue;
        const isSwitch = SWITCH_TAGS.has(el.tagName) || el.getAttribute('role') === 'switch' || el.getAttribute('role') === 'checkbox';
        if (isSwitch) {
          const label = (el.getAttribute('aria-label') || el.getAttribute('data-aria-label') || el.getAttribute('title') || '').trim();
          if (HIGH_RAM_RE.test(label) && isEnabled(el) && !isSwitchChecked(el)) {
            (resolveClickable(el) || el).click();
            return true;
          }
        }
        if (el.tagName === 'LABEL' || el.tagName === 'DIV' || el.tagName === 'SPAN') {
          const ownText = Array.from(el.childNodes || [])
            .filter((n) => n.nodeType === Node.TEXT_NODE)
            .map((n) => n.nodeValue)
            .join(' ');
          if (!HIGH_RAM_RE.test(ownText)) continue;
          // Look for an associated switch/checkbox via `for`, inside el, or within parent container.
          let ctrl = null;
          const forId = el.getAttribute('for');
          if (forId) {
            ctrl = findByIdInDialog(rootDlg, el, forId);
          }
          const searchRoot = ctrl ? null : (el.parentElement || el);
          if (!ctrl && searchRoot) {
            for (const child of walk(searchRoot)) {
              if (!visible(child)) continue;
              if (SWITCH_TAGS.has(child.tagName) || child.getAttribute('role') === 'switch' || child.getAttribute('role') === 'checkbox') {
                ctrl = child;
                break;
              }
            }
          }
          if (ctrl && isEnabled(ctrl) && !isSwitchChecked(ctrl)) {
            (resolveClickable(ctrl) || ctrl).click();
            return true;
          }
        }
      }
    }
    return false;
  }

  async function disconnectRuntimeOnly() {
    const discRe = /disconnect and delete runtime|ngắt kết nối và xóa thời gian chạy/i;
    const discCmdRe = /^disconnect(?:-and-delete)?-runtime$/i;
    let discItem = findVisibleByText(MENU_TAGS, discRe, discCmdRe);
    if (!discItem) {
      const trigger = findRuntimeMenuTrigger();
      if (!trigger) return { ok: false, reason: 'could not find runtime menu button' };
      ourDisconnectUntil = Date.now() + 25000;
      clickMenuItem(trigger);
      discItem = await waitFor(() => findVisibleByText(MENU_TAGS, discRe, discCmdRe), 3000);
    } else {
      ourDisconnectUntil = Date.now() + 25000;
    }
    if (!discItem) return { ok: false, reason: 'could not find "Disconnect and delete runtime" menu item' };
    clickMenuItem(discItem);

    // Poll continuously for either disconnect completion OR any Colab confirmation dialog
    // (handles slow dialog animations, Shadow DOM dialogs, and varied Yes/Delete/OK button labels).
    let lastConfirmClickAt = 0;
    const disconnected = await waitFor(() => {
      if (!detectDomRuntime().connected) return true;
      const confirmDlg = findDialogByText(null, DISCONNECT_CONFIRM_DLG_RE);
      if (confirmDlg && Date.now() - lastConfirmClickAt >= 2000) {
        const yesBtn = findDialogButton(confirmDlg, DISCONNECT_CONFIRM_BTN_RE, true);
        if (yesBtn) {
          lastConfirmClickAt = Date.now();
          ourDisconnectUntil = Date.now() + 25000;
          yesBtn.click();
        }
      }
      return false;
    }, DISCONNECT_WAIT_MS, 300);

    if (disconnected) {
      activeGpu = null;
      cpuFallbackSince = 0;
      clearPendingClaim();
    }
    return { ok: Boolean(disconnected), reason: disconnected ? '' : 'runtime did not finish disconnecting' };
  }

  // ---------------------------------------------------------------------------
  // Polite GPU retry (opt-in, per-tab, strictly bounded)
  // ---------------------------------------------------------------------------
  function saveRetryState() {
    try {
      if (retryState.active) {
        sessionStorage.setItem(SESSION_RETRY_KEY, JSON.stringify({
          notebookKey: notebookKey(),
          attempts: retryState.attempts,
          maxAttempts: retryState.maxAttempts,
          baseMs: retryState.baseMs,
          nextAt: retryState.nextAt,
          targetIndex: retryState.targetIndex || 0,
          needSwitchTarget: Boolean(retryState.needSwitchTarget),
          disconnectFailures: retryState.disconnectFailures || 0,
          startedAt: retryState.startedAt || 0,
          msgId: (retryState.msg && retryState.msg.id) || '',
          savedAt: Date.now(),
        }));
      } else {
        sessionStorage.removeItem(SESSION_RETRY_KEY);
      }
    } catch {}
  }

  function restoreRetryState() {
    try {
      const raw = sessionStorage.getItem(SESSION_RETRY_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw);
      if (!saved || Date.now() - (saved.savedAt || 0) > 15 * 60 * 1000) {
        sessionStorage.removeItem(SESSION_RETRY_KEY);
        return;
      }
      if (saved.notebookKey && saved.notebookKey !== notebookKey()) {
        sessionStorage.removeItem(SESSION_RETRY_KEY);
        return;
      }
      retryState = {
        active: true,
        attempts: Number(saved.attempts) || 0,
        maxAttempts: Math.min(MAX_RETRY_ATTEMPTS, Math.max(1, Number(saved.maxAttempts) || DEFAULT_RETRY_ATTEMPTS)),
        baseMs: Math.max(MIN_RETRY_INTERVAL_MS, Number(saved.baseMs) || DEFAULT_RETRY_INTERVAL_MS),
        nextAt: Number(saved.nextAt) || (Date.now() + 8000),
        busy: false,
        targetIndex: Math.max(0, Number(saved.targetIndex) || 0),
        needSwitchTarget: Boolean(saved.needSwitchTarget),
        disconnectFailures: Math.max(0, Number(saved.disconnectFailures) || 0),
        verifiedDisconnectedTarget: false,
        startedAt: Number(saved.startedAt) || 0,
        msg: saved.msgId ? { id: String(saved.msgId) } : null,
      };
      ensureTitleObserver();
      applyTabTitle();
      console.info('[yotsubagpu] resumed polite GPU retry after reload', retryState);
    } catch {}
  }

  function advanceTargetIndex(targets, failedGpu = '') {
    if (targets.length <= 1) return;
    const failedIdx = failedGpu ? targets.findIndex((t) => isTargetGpu(failedGpu, [t])) : -1;
    const baseIdx = failedIdx >= 0 ? failedIdx : (retryState.targetIndex || 0);
    retryState.targetIndex = (baseIdx + 1) % targets.length;
  }

  function getOrderedTargetGpus() {
    const targets = getTargetGpus();
    if (targets.length <= 1) return targets;
    const idx = ((retryState.targetIndex || 0) % targets.length + targets.length) % targets.length;
    return targets.slice(idx).concat(targets.slice(0, idx));
  }

  function waitForConnectOrAutoStart(timeoutMs = 8000) {
    return waitFor(() => {
      if (!retryState.active || checkPresent() || detectLimitDialog()) return { stop: true };
      if (isConnectingUi() || detectDomRuntime().connected) return { autoStarted: true };
      const btn = findConnectButton();
      return btn ? { btn } : null;
    }, timeoutMs, 250);
  }

  function sampleStandardNormal() {
    let u = 0;
    let v = 0;
    while (u === 0) u = Math.random();
    while (v === 0) v = Math.random();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  function nextRetryDelayMs() {
    const jitter = Math.round(sampleStandardNormal() * RETRY_JITTER_STD_MS);
    const minDelay = Math.max(MIN_EFFECTIVE_RETRY_MS, retryState.baseMs - 2 * RETRY_JITTER_STD_MS);
    const maxDelay = retryState.baseMs + 2 * RETRY_JITTER_STD_MS;
    return Math.min(maxDelay, Math.max(minDelay, retryState.baseMs + jitter));
  }

  function startPoliteRetry(baseMs, maxAttempts) {
    retryState = {
      active: true,
      attempts: 0,
      maxAttempts: Math.min(MAX_RETRY_ATTEMPTS, Math.max(1, Math.round(maxAttempts) || DEFAULT_RETRY_ATTEMPTS)),
      baseMs: Math.max(MIN_RETRY_INTERVAL_MS, Math.round(baseMs) || DEFAULT_RETRY_INTERVAL_MS),
      nextAt: Date.now() + 3000,
      busy: retryState.busy, // a step from a just-stopped run may still be in flight; it clears this when done
      targetIndex: 0,
      needSwitchTarget: false,
      disconnectFailures: 0,
      verifiedDisconnectedTarget: false,
      startedAt: Date.now(),
    };
    lastHumanActivityAt = 0;
    lastHumanInputAt = 0;
    resetIdleTracking();
    saveRetryState();
    lastTitleContext.connectingUi = false;
    lastTitleContext.userPaused = false;
    ensureTitleObserver();
    applyTabTitle();
    const targets = getTargetGpus();
    console.info('[yotsubagpu] polite retry started', retryState, targets);
    showToast(`GPU retry on: ${targets.join(', ') || 'any GPU'}, up to ${retryState.maxAttempts} tries, about every ${Math.round(retryState.baseMs / 1000)}s`);
  }

  function stopPoliteRetry(reason, notifyDiscord = false) {
    if (!retryState.active) return;
    const doneAttempts = retryState.attempts;
    const maxAttempts = retryState.maxAttempts;
    const targets = getTargetGpus();
    recordStat('hunt', {
      res: huntResultFromReason(reason),
      attempts: doneAttempts,
      max: maxAttempts,
      ms: retryState.startedAt ? Date.now() - retryState.startedAt : 0,
      wanted: targets.join(', '),
      reason,
    });
    const found = /^claimed (.+)/.exec(reason);
    updateHuntMessage(found ? '' : `Stopped: ${reason}.`, found ? `🔎 Found ${found[1]}` : `🔎 Stopped looking for ${targets.join(', ') || 'a GPU'}`);
    retryState.active = false;
    saveRetryState();
    applyTabTitle();
    console.info('[yotsubagpu] polite retry stopped:', reason);
    showToast(`GPU retry off: ${reason}`);
    if (notifyDiscord) {
      notify('⏹️ GPU retry stopped', {
        color: NOTIFY_COLORS.gray,
        details: `No ${targets.join(', ') || 'GPU'} after ${plural(doneAttempts, 'try', 'tries')} of ${maxAttempts}. Reason: ${reason}.`,
      });
    }
  }

  function isUserRecentlyActive(now = Date.now()) {
    return lastHumanActivityAt > 0 && (now - lastHumanActivityAt < USER_ACTIVE_DEFER_MS);
  }

  function userIntervenedSince(startedAt) {
    return lastHumanInputAt > startedAt;
  }

  function deferRetryAfterUserIntervention(reason) {
    if (!retryState.active) return;
    retryState.nextAt = Math.max(retryState.nextAt, Date.now() + USER_INTERVENE_BACKOFF_MS);
    saveRetryState();
    console.info(`[yotsubagpu] deferred retry (${reason}) after user interaction`);
  }

  // Settings chosen in the retry menu; a running hunt picks them up on its next try.
  function saveRetrySettings(patch) {
    const before = getNotebookConfig();
    saveNotebookConfig(patch);
    const cfg = getNotebookConfig();
    if (cfg.targetGpus !== before.targetGpus) {
      activeGpu = null;
      cpuFallbackSince = 0;
      retryState.targetIndex = 0;
      retryState.verifiedDisconnectedTarget = false;
    }
    if (retryState.active) {
      retryState.baseMs = cfg.intervalSec * 1000;
      retryState.maxAttempts = cfg.maxAttempts;
      saveRetryState();
    }
    syncToolbarUi();
  }

  function togglePoliteRetry() {
    if (retryState.active) {
      stopPoliteRetry('stopped manually', false);
      return;
    }
    // One click when a target is saved; the first use in a notebook opens the menu to pick one.
    if (!getNotebookConfig().targetGpus && openMenuName !== 'retry') {
      toggleMenu('retry');
      return;
    }
    closeMenu();
    const cfg = getNotebookConfig();
    startPoliteRetry(cfg.intervalSec * 1000, cfg.maxAttempts);
  }

  async function politeDisconnectAndReconnect() {
    retryState.busy = true;
    applyTabTitle();
    const actionStartedAt = Date.now();
    try {
      const res = await disconnectRuntimeOnly();
      if (!retryState.active) return;
      if (!res.ok) {
        if (userIntervenedSince(actionStartedAt)) {
          deferRetryAfterUserIntervention('disconnect interrupted');
          return;
        }
        if (retryState.attempts >= retryState.maxAttempts) {
          stopPoliteRetry(`${res.reason} after max attempts`, true);
          return;
        }
        retryState.attempts += 1;
        retryState.disconnectFailures = (retryState.disconnectFailures || 0) + 1;
        if (retryState.disconnectFailures >= 2
            && !isOffline() && !isUserRecentlyActive() && !isAnyCellRunning() && !checkPresent() && !detectLimitDialog()) {
          retryState.disconnectFailures = 0;
          retryState.nextAt = Date.now() + 8000;
          saveRetryState();
          console.info(`[yotsubagpu] disconnect stuck twice (${res.reason}) -> reloading tab to recover (${retryState.attempts}/${retryState.maxAttempts})`);
          location.reload();
          return;
        }
        retryState.nextAt = Date.now() + nextRetryDelayMs();
        saveRetryState();
        console.warn(`[yotsubagpu] disconnect attempt failed (${res.reason}); will retry (${retryState.attempts}/${retryState.maxAttempts})`);
        return;
      }
      retryState.disconnectFailures = 0;
      if (checkPresent() || detectLimitDialog()) return;
      const btn = await waitFor(() => !isConnectingUi() && findConnectButton(), 8000, 300);
      if (userIntervenedSince(actionStartedAt)) {
        deferRetryAfterUserIntervention('reconnect deferred');
        return;
      }
      if (btn && retryState.active && !checkPresent() && !detectLimitDialog()) {
        retryState.attempts += 1;
        retryState.nextAt = Date.now() + nextRetryDelayMs();
        saveRetryState();
        console.info(`[yotsubagpu] polite retry attempt ${retryState.attempts}/${retryState.maxAttempts} (reconnect)`);
        btn.click();
      }
    } finally {
      retryState.busy = false;
      applyTabTitle();
    }
  }

  // Unified runtime switch: works when disconnected (pre-connect / multi-target rotation)
  // AND when connected to CPU fallback or wrong/downgraded GPU (e.g. T4 when wanting L4).
  async function politeSwitchToTargetGpu() {
    const trigger = findRuntimeMenuTrigger();
    if (!trigger) {
      if (retryState.attempts >= retryState.maxAttempts) {
        stopPoliteRetry('could not open runtime menu after max attempts', true);
        return;
      }
      retryState.nextAt = Date.now() + 10000;
      saveRetryState();
      console.warn('[yotsubagpu] runtime menu trigger not found yet; deferring switch');
      return;
    }
    retryState.busy = true;
    applyTabTitle();
    const actionStartedAt = Date.now();
    const wasConnected = detectDomRuntime().connected;
    let shouldFallbackDisconnect = false;
    let shouldDirectConnect = false;
    try {
      // Reuse an already open menu instead of toggling it closed.
      const changeRe = /change runtime type|thay đổi loại thời gian chạy/i;
      const changeCmdRe = /^change-runtime-type$/i;
      let changeItem = findVisibleByText(MENU_TAGS, changeRe, changeCmdRe);
      if (!changeItem) clickMenuItem(trigger);
      changeItem = changeItem || await waitFor(
        () => findVisibleByText(MENU_TAGS, changeRe, changeCmdRe),
        3000
      );
      if (!retryState.active) return;
      if (userIntervenedSince(actionStartedAt)) {
        deferRetryAfterUserIntervention('menu dismissed');
        return;
      }
      // Fallback: if the dropdown menu did not expose "Change runtime type", try the top "Runtime" menubar button.
      if (!changeItem) {
        const topRuntimeBtn = typeof document.getElementById === 'function' ? document.getElementById('runtime-menu-button') : null;
        if (topRuntimeBtn && topRuntimeBtn !== trigger && visible(topRuntimeBtn) && isEnabled(topRuntimeBtn)) {
          clickMenuItem(topRuntimeBtn);
          changeItem = await waitFor(() => findVisibleByText(MENU_TAGS, changeRe, changeCmdRe), 2500);
          if (!retryState.active) return;
          if (userIntervenedSince(actionStartedAt)) {
            deferRetryAfterUserIntervention('top runtime menu dismissed');
            return;
          }
        }
      }
      if (!changeItem) {
        retryState.needSwitchTarget = false;
        if (detectDomRuntime().connected) shouldFallbackDisconnect = true;
        else shouldDirectConnect = true;
        return;
      }
      clickMenuItem(changeItem);

      const runtimeDlg = await waitFor(() => findRuntimeTypeDialog(), 4000);
      if (!retryState.active) return;
      if (userIntervenedSince(actionStartedAt)) {
        deferRetryAfterUserIntervention('runtime dialog interrupted');
        return;
      }
      if (!runtimeDlg) {
        retryState.needSwitchTarget = false;
        if (detectDomRuntime().connected) shouldFallbackDisconnect = true;
        else shouldDirectConnect = true;
        return;
      }

      const targets = getOrderedTargetGpus();
      const optResult = await waitFor(() => {
        if (!retryState.active || userIntervenedSince(actionStartedAt)) return { aborted: true };
        const liveDlg = findRuntimeTypeDialog() || runtimeDlg;
        const res = inspectRuntimeDialogOptions(liveDlg, targets);
        return res.opt ? { opt: res.opt, dlg: liveDlg } : null;
      }, 3000, 200);
      if (!retryState.active) return;
      if (userIntervenedSince(actionStartedAt) || (optResult && optResult.aborted)) {
        deferRetryAfterUserIntervention('runtime dialog interrupted');
        return;
      }
      const activeDlg = (optResult && optResult.dlg) || findRuntimeTypeDialog() || runtimeDlg;
      const opt = optResult && optResult.opt;
      if (!opt) {
        const finalCheck = inspectRuntimeDialogOptions(activeDlg, targets);
        const cancelBtn = findDialogButton(activeDlg, /^(?:cancel|hủy|close|đóng)$/i, false);
        if (cancelBtn) cancelBtn.click();
        if (finalCheck.totalOptions === 0) {
          // Dialog never rendered accelerator options (animation/loading/DOM glitch) — retry instead of falsely stopping.
          console.warn('[yotsubagpu] Change runtime type rendered 0 accelerator options; deferring switch');
          retryState.attempts += 1;
          retryState.nextAt = Date.now() + nextRetryDelayMs();
          saveRetryState();
          return;
        }
        stopPoliteRetry(`target GPU (${targets.join(', ') || 'GPU'}) is unavailable/disabled in Change runtime type`, true);
        return;
      }

      const wasAlreadySelected = Boolean(opt.control && isSwitchChecked(opt.control));
      if (!wasAlreadySelected) {
        opt.clickEl.click();
        await sleep(250);
        if (opt.control && opt.control !== opt.clickEl && !isSwitchChecked(opt.control) && isEnabled(opt.control)) {
          (resolveClickable(opt.control) || opt.control).click();
          await sleep(200);
        }
      }
      if (!retryState.active) return;
      if (userIntervenedSince(actionStartedAt)) {
        deferRetryAfterUserIntervention('user active in runtime dialog');
        return;
      }

      const cfg = getNotebookConfig();
      let highRamChanged = false;
      if (cfg.wantHighRam) {
        highRamChanged = ensureHighRamToggle(activeDlg, true);
        if (highRamChanged) await sleep(200);
      }

      const saveBtn = await waitFor(() => findDialogButton(activeDlg, /^(?:save|lưu)$/i, true), 1500, 200);
      if (!retryState.active) return;
      if (userIntervenedSince(actionStartedAt)) {
        deferRetryAfterUserIntervention('user active before Save');
        return;
      }

      if (!saveBtn) {
        // Target GPU (+ High-RAM) is already selected -> close dialog, then disconnect (if connected) or connect.
        const cancelBtn = findDialogButton(activeDlg, /^(?:cancel|hủy|close|đóng)$/i, false);
        if (cancelBtn) cancelBtn.click();
        await waitFor(() => !findRuntimeTypeDialog(), 2000, 200);
        retryState.needSwitchTarget = false;
        retryState.verifiedDisconnectedTarget = true;
        if (detectDomRuntime().connected) {
          shouldFallbackDisconnect = true;
        } else {
          shouldDirectConnect = true;
        }
        return;
      }

      if (wasConnected) ourDisconnectUntil = Date.now() + 25000;
      saveBtn.click();

      // Wait for runtime dialog to close while also confirming any terminate/delete runtime prompt.
      let lastTermConfirmAt = 0;
      await waitFor(() => {
        if (wasConnected && Date.now() - lastTermConfirmAt >= 1500) {
          const confirmDlg = findDialogByText(
            activeDlg,
            new RegExp(`${DISCONNECT_CONFIRM_DLG_RE.source}|change runtime|chấm dứt|ngắt kết nối`, 'i')
          );
          if (confirmDlg) {
            const okBtn = findDialogButton(
              confirmDlg,
              new RegExp(`${DISCONNECT_CONFIRM_BTN_RE.source}|^(?:save|lưu)$`, 'i'),
              true
            );
            if (okBtn) {
              lastTermConfirmAt = Date.now();
              ourDisconnectUntil = Date.now() + 25000;
              okBtn.click();
            }
          }
        }
        return !findRuntimeTypeDialog();
      }, 6000, 250);
      if (!retryState.active || checkPresent() || detectLimitDialog()) return;

      // If we were connected to a downgraded GPU (e.g. T4) while target GPU (e.g. L4) was already
      // selected in Change runtime type, clicking Save can close the dialog without disconnecting T4.
      if (wasConnected && wasAlreadySelected && !highRamChanged) {
        const startedSwitch = await waitFor(
          () => !detectDomRuntime().connected || isConnectingUi(),
          1500,
          200
        );
        if (!retryState.active || checkPresent() || detectLimitDialog()) return;
        if (!startedSwitch) {
          retryState.needSwitchTarget = false;
          retryState.verifiedDisconnectedTarget = true;
          shouldFallbackDisconnect = true;
          return;
        }
      }

      activeGpu = null;
      cpuFallbackSince = 0;
      clearPendingClaim();
      lastRequestedGpu = { gpu: opt.gpu, ts: Date.now() };
      retryState.needSwitchTarget = false;
      retryState.verifiedDisconnectedTarget = true;
      retryState.attempts += 1;
      retryState.nextAt = Date.now() + nextRetryDelayMs();
      saveRetryState();
      console.info(`[yotsubagpu] switched runtime -> ${opt.gpu} (High-RAM=${cfg.wantHighRam}), polite retry ${retryState.attempts}/${retryState.maxAttempts}`);

      const ready = await waitForConnectOrAutoStart(8000);
      if (ready && ready.btn && retryState.active && !isConnectingUi() && !checkPresent() && !detectLimitDialog()) {
        ready.btn.click();
      }
    } finally {
      retryState.busy = false;
      // Early returns above still need to execute the recovery path.
      if (shouldFallbackDisconnect && retryState.active) {
        await politeDisconnectAndReconnect();
      } else if (shouldDirectConnect && retryState.active && !checkPresent() && !detectLimitDialog()) {
        const ready = await waitForConnectOrAutoStart(6000);
        if (ready && ready.btn && retryState.active && !isConnectingUi() && !checkPresent() && !detectLimitDialog()) {
          retryState.attempts += 1;
          retryState.nextAt = Date.now() + nextRetryDelayMs();
          saveRetryState();
          console.info(`[yotsubagpu] polite retry attempt ${retryState.attempts}/${retryState.maxAttempts} (connect)`);
          ready.btn.click();
        }
      }
      applyTabTitle();
    }
  }

  async function politeUnstickConnecting() {
    retryState.busy = true;
    applyTabTitle();
    const actionStartedAt = Date.now();
    const reloadToRecover = () => {
      // Reloading without a network would land on the browser's error page and lose this script.
      if (!retryState.active || isOffline() || checkPresent() || detectLimitDialog() || isAnyCellRunning()) return;
      if (isUserRecentlyActive() || userIntervenedSince(actionStartedAt)) {
        deferRetryAfterUserIntervention('reload deferred');
        return;
      }
      if (retryState.attempts >= retryState.maxAttempts) {
        stopPoliteRetry('stuck on Connecting after max attempts', true);
        return;
      }
      retryState.attempts += 1;
      retryState.nextAt = Date.now() + 8000;
      saveRetryState();
      console.info(`[yotsubagpu] stuck on Connecting -> reloading tab to recover (${retryState.attempts}/${retryState.maxAttempts})`);
      location.reload();
    };

    try {
      // 1. Look for an explicit Cancel button inside the connect area.
      let clickedCancel = false;
      for (const host of walk(document)) {
        if ((host.tagName === 'COLAB-CONNECT-BUTTON' || host.tagName === 'COLAB-RUNTIME-STATUS') && isNotHidden(host)) {
          const roots = [host, host.shadowRoot].filter(Boolean);
          for (const r of roots) {
            for (const el of walk(r)) {
              if (!visible(el) || !isEnabled(el)) continue;
              const txt = (el.innerText || el.textContent || el.getAttribute('aria-label') || '').trim();
              if (/^(?:cancel|hủy)$/i.test(txt)) {
                (resolveClickable(el) || el).click();
                clickedCancel = true;
                break;
              }
            }
            if (clickedCancel) break;
          }
        }
        if (clickedCancel) break;
      }

      // 2. Otherwise try opening the runtime menu for Cancel / Disconnect.
      if (!clickedCancel) {
        const trigger = findRuntimeMenuTrigger();
        if (!trigger) { reloadToRecover(); return; }
        clickMenuItem(trigger);

        const cancelItem = await waitFor(
          () => findVisibleByText(
            MENU_TAGS,
            /disconnect and delete runtime|cancel|ngắt kết nối và xóa thời gian chạy|hủy/i,
            /^disconnect(?:-and-delete)?-runtime$/i
          ),
          2500
        );
        if (!retryState.active) return;
        if (!cancelItem) { reloadToRecover(); return; }
        ourDisconnectUntil = Date.now() + 20000;
        clickMenuItem(cancelItem);

        const confirmDlg = await waitFor(
          () => findDialogByText(null, DISCONNECT_CONFIRM_DLG_RE),
          1500
        );
        if (confirmDlg) {
          const yesBtn = findDialogButton(confirmDlg, DISCONNECT_CONFIRM_BTN_RE, true);
          if (yesBtn) yesBtn.click();
        }
      }

      // 3. Wait for Connect button to reappear; if still stuck, reload cleanly and resume.
      const btn = await waitFor(() => !isConnectingUi() && findConnectButton(), 6000, 300);
      if (!retryState.active || checkPresent() || detectLimitDialog()) return;
      if (btn && !isConnectingUi()) {
        connectingSince = 0;
        stuckNotified = false;
        activeGpu = null;
        cpuFallbackSince = 0;
        clearPendingClaim();
        retryState.attempts += 1;
        retryState.nextAt = Date.now() + nextRetryDelayMs();
        saveRetryState();
        console.info(`[yotsubagpu] unstuck Connecting -> polite retry ${retryState.attempts}/${retryState.maxAttempts}`);
        btn.click();
      } else {
        reloadToRecover();
      }
    } finally {
      retryState.busy = false;
      applyTabTitle();
    }
  }

  function runPoliteRetryTick(scan, now) {
    if (!retryState.active || retryState.busy || idleBusy) return;
    const { dom, captchaOpen, limitMsg, cellRunning, connectingUi, backendFailure, otherDialogOpen } = scan;

    if (captchaOpen) {
      stopPoliteRetry('human check / CAPTCHA appeared', false);
      return;
    }
    if (limitMsg) {
      stopPoliteRetry(`Colab usage limit reached (${limitMsg})`, true);
      return;
    }
    if (cellRunning) {
      stopPoliteRetry('a cell is currently running', false);
      return;
    }

    const targets = getTargetGpus();
    const curGpu = activeGpu ? activeGpu.gpu : (dom.isGpu ? dom.gpuName : (dom.connected ? 'CPU' : ''));
    const hasDesiredGpu = dom.connected && dom.isGpu && curGpu && curGpu !== 'Unknown GPU'
      && (!targets.length || isTargetGpu(curGpu, targets));

    if (hasDesiredGpu) {
      stopPoliteRetry(`claimed ${curGpu}`, false);
      return;
    }

    // Never fight the user's cursor, keyboard, or an open dialog (Settings, Share, Find, etc.).
    if (isUserRecentlyActive(now) || otherDialogOpen) return;

    // Allocation failure can leave the toolbar stuck on Connecting. Dismiss the
    // CPU fallback prompt before consulting that toolbar; Connect here means CPU.
    if (backendFailure) {
      recordAttempt('nobackend', '', targets.join(', ') || dom.statusGpuName || getRecentRequestedGpu());
      updateHuntMessage('Last result: none available.');
      const cancel = findDialogButton(backendFailure, /^(?:cancel|close|no|dismiss|hủy|đóng|không)$/i);
      if (!cancel) {
        stopPoliteRetry('GPU allocation failed; could not find Cancel in fallback dialog', true);
        return;
      }
      cancel.click();
      connectingSince = 0;
      stuckNotified = false;
      if (targets.length > 1) {
        advanceTargetIndex(targets, dom.statusGpuName || getRecentRequestedGpu());
        retryState.needSwitchTarget = true;
        retryState.verifiedDisconnectedTarget = false;
      }
      retryState.nextAt = now + nextRetryDelayMs();
      saveRetryState();
      return;
    }

    const connecting = !dom.connected && connectingUi;
    const stuckConnecting = connecting && connectingSince > 0 && (now - connectingSince >= STUCK_CONNECTING_MS);
    if ((connecting && !stuckConnecting) || pendingClaim) return;

    if (dom.connected && dom.isGpu && (!curGpu || curGpu === 'Unknown GPU')) {
      // Never kill a connected GPU when its model name is not visible in the toolbar.
      return;
    }

    if (now < retryState.nextAt) return;

    if (retryState.attempts >= retryState.maxAttempts) {
      stopPoliteRetry(
        stuckConnecting ? 'stuck on Connecting after max attempts' : 'reached max attempts without desired GPU',
        true
      );
      return;
    }

    if (stuckConnecting) {
      politeUnstickConnecting();
    } else if (!dom.connected) {
      // Avoid allocating an unwanted runtime when the disconnected badge shows a non-target GPU,
      // when it shows no GPU (e.g. CPU/TPU) and hasn't been verified yet, or when rotating targets.
      const wrongDisconnectedBadge = Boolean(targets.length && dom.statusGpuName && !isTargetGpu(dom.statusGpuName, targets));
      const unverifiedNoGpuBadge = Boolean(
        targets.length && !dom.statusGpuName && dom.sawDisconnectedConnectBtn && !retryState.verifiedDisconnectedTarget
      );
      const wantsRotation = Boolean(retryState.needSwitchTarget && targets.length > 1);
      if ((wrongDisconnectedBadge || unverifiedNoGpuBadge || wantsRotation) && findRuntimeMenuTrigger()) {
        politeSwitchToTargetGpu();
        return;
      }
      const btn = findConnectButton();
      if (!btn) return;
      retryState.needSwitchTarget = false;
      retryState.attempts += 1;
      retryState.nextAt = now + nextRetryDelayMs();
      saveRetryState();
      console.info(`[yotsubagpu] polite retry attempt ${retryState.attempts}/${retryState.maxAttempts} (connect)`);
      btn.click();
    } else if (!dom.isGpu) {
      retryState.verifiedDisconnectedTarget = false;
      // Wait for wall-clock CPU fallback confirmation before switching runtime type back to target GPU.
      const cpuConfirmed = (cpuFallbackSince > 0 && now - cpuFallbackSince >= CPU_FALLBACK_WAIT_MS)
        || (activeGpu && normalizeTargetEntry(activeGpu.gpu) === 'CPU');
      if (!cpuConfirmed) return;
      politeSwitchToTargetGpu();
    } else {
      retryState.verifiedDisconnectedTarget = false;
      // Connected to wrong/downgraded GPU (e.g. T4 instead of L4) -> switch via Change runtime type.
      politeSwitchToTargetGpu();
    }
  }

  // ---------------------------------------------------------------------------
  // Idle auto-disconnect (opt-in per notebook, warns on Discord first)
  // ---------------------------------------------------------------------------
  function idleWarnLeadMs(thresholdMs) {
    return thresholdMs >= 5 * 60 * 1000 ? 2 * 60 * 1000 : 60 * 1000;
  }

  function resetIdleTracking(outcome = 'Auto-off cancelled, the runtime is still on.') {
    const wasWarned = idleWarned;
    idleSince = 0;
    idleWarned = false;
    idleDisconnectAt = 0;
    idleFailedAt = 0;
    settleAutoOffMessage(outcome);
    if (wasWarned) {
      applyTabTitle();
      syncToolbarUi();
    }
  }

  // Write what actually happened into the message that announced the disconnect.
  function settleAutoOffMessage(outcome) {
    if (!autoOffMsg) return false;
    const { handle, title, opts } = autoOffMsg;
    autoOffMsg = null;
    return updateMessage(handle, title, Object.assign({}, opts, { details: [opts.result, outcome].filter(Boolean).join('\n') }));
  }

  function autoOffNote(at) {
    return `Auto-off disconnects the runtime <t:${Math.round(at / 1000)}:R> and deletes files in /content. Move the mouse in the tab to keep it.`;
  }

  function currentGpuLabel(dom) {
    return (activeGpu && activeGpu.gpu) || dom.gpuName || (dom.isGpu ? 'GPU' : 'CPU');
  }

  // "cell 6 (Run counterfactual inference)": position plus the nearest heading above it.
  function describeCell(id) {
    const cells = Array.from(getCells());
    const at = cells.findIndex((c) => c.id === id);
    if (at < 0) return 'a cell';
    for (let i = at; i >= 0; i -= 1) {
      const m = /Text cell:\s*(\S.*)/.exec((cells[i].getAttribute && cells[i].getAttribute('aria-label')) || '');
      if (m) return `cell ${at + 1} (${m[1].trim().slice(0, 60)})`;
    }
    return `cell ${at + 1}`;
  }

  function trackRun(scan, now) {
    const { dom, cellRunning, connectingUi, activeCells, errorCells } = scan;
    if (!dom.connected) {
      if (!connectingUi) {
        run = null;
        ranSinceConnect = false;
      }
      return;
    }
    if (cellRunning) {
      if (!run) run = { startedAt: now, cells: new Set(), errorsBefore: new Set(errorCells) };
      run.lastAt = now;
      run.endedAt = 0;
      for (const id of activeCells) run.cells.add(id);
      ranSinceConnect = true;
      return;
    }
    if (!run) return;
    if (!run.endedAt) {
      run.endedAt = now;
      return;
    }
    if (now - run.endedAt < RUN_SETTLE_MS) return;
    const done = run;
    run = null;
    lastCellRunningAt = 0; // a disconnect from here on is not "mid-run"
    onRunFinished(done, errorCells.filter((id) => done.cells.has(id) || !done.errorsBefore.has(id)), dom, now);
  }

  function onRunFinished(done, failed, dom, now) {
    const ms = done.endedAt - done.startedAt;
    // Someone working in the tab can see the result; only tell people who walked away.
    if (ms < RUN_NOTIFY_MIN_MS || now - lastHumanActivityAt < AWAY_MS) return;
    const cfg = getNotebookConfig();
    const title = failed.length ? `❌ Failed after ${fmtTook(ms)}` : `✅ Finished in ${fmtTook(ms)}`;
    const opts = {
      color: failed.length ? NOTIFY_COLORS.red : NOTIFY_COLORS.green,
      gpu: currentGpuLabel(dom),
      result: failed.length ? `Error in ${describeCell(failed[0])}.` : '',
    };
    // For short waits this message is also the disconnect warning, so one event stays one message.
    const waitMs = cfg.idleDisconnectMin * 60000;
    const announce = waitMs > 0 && waitMs <= 5 * 60000 && !retryState.active;
    if (announce) {
      idleSince = now;
      idleWarned = true;
      idleDisconnectAt = now + waitMs;
    }
    const details = [opts.result, announce ? autoOffNote(idleDisconnectAt) : ''].filter(Boolean).join('\n');
    const handle = notify(title, Object.assign({ track: announce }, opts, { details }));
    if (announce) autoOffMsg = { handle, title, opts };
  }

  function checkPermissionDialog(scan, now) {
    if (!scan.permissionOpen) {
      permissionSince = 0;
      permissionNotified = false;
      return;
    }
    if (!permissionSince) permissionSince = now;
    if (permissionNotified || now - permissionSince < PERMISSION_WAIT_MS || now - lastHumanActivityAt < PERMISSION_WAIT_MS) return;
    permissionNotified = true;
    notify('🔐 Waiting for your permission', {
      color: NOTIFY_COLORS.yellow,
      details: 'The notebook is paused on a Google access request. Open it to allow or decline.',
    });
  }

  function setAutoOff(minutes) {
    saveNotebookConfig(minutes > 0 ? { idleDisconnectMin: minutes, autoOffMin: minutes } : { idleDisconnectMin: 0 });
    resetIdleTracking();
    showToast(minutes > 0 ? `Auto-off on: disconnects ${minutes} min after a run finishes` : 'Auto-off is off');
  }

  function toggleAutoOff() {
    closeMenu();
    const cfg = getNotebookConfig();
    setAutoOff(cfg.idleDisconnectMin > 0 ? 0 : cfg.autoOffMin);
  }

  function recordHumanActivity(now, isDiscreteInput) {
    lastHumanActivityAt = now;
    if (isDiscreteInput) lastHumanInputAt = now;
    if (idleSince > 0) {
      if (idleWarned) console.info('[yotsubagpu] idle auto-disconnect cancelled by user activity');
      resetIdleTracking();
    }
  }

  function onHumanActivity(ev) {
    if (!ev || !ev.isTrusted) return;
    recordHumanActivity(Date.now(), true);
  }

  function onHumanPointerMove(ev) {
    if (!ev || !ev.isTrusted) return;
    const now = Date.now();
    if (now - lastMoveTrackAt < MOVE_THROTTLE_MS) return;
    lastMoveTrackAt = now;
    recordHumanActivity(now, false);
  }

  async function runIdleAutoDisconnect(dom) {
    idleBusy = true;
    const gpuLabel = currentGpuLabel(dom);
    try {
      // Final safety re-check right before disconnecting.
      if (isAnyCellRunning() || checkPresent() || retryState.active || isUserRecentlyActive() || !detectDomRuntime().connected) {
        resetIdleTracking();
        return;
      }
      const res = await disconnectRuntimeOnly();
      if (res.ok) {
        if (!settleAutoOffMessage('Auto-off disconnected the runtime.')) {
          notify('🔌 Auto-off disconnected the runtime', { silent: true, color: NOTIFY_COLORS.gray, gpu: gpuLabel });
        }
        resetIdleTracking();
      } else {
        idleFailedAt = Date.now();
        autoOffMsg = null;
        notify('⚠️ Auto-off failed, the runtime is still on', {
          color: NOTIFY_COLORS.orange,
          details: `Disconnect it yourself to stop using compute units. Reason: ${res.reason}.`,
          gpu: gpuLabel,
        });
      }
    } finally {
      idleBusy = false;
    }
  }

  function checkIdleAutoDisconnect(dom, now, cellRunning, captchaOpen) {
    const cfg = getNotebookConfig();
    if (!cfg.idleDisconnectMin || !dom.connected || retryState.active || cellRunning || captchaOpen || idleBusy) {
      if (!idleBusy && (!dom.connected || retryState.active || cellRunning)) {
        resetIdleTracking(!dom.connected ? 'The runtime was disconnected.' : cellRunning ? 'Auto-off cancelled, a new run started.' : undefined);
      }
      return;
    }
    // Back off after a failed disconnect attempt until user interacts or 10 min pass.
    if (idleFailedAt && now - idleFailedAt < 10 * 60 * 1000) return;

    if (!idleSince) {
      idleSince = now;
      idleWarned = false;
      return;
    }

    const waitMin = ranSinceConnect ? cfg.idleDisconnectMin : Math.max(cfg.idleDisconnectMin, AUTO_OFF_NO_RUN_MIN);
    const thresholdMs = waitMin * 60 * 1000;
    const leadMs = idleWarnLeadMs(thresholdMs);
    const elapsedMs = now - idleSince;

    if (!idleWarned && elapsedMs >= thresholdMs - leadMs) {
      idleWarned = true;
      // Guarantee the user always gets the full warning lead time even after tab sleep/throttling.
      idleDisconnectAt = Math.max(idleSince + thresholdMs, now + leadMs);
      const remMin = Math.max(1, Math.round((idleDisconnectAt - now) / 60000));
      const title = `⏳ Auto-off in ${remMin} min`;
      const opts = { color: NOTIFY_COLORS.yellow, gpu: currentGpuLabel(dom) };
      const handle = notify(title, Object.assign({ track: true }, opts, { details: autoOffNote(idleDisconnectAt) }));
      autoOffMsg = { handle, title: '⏳ Auto-off', opts };
      syncToolbarUi();
      return;
    }

    if (idleWarned && idleDisconnectAt > 0 && now >= idleDisconnectAt) {
      runIdleAutoDisconnect(dom);
    }
  }

  // ---------------------------------------------------------------------------
  // Main loop
  // ---------------------------------------------------------------------------
  function resumeAfterOffline(now) {
    wasOffline = false;
    connectingSince = 0;
    if (lastCellRunningAt) lastCellRunningAt = now; // still report a runtime that died while offline
    if (retryState.active) {
      retryState.nextAt = Math.max(retryState.nextAt, now + ONLINE_SETTLE_MS);
      saveRetryState();
    }
    // Someone who was offline may have missed the warning, so warn again before disconnecting.
    resetIdleTracking();
  }

  function tick() {
    if (!document.body) return;
    const now = Date.now();
    if (isOffline()) {
      // Nothing can be claimed, disconnected or reported now, so do not spend tries or start timers.
      wasOffline = true;
      applyTabTitle(now);
      return;
    }
    if (wasOffline) resumeAfterOffline(now);
    let titleUpdated = false;
    try {
      const scan = scanPageState();
      const { captchaOpen, dom, cellRunning, connectingUi } = scan;

      // 1. Human check / reCAPTCHA notification (always stops polite retry immediately)
      if (captchaOpen) {
        if (retryState.active) stopPoliteRetry('human check / CAPTCHA appeared', false);
        if (!shownSince) shownSince = now;
        if (!lastSent || now - lastSent >= Math.min(60 * 60 * 1000, REPEAT_MS * 2 ** (captchaReminders - 1))) {
          lastSent = now;
          captchaReminders += 1;
          const mins = Math.round((now - shownSince) / 60000);
          notify('🟡 Human check waiting', {
            color: NOTIFY_COLORS.yellow,
            details: `${mins ? `Open for ${mins} min. ` : ''}Colab wants to know you are still there. Open the notebook to answer.`,
          });
        }
      } else if (shownSince) {
        shownSince = 0;
        lastSent = 0;
        captchaReminders = 0;
      }

      // 2. Resolve any deferred claim waiting for GPU model text, plus DOM state transitions
      if (pendingClaim) resolvePendingClaim(dom);

      if (dom.connected) {
        connectingSince = 0;
        stuckNotified = false;
        if (cellRunning) lastCellRunningAt = now;

        if (dom.isGpu) {
          cpuFallbackSince = 0;
          if (dom.hasHighRamAttr) {
            const cfg = getNotebookConfig();
            if (!cfg.wantHighRam) saveNotebookConfig({ wantHighRam: true });
          }
          onGpuClaimed(dom.gpuName);
        } else if (!activeGpu) {
          const wantsGpu = getTargetGpus().length > 0 || retryState.active || Boolean(getRecentRequestedGpu());
          if (wantsGpu) {
            if (!cpuFallbackSince) cpuFallbackSince = now;
            if (now - cpuFallbackSince >= CPU_FALLBACK_WAIT_MS) {
              onGpuClaimed('CPU', getRecentRequestedGpu());
            }
          }
        }
      } else {
        cpuFallbackSince = 0;
        sawDisconnected = true;

        // Alert if runtime died unexpectedly right after a cell was running (and we did not initiate it).
        if (!connectingUi && !retryState.active && lastCellRunningAt > 0
            && (now - lastCellRunningAt <= MID_RUN_WINDOW_MS) && now > ourDisconnectUntil) {
          lastCellRunningAt = 0;
          notify('🔴 Runtime lost during a run', {
            color: NOTIFY_COLORS.red,
            details: `${run ? `It had been running for ${fmtTook(now - run.startedAt)}. ` : ''}Open the notebook to reconnect and check what was saved.`,
          });
        } else if (lastCellRunningAt > 0 && now - lastCellRunningAt > MID_RUN_WINDOW_MS) {
          lastCellRunningAt = 0;
        }

        // Detect Colab frontend hanging indefinitely on "Connecting..."
        if (connectingUi) {
          if (!connectingSince) connectingSince = now;
          if (!stuckNotified && !retryState.active && now - connectingSince >= STUCK_CONNECTING_MS) {
            stuckNotified = true;
            const secs = Math.round((now - connectingSince) / 1000);
            notify(`⚠️ Stuck on Connecting for ${secs}s`, {
              color: NOTIFY_COLORS.orange,
              details: 'Reload the tab, or cancel and connect again.',
            });
          }
        } else {
          connectingSince = 0;
          stuckNotified = false;
        }

        // Remember requested GPU & High-RAM badge from the disconnected Connect button.
        if (dom.statusGpuName) {
          lastRequestedGpu = { gpu: dom.statusGpuName, ts: now };
        }
        if (dom.sawDisconnectedConnectBtn) {
          const cfg = getNotebookConfig();
          if (!cfg.highRamPinned && cfg.wantHighRam !== dom.hasHighRamAttr) {
            saveNotebookConfig({ wantHighRam: dom.hasHighRamAttr });
          }
        }

        if (activeGpu) {
          activeGpu = null;
          clearPendingClaim();
        }
      }

      trackRun(scan, now);
      checkPermissionDialog(scan, now);

      // 3. Optional per-tab polite GPU retry (OFF by default)
      runPoliteRetryTick(scan, now);

      // 4. Optional per-notebook idle auto-disconnect (OFF by default)
      checkIdleAutoDisconnect(dom, now, cellRunning, captchaOpen);

      // 5. Live tab title indicator (zero DOM footprint)
      updateTabTitle(dom, now, connectingUi, isUserRecentlyActive(now) || scan.otherDialogOpen);
      titleUpdated = true;
    } catch (err) {
      console.warn('[yotsubagpu] tick error:', err);
    } finally {
      if (!titleUpdated) {
        ensureTitleObserver();
        applyTabTitle(now);
      }
    }
  }

  document.addEventListener('pointerdown', (e) => {
    if (openMenuName && e.target !== toolbarUi.host) closeMenu(); // clicks inside are retargeted to the host
  }, true);
  document.addEventListener('keydown', onHumanActivity, true);
  document.addEventListener('pointerdown', onHumanActivity, true);
  document.addEventListener('pointermove', onHumanPointerMove, { capture: true, passive: true });
  document.addEventListener('wheel', onHumanPointerMove, { capture: true, passive: true });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') tick();
  });
  ensureTitleObserver();
  restoreRetryState();
  syncToolbarUi();
  setInterval(syncToolbarUi, TOOLBAR_SYNC_MS);
  setInterval(tick, 5000);
})();
