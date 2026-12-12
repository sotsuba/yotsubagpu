'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const assert = require('assert');
const { test } = require('node:test');

const SCRIPT_PATH = path.join(__dirname, '..', 'yotsubagpu.user.js');
const CODE = fs.readFileSync(SCRIPT_PATH, 'utf8');

function makeEl(tag, opts = {}) {
  const attrs = Object.assign({}, opts.attrs || {});
  const classSet = new Set(opts.classes || []);
  const el = {
    tagName: tag.toUpperCase(),
    id: opts.id || '',
    classList: { contains(c) { return classSet.has(c); } },
    disabled: Boolean(opts.disabled),
    selected: Boolean(opts.selected),
    checked: Boolean(opts.checked),
    src: opts.src || '',
    children: opts.children || [],
    childNodes: opts.text ? [{ nodeType: 3, nodeValue: opts.text }] : [],
    shadowRoot: opts.shadowRoot || null,
    parentElement: null,
    _rootNode: null,
    open: opts.open,
    type: opts.type || attrs.type || '',
    clicked: 0,
    onClick: opts.onClick || null,
    onEvent: opts.onEvent || null,
    getAttribute(k) { return k in attrs ? attrs[k] : null; },
    setAttribute(k, v) { attrs[k] = String(v); },
    getRootNode() {
      let cur = this;
      while (cur.parentElement) cur = cur.parentElement;
      return cur._rootNode || null;
    },
    getBoundingClientRect() { return opts.rect || { width: 100, height: 32 }; },
    click() {
      this.clicked += 1;
      if (this.onClick) this.onClick(this);
    },
    dispatchEvent(ev) {
      if (this.onEvent) this.onEvent(ev, this);
      return true;
    },
    get textContent() {
      let s = this.childNodes.map((n) => n.nodeValue).join(' ');
      for (const c of this.children) s += ' ' + c.textContent;
      return s.trim();
    },
    get innerText() { return this.textContent; },
    querySelectorAll(sel) {
      if (sel !== '*') return [];
      const out = [];
      const rec = (list) => {
        for (const c of list) {
          out.push(c);
          rec(c.children || []);
        }
      };
      rec(this.children);
      return out;
    },
    querySelector(sel) {
      if (!sel.startsWith('#')) return null;
      const targetId = sel.slice(1);
      for (const c of this.querySelectorAll('*')) {
        if (c.id === targetId) return c;
      }
      return null;
    },
  };
  for (const c of el.children) c.parentElement = el;
  if (el.shadowRoot) {
    el.shadowRoot.host = el;
    for (const c of el.shadowRoot.children || []) c._rootNode = el.shadowRoot;
  }
  return el;
}

function makeShadow(children) {
  const sr = {
    host: null,
    children,
    querySelectorAll(sel) {
      if (sel !== '*') return [];
      const out = [];
      const rec = (list) => {
        for (const c of list) {
          out.push(c);
          rec(c.children || []);
        }
      };
      rec(this.children);
      return out;
    },
  };
  for (const c of children) c._rootNode = sr;
  return sr;
}

function createHarness({ bodyChildren = [], storeInit = {}, sessionInit = {}, startTime = 1_700_000_000_000, href = 'https://colab.research.google.com/drive/test123' } = {}) {
  let now = startTime;
  const menus = {};
  const alerts = [];
  const webhooks = [];
  const webhookReqs = [];
  const listeners = {};
  const store = Object.assign({ webhook: 'https://discord.com/api/webhooks/test/abc', mention: '<@123>' }, storeInit);
  const session = Object.assign({}, sessionInit);
  let promptReply = null;
  let tickFn = null;
  let uiFn = null;
  let webhookReply = null;
  let reloaded = 0;

  const body = makeEl('BODY', { children: bodyChildren });
  const observers = [];

  class FakeMutationObserver {
    constructor(cb) {
      this.cb = cb;
      this.target = null;
      this.records = [];
      observers.push(this);
    }
    observe(target) { this.target = target; }
    disconnect() { this.target = null; this.records = []; }
    takeRecords() {
      const out = this.records;
      this.records = [];
      return out;
    }
  }

  function notifyObservers(target, record = { target }) {
    for (const obs of observers) {
      if (obs.target === target) {
        obs.records.push(record);
      }
    }
    for (const obs of observers) {
      if (obs.target === target && obs.records.length) {
        const batch = obs.takeRecords();
        obs.cb(batch, obs);
      }
    }
  }

  let titleEl = makeEl('TITLE', { text: 'emb_probe_v2.ipynb - Colab' });
  titleEl.isConnected = true;
  const head = makeEl('HEAD', { children: [titleEl] });
  head.isConnected = true;
  let docTitle = 'emb_probe_v2.ipynb - Colab';
  let visibilityState = 'visible';

  function FakeDate(...args) {
    if (args.length === 0) return new Date(now);
    return new Date(...args);
  }
  FakeDate.now = () => now;
  FakeDate.parse = Date.parse;
  FakeDate.UTC = Date.UTC;

  const doc = {
    get title() { return docTitle; },
    set title(v) {
      docTitle = String(v);
      if (titleEl) {
        titleEl.childNodes = [{ nodeType: 3, nodeValue: docTitle }];
        notifyObservers(titleEl);
      }
    },
    get visibilityState() { return visibilityState; },
    head,
    body,
    querySelector(sel) {
      if (sel === 'title') return titleEl;
      return null;
    },
    querySelectorAll(sel) { return body.querySelectorAll(sel); },
    getElementById(id) { return body.querySelector(`#${id}`); },
    addEventListener(type, fn) {
      listeners[type] = listeners[type] || [];
      listeners[type].push(fn);
    },
  };

  class FakeMouseEvent {
    constructor(type, init = {}) {
      // Simulate Tampermonkey/Violentmonkey sandbox: passing `view: window` (the sandbox proxy)
      // fails WebIDL conversion to a native Window with a TypeError.
      if (init && 'view' in init && init.view === sandbox) {
        throw new TypeError("Failed to construct 'MouseEvent': Failed to read the 'view' property from 'UIEventInit': Failed to convert value to 'Window'.");
      }
      this.type = type;
      Object.assign(this, init);
    }
  }

  const desktop = [];
  const navigator = { onLine: true };
  let focused = 0;
  const sandbox = {
    Node: { TEXT_NODE: 3 },
    MutationObserver: FakeMutationObserver,
    MouseEvent: FakeMouseEvent,
    PointerEvent: FakeMouseEvent,
    console: { info() {}, warn() {}, log() {} },
    Date: FakeDate,
    Math, JSON, Number, String, Boolean, Set, RegExp, Object, Array, Promise,
    location: {
      href,
      pathname: '/drive/test123',
      reload() { reloaded += 1; },
    },
    document: doc,
    getComputedStyle() { return { display: 'block', visibility: 'visible' }; },
    sessionStorage: {
      getItem(k) { return k in session ? session[k] : null; },
      setItem(k, v) { session[k] = String(v); },
      removeItem(k) { delete session[k]; },
    },
    navigator,
    GM_notification(n) { desktop.push(n); },
    focus() { focused += 1; },
    GM_registerMenuCommand(name, fn) { menus[name] = fn; },
    GM_getValue(k, d) { return k in store ? store[k] : d; },
    GM_setValue(k, v) { store[k] = v; },
    GM_xmlhttpRequest(req) {
      webhookReqs.push(req);
      webhooks.push(JSON.parse(req.data));
      if (webhookReply && req.onload) req.onload(webhookReply(req));
    },
    prompt() { return promptReply; },
    alert(m) { alerts.push(m); },
    confirm() { return true; },
    DataTransfer: class {
      constructor() { this.store = {}; }
      setData(t, v) { this.store[t] = String(v); }
      getData(t) { return this.store[t] || ''; }
      get types() { return Object.keys(this.store); }
    },
    ClipboardEvent: class {
      constructor(type, init = {}) { this.type = type; Object.assign(this, init); }
    },
    setInterval(fn, ms) {
      if (ms === 1000) uiFn = fn;
      else tickFn = fn;
      return 1;
    },
    // Fast-forward async UI waits in tests while advancing FakeDate so waitFor deadlines expire naturally.
    setTimeout(fn, ms) {
      const delay = ms || 0;
      return setTimeout(() => {
        now += delay;
        fn();
      }, Math.min(delay, 5));
    },
    clearTimeout(id) { clearTimeout(id); },
  };
  sandbox.window = sandbox;
  sandbox.top = sandbox;
  sandbox.self = sandbox;

  vm.runInNewContext(CODE, sandbox);

  return {
    body,
    document: sandbox.document,
    menus,
    alerts,
    webhooks,
    webhookReqs,
    desktop,
    navigator,
    get focused() { return focused; },
    store,
    session,
    get reloaded() { return reloaded; },
    setBody(children) {
      body.children = children;
      for (const c of children) c.parentElement = body;
    },
    setWebhookReply(fn) { webhookReply = fn; },
    setPrompt(v) { promptReply = v; },
    setVisibility(state) {
      visibilityState = state;
      for (const fn of (listeners.visibilitychange || [])) fn({});
    },
    replaceTitleElement(nextTitle) {
      if (titleEl) titleEl.isConnected = false;
      titleEl = makeEl('TITLE', { text: nextTitle });
      titleEl.isConnected = true;
      head.children = [titleEl];
      docTitle = nextTitle;
      notifyObservers(head);
    },
    advance(ms) { now += ms; },
    tick() { tickFn(); },
    syncUi() { uiFn(); },
    dispatch(type, ev) {
      for (const fn of (listeners[type] || [])) fn(ev);
    },
  };
}

function flushAsync(ms = 120) {
  return new Promise((r) => setTimeout(r, ms));
}

// Give the harness a fake Colab toolbar and let the script mount its two buttons into it.
function mountToolbar(h) {
  const toolbar = {
    kids: [],
    insertBefore(n, ref) {
      const at = this.kids.indexOf(ref);
      this.kids.splice(at, 0, n);
      n.parentElement = this;
    },
  };
  const connect = { parentElement: toolbar };
  toolbar.kids.push(connect);
  const realQs = h.document.querySelector.bind(h.document);
  h.document.querySelector = (sel) => (sel === 'colab-connect-button' ? connect : realQs(sel));
  h.document.createElement = fakeNode;
  h.document.createElementNS = (ns, tag) => fakeNode(tag);
  h.document.createTextNode = (text) => ({ text });
  h.syncUi();
  const host = toolbar.kids[0];
  const [, retry, off, nbBtn, menu, toast] = host.shadow.kids;
  return {
    toolbar, connect, host, nbBtn, menu, toast,
    retryBtn: retry.kids[0], retryMore: retry.kids[1], label: retry.kids[0].kids[1],
    offBtn: off.kids[0], offMore: off.kids[1], offLabel: off.kids[0].kids[1],
    pick(text) { menu.find((n) => n.tagName === 'BUTTON' && n.text === text).listeners.click(); },
  };
}

// Same shape as live Colab: the label always says "Run cell"; only the inner class tells the state.
function runButton(state, cell = null) {
  const btn = makeEl('COLAB-RUN-BUTTON', {
    shadowRoot: makeShadow([makeEl('DIV', {
      classes: ['cell-execution', state].filter(Boolean),
      children: [makeEl('BUTTON', { id: 'run-button', attrs: { 'aria-label': 'Run cell' } })],
    })]),
  });
  btn.closest = () => cell;
  return btn;
}

const CONNECTED_L4 = () => [
  makeEl('COLAB-RUNTIME-STATUS', { text: 'L4 (Python 3)' }),
  makeEl('COLAB-USAGE-DISPLAY', { text: 'RAM GPU RAM Disk' }),
];

// Discord assigns an id to POSTs sent with wait=true; edits then PATCH that message.
const discordReply = (req) => ({ status: 200, responseText: /wait=true/.test(req.url) ? '{"id":"777"}' : '' });

function autoOffHarness(min) {
  const h = createHarness({
    bodyChildren: CONNECTED_L4(),
    storeInit: { notebookConfigs: { '/drive/test123': { targetGpus: 'L4', idleDisconnectMin: min } } },
  });
  h.setWebhookReply(discordReply);
  return h;
}

test('disconnected Connect L4 High-RAM finds inner button and remembers wantHighRam', () => {
  const innerBtn = makeEl('BUTTON', { id: 'button' });
  const mdTextBtn = makeEl('MD-TEXT-BUTTON', {
    id: 'button',
    attrs: { 'data-aria-disabled': 'false' },
    shadowRoot: makeShadow([innerBtn]),
    children: [makeEl('SPAN', { text: 'Connect to a new runtime ' })],
  });
  const toolbarBtn = makeEl('COLAB-TOOLBAR-BUTTON', {
    id: 'connect',
    shadowRoot: makeShadow([mdTextBtn]),
    children: [
      makeEl('DIV', {
        children: [
          makeEl('DIV', { text: 'Connect' }),
          makeEl('DIV', {
            children: [
              makeEl('DIV', { text: 'L4' }),
              makeEl('DIV', { text: 'High-RAM' }),
            ],
          }),
        ],
      }),
    ],
  });
  const connectHost = makeEl('COLAB-CONNECT-BUTTON', { shadowRoot: makeShadow([toolbarBtn]) });

  const h = createHarness({
    bodyChildren: [connectHost],
    sessionInit: {
      colab_notify_tab_retry_state: JSON.stringify({
        attempts: 0, maxAttempts: 5, baseMs: 60000, nextAt: 1_700_000_000_000 - 1000, savedAt: 1_700_000_000_000,
      }),
    },
  });

  h.menus['Check detected GPU status']();
  assert.match(h.alerts[0], /DOM: connected=false, isGpu=false, gpu=none/);
  assert.match(h.alerts[0], /UI: connecting=false, connectBtn=found/);

  h.tick();
  assert.strictEqual(innerBtn.clicked, 1, 'should click inner <button> inside Connect L4 High-RAM');
  assert.strictEqual(h.store.notebookConfigs['/drive/test123'].wantHighRam, true);
  assert.match(h.document.title, /^\[Retry 1\/5 • \d+s\] emb_probe_v2\.ipynb - Colab$/);
});

test('connected RAM Disk never returns a connect button', () => {
  const connBtn = makeEl('COLAB-TOOLBAR-BUTTON', { id: 'connect', children: [makeEl('DIV', { text: 'Connected RAM Disk' })] });
  const connHost = makeEl('COLAB-CONNECT-BUTTON', { shadowRoot: makeShadow([connBtn]) });
  const h = createHarness({ bodyChildren: [connHost] });

  h.menus['Check detected GPU status']();
  assert.match(h.alerts[0], /DOM: connected=true, isGpu=false, gpu=none/);
  assert.match(h.alerts[0], /UI: connecting=false, connectBtn=none/);
});

test('wrong GPU (T4 when target is L4) recovers via Change runtime type and re-enables High-RAM', async () => {
  let stage = 't4_connected';
  let highRamToggled = false;
  let l4Selected = false;
  let saveClicked = false;
  let reconnectClicked = false;

  const h = createHarness({
    storeInit: {
      notebookConfigs: {
        '/drive/test123': { targetGpus: 'L4', intervalSec: 60, maxAttempts: 5, wantHighRam: true, idleDisconnectMin: 0 },
      },
    },
    sessionInit: {
      colab_notify_tab_retry_state: JSON.stringify({
        attempts: 0, maxAttempts: 5, baseMs: 60000, nextAt: 1_700_000_000_000 - 1000, savedAt: 1_700_000_000_000,
      }),
    },
  });

  function renderDom() {
    if (stage === 'disconnected') {
      const innerBtn = makeEl('BUTTON', {
        id: 'button',
        onClick() { reconnectClicked = true; },
      });
      const tb = makeEl('COLAB-TOOLBAR-BUTTON', {
        id: 'connect',
        shadowRoot: makeShadow([makeEl('MD-TEXT-BUTTON', { shadowRoot: makeShadow([innerBtn]) })]),
        children: [makeEl('DIV', { text: 'Connect L4 High-RAM' })],
      });
      h.setBody([makeEl('COLAB-CONNECT-BUTTON', { shadowRoot: makeShadow([tb]) })]);
      return;
    }

    const menuTrigger = makeEl('MD-TEXT-BUTTON', {
      id: 'runtime-options',
      text: 'T4 (Python 3)',
      onClick() {
        stage = 'menu_open';
        renderDom();
      },
    });
    const statusHost = makeEl('COLAB-RUNTIME-STATUS', { shadowRoot: makeShadow([menuTrigger]) });
    const usageHost = makeEl('COLAB-USAGE-DISPLAY', { text: 'RAM GPU RAM Disk' });
    const children = [statusHost, usageHost];

    if (stage === 'menu_open') {
      children.push(makeEl('MD-MENU-ITEM', {
        text: 'Change runtime type',
        onClick() {
          stage = 'dialog_open';
          renderDom();
        },
      }));
    }

    if (stage === 'dialog_open') {
      const saveBtn = makeEl('MD-FILLED-BUTTON', {
        text: 'Save',
        disabled: !l4Selected,
        onClick() {
          saveClicked = true;
          stage = 'disconnected';
          renderDom();
        },
      });
      const l4Label = makeEl('LABEL', {
        text: 'L4 GPU',
        onClick() {
          l4Selected = true;
          saveBtn.disabled = false;
        },
      });
      const highRamSwitch = makeEl('MD-SWITCH', {
        attrs: { 'aria-label': 'High-RAM' },
        selected: highRamToggled,
        onClick(self) {
          highRamToggled = true;
          self.selected = true;
        },
      });
      children.push(makeEl('MD-DIALOG', {
        children: [
          makeEl('DIV', { text: 'Change runtime type Hardware accelerator' }),
          l4Label,
          highRamSwitch,
          saveBtn,
        ],
      }));
    }

    h.setBody(children);
  }

  renderDom();
  // First tick detects T4 (wrong GPU) and pushes nextAt forward via onGpuClaimed; advance past nextAt.
  h.tick();
  assert.strictEqual(h.webhooks.length, 1);
  assert.strictEqual(h.webhooks[0].content, '🔎 Looking for L4 · emb_probe_v2');
  assert.strictEqual(h.webhooks[0].embeds[0].description, '0 of 5 tries. Last result: T4.');
  // Title prefix must NOT leak into Discord notebook name!
  assert.doesNotMatch(h.webhooks[0].content, /\[Retry/);

  h.advance(180_000);
  h.tick();
  await flushAsync(200);

  assert.strictEqual(l4Selected, true, 'should select L4 in Change runtime type');
  assert.strictEqual(highRamToggled, true, 'should re-enable High-RAM toggle');
  assert.strictEqual(saveClicked, true, 'should click Save');
  assert.strictEqual(reconnectClicked, true, 'should click Connect after switching runtime type');
});

test('wall-clock CPU fallback triggers after 10s in a single background tick', () => {
  const connHost = makeEl('COLAB-CONNECT-BUTTON', {
    shadowRoot: makeShadow([makeEl('COLAB-TOOLBAR-BUTTON', { id: 'connect', text: 'Connected RAM Disk' })]),
  });
  const h = createHarness({
    bodyChildren: [connHost],
    storeInit: {
      notebookConfigs: {
        '/drive/test123': { targetGpus: 'L4', intervalSec: 60, maxAttempts: 5, wantHighRam: false, idleDisconnectMin: 0 },
      },
    },
  });

  h.tick();
  assert.strictEqual(h.webhooks.length, 0, 'should wait 10s before confirming CPU fallback');
  h.advance(11_000);
  h.tick();
  assert.strictEqual(h.webhooks.length, 1);
  assert.match(h.webhooks[0].content, /^🟠 Got CPU, wanted L4 · emb_probe_v2/);
});

test('idle auto-disconnect warns on Discord first, cancels on human activity, and disconnects when idle', async () => {
  let disconnected = false;
  let menuOpen = false;

  const h = createHarness({
    storeInit: {
      notebookConfigs: {
        '/drive/test123': { targetGpus: 'L4', intervalSec: 60, maxAttempts: 5, wantHighRam: false, idleDisconnectMin: 10 },
      },
    },
  });

  function renderDom() {
    if (disconnected) {
      h.setBody([makeEl('COLAB-CONNECT-BUTTON', { text: 'Connect L4' })]);
      return;
    }
    const trigger = makeEl('MD-TEXT-BUTTON', {
      id: 'runtime-options',
      text: 'L4 (Python 3)',
      onClick() {
        menuOpen = true;
        renderDom();
      },
    });
    const children = [
      makeEl('COLAB-RUNTIME-STATUS', { shadowRoot: makeShadow([trigger]) }),
      makeEl('COLAB-USAGE-DISPLAY', { text: 'RAM GPU RAM Disk' }),
    ];
    if (menuOpen) {
      children.push(makeEl('MD-MENU-ITEM', {
        text: 'Disconnect and delete runtime',
        onClick() {
          disconnected = true;
          menuOpen = false;
          renderDom();
        },
      }));
    }
    h.setBody(children);
  }

  renderDom();

  // t=0: L4 claimed; a short run ends while the user watches, then idle starts
  h.setBody([...h.body.children, runButton('running')]);
  h.tick();
  h.dispatch('keydown', { isTrusted: true });
  renderDom();
  h.tick();
  assert.strictEqual(h.webhooks.length, 1);
  assert.match(h.webhooks[0].content, /^🟢 L4 ready · emb_probe_v2/);

  // t=8m: pre-warning sent (2 min before 10m threshold) + tab title shows countdown
  h.advance(8 * 60_000);
  h.tick();
  assert.strictEqual(h.webhooks.length, 2);
  assert.match(h.webhooks[1].content, /^⏳ Auto-off in 2 min/);
  assert.match(h.document.title, /^\[Auto-off in 2m\] emb_probe_v2\.ipynb - Colab$/);

  // Human keypress cancels pending idle disconnect and clears title prefix!
  h.dispatch('keydown', { isTrusted: true });
  h.tick();
  assert.strictEqual(h.document.title, 'emb_probe_v2.ipynb - Colab');

  // Now simulate tab sleeping 12m past threshold -> must STILL warn first and give full 2m grace window!
  h.advance(12 * 60_000);
  h.tick();
  assert.strictEqual(h.webhooks.length, 3);
  assert.match(h.webhooks[2].content, /^⏳ Auto-off in 2 min/);
  assert.strictEqual(disconnected, false, 'must NOT disconnect without giving lead time after warning');

  // 1 min later -> still not disconnected
  h.advance(60_000);
  h.tick();
  assert.strictEqual(disconnected, false);

  // 2 min after warning -> disconnects and notifies Discord (and does NOT fire false mid-run crash alert!)
  h.advance(65_000);
  h.tick();
  await flushAsync(150);

  assert.strictEqual(disconnected, true, 'should disconnect idle runtime after grace window');
  assert.strictEqual(h.webhooks.length, 4);
  assert.match(h.webhooks[3].content, /^🔌 Auto-off disconnected the runtime/);
  assert.doesNotMatch(h.webhooks[3].content, /during a run/);
});

test('unexpected disconnect while a cell was running triggers mid-run alert', () => {
  const stopBtn = makeEl('BUTTON', { attrs: { 'aria-label': 'Interrupt execution' } });
  const usageHost = makeEl('COLAB-USAGE-DISPLAY', { text: 'RAM GPU RAM Disk' });
  const statusHost = makeEl('COLAB-RUNTIME-STATUS', { text: 'L4 (Python 3)' });

  const h = createHarness({ bodyChildren: [statusHost, usageHost, stopBtn] });
  h.tick(); // running + L4 claimed
  assert.strictEqual(h.webhooks.length, 1);

  // 5s later, runtime suddenly vanishes
  h.advance(5_000);
  h.setBody([makeEl('COLAB-CONNECT-BUTTON', { text: 'Connect L4' })]);
  h.tick();

  assert.strictEqual(h.webhooks.length, 2);
  assert.match(h.webhooks[1].content, /^🔴 Runtime lost during a run/);
});

test('GPU allocation failure cancels CPU fallback despite Connecting toolbar and retries after backoff', () => {
  const connect = makeEl('BUTTON', { text: 'Connect' });
  const toolbar = makeEl('COLAB-CONNECT-BUTTON', { children: [connect] });
  const cpuConnect = makeEl('MD-FILLED-BUTTON', { text: 'Connect' });
  let h;
  const cancel = makeEl('MD-TEXT-BUTTON', {
    text: 'Cancel',
    onClick() { h.setBody([toolbar]); },
  });
  const dialog = makeEl('MD-DIALOG', {
    attrs: { open: '', type: 'alert' },
    children: [
      makeEl('DIV', { text: 'Failed to assign a backend' }),
      makeEl('FORM', { text: 'No backend with GPU available. Would you like to use a runtime with no accelerator?' }),
      cancel, cpuConnect,
    ],
  });
  h = createHarness({
    bodyChildren: [makeEl('COLAB-CONNECT-BUTTON', { text: 'Connecting' }),
      makeEl('COLAB-RUNTIME-STATUS', { text: 'Allocating runtime' }), dialog],
    sessionInit: {
      colab_notify_tab_retry_state: JSON.stringify({
        attempts: 1, maxAttempts: 5, baseMs: 60000,
        nextAt: 1_700_000_000_000 - 1000, savedAt: 1_700_000_000_000,
      }),
    },
  });
  h.tick();
  assert.strictEqual(cancel.clicked, 1);
  assert.strictEqual(cpuConnect.clicked, 0);
  h.tick();
  assert.strictEqual(connect.clicked, 0, 'must respect backoff');
  h.advance(180_000);
  h.tick();
  assert.strictEqual(connect.clicked, 1);
  assert.match(h.document.title, /Retry 2\/5/);
});

test('wrong GPU recovery reuses an open connection menu', async () => {
  const h = createHarness({
    storeInit: { notebookConfigs: {
      '/drive/test123': { targetGpus: 'A100', intervalSec: 60, maxAttempts: 5 },
    } },
    sessionInit: { colab_notify_tab_retry_state: JSON.stringify({
      attempts: 1, maxAttempts: 5, baseMs: 60000,
      nextAt: 1_700_000_000_000 - 1, savedAt: 1_700_000_000_000,
    }) },
  });
  const trigger = makeEl('MD-TEXT-BUTTON', { id: 'runtime-options', text: 'T4 (Python 3)' });
  const status = makeEl('COLAB-RUNTIME-STATUS', { children: [trigger] });
  const usage = makeEl('COLAB-USAGE-DISPLAY', { text: 'RAM GPU RAM Disk' });
  const change = makeEl('DIV', {
    attrs: { role: 'menuitem', command: 'change-runtime-type' },
    text: 'Change runtime type',
    onClick() {
      h.setBody([status, usage, makeEl('MD-DIALOG', {
        children: [makeEl('DIV', { text: 'Change runtime type Hardware accelerator' }),
          makeEl('MD-TEXT-BUTTON', { text: 'Cancel' })],
      })]);
    },
  });
  h.setBody([status, usage, change]);
  h.tick();
  h.advance(180_000);
  h.tick();
  await flushAsync();
  assert.strictEqual(trigger.clicked, 0, 'must not close the open menu');
  assert.strictEqual(change.clicked, 1);
});

test('connected generic (GPU) via tooltiptext never kills runtime when model name is missing', () => {
  let dropdownClicked = 0;
  const tooltipTrigger = makeEl('COLAB-TOOLTIP-TRIGGER', {
    id: 'colab-connect-tooltip',
    attrs: {
      message: 'Connected to\nPython 3 Google Compute Engine backend (GPU)\nRAM: 1.28 GB/12.67 GB\nDisk: 0.08 GB/235.68 GB',
    },
    shadowRoot: makeShadow([
      makeEl('DIV', { text: 'Connected to' }),
      makeEl('DIV', { text: 'Python 3 Google Compute Engine backend (GPU)' }),
    ]),
  });
  const toolbarBtn = makeEl('COLAB-TOOLBAR-BUTTON', {
    id: 'connect',
    attrs: {
      tooltiptext: 'Connected to\nPython 3 Google Compute Engine backend (GPU)\nRAM: 1.28 GB/12.67 GB\nDisk: 0.08 GB/235.68 GB',
    },
    shadowRoot: makeShadow([tooltipTrigger]),
  });
  const dropdown = makeEl('MD-ICON-BUTTON', {
    id: 'connect-dropdown',
    attrs: { 'data-aria-haspopup': 'menu' },
    onClick() { dropdownClicked += 1; },
  });
  const connectHost = makeEl('COLAB-CONNECT-BUTTON', { shadowRoot: makeShadow([toolbarBtn, dropdown]) });

  const h = createHarness({
    bodyChildren: [connectHost],
    storeInit: {
      notebookConfigs: {
        '/drive/test123': { targetGpus: 'A100', intervalSec: 60, maxAttempts: 5, wantHighRam: false, idleDisconnectMin: 0 },
      },
    },
    sessionInit: {
      colab_notify_tab_retry_state: JSON.stringify({
        attempts: 1, maxAttempts: 5, baseMs: 60000,
        nextAt: 1_700_000_000_000 - 1000, savedAt: 1_700_000_000_000,
      }),
    },
  });

  h.menus['Check detected GPU status']();
  assert.match(h.alerts[0], /DOM: connected=true, isGpu=true, gpu=none/);

  // First tick starts pendingClaim wait; advance past 15s timeout.
  h.tick();
  assert.strictEqual(h.webhooks.length, 0);
  h.advance(16_000);
  h.tick();

  assert.strictEqual(h.webhooks.length, 1);
  assert.match(h.webhooks[0].content, /^🟡 GPU connected, model unknown/);
  assert.doesNotMatch(h.webhooks[0].content, /🟠/);
  assert.strictEqual(dropdownClicked, 0, 'must NOT open menu or disconnect unverified GPU');

  // If Resources panel later renders A100, upgrade cleanly to verified claim.
  h.setBody([connectHost, makeEl('COLAB-RESOURCES-PANEL', { text: 'NVIDIA A100 GPU RAM' })]);
  h.tick();
  assert.strictEqual(h.webhooks.length, 2);
  assert.match(h.webhooks[1].content, /^🟢 A100 ready/);
});

test('disconnected wrong GPU badge switches runtime type BEFORE clicking Connect', async () => {
  let stage = 'disconnected_t4';
  let t4ConnectClicks = 0;
  let a100ConnectClicks = 0;
  let a100Selected = false;
  let saveClicked = false;

  const h = createHarness({
    storeInit: {
      notebookConfigs: {
        '/drive/test123': { targetGpus: 'A100', intervalSec: 60, maxAttempts: 5, wantHighRam: false, idleDisconnectMin: 0 },
      },
    },
    sessionInit: {
      colab_notify_tab_retry_state: JSON.stringify({
        attempts: 0, maxAttempts: 5, baseMs: 60000,
        nextAt: 1_700_000_000_000 - 1000, savedAt: 1_700_000_000_000,
      }),
    },
  });

  function renderDom() {
    const isA100 = stage === 'disconnected_a100';
    const innerBtn = makeEl('BUTTON', {
      id: 'button',
      onClick() {
        if (isA100) a100ConnectClicks += 1;
        else t4ConnectClicks += 1;
      },
    });
    const tb = makeEl('COLAB-TOOLBAR-BUTTON', {
      id: 'connect',
      shadowRoot: makeShadow([makeEl('MD-TEXT-BUTTON', { shadowRoot: makeShadow([innerBtn]) })]),
      children: [makeEl('DIV', { text: isA100 ? 'Connect A100' : 'Connect T4' })],
    });
    const dropdown = makeEl('MD-ICON-BUTTON', {
      id: 'connect-dropdown',
      attrs: { 'data-aria-haspopup': 'menu' },
      onClick() {
        stage = 'menu_open';
        renderDom();
      },
    });
    const children = [makeEl('COLAB-CONNECT-BUTTON', { shadowRoot: makeShadow([tb, dropdown]) })];

    if (stage === 'menu_open') {
      children.push(makeEl('MD-MENU-ITEM', {
        text: 'Change runtime type',
        onClick() {
          stage = 'dialog_open';
          renderDom();
        },
      }));
    }
    if (stage === 'dialog_open') {
      const saveBtn = makeEl('MD-FILLED-BUTTON', {
        text: 'Save',
        disabled: !a100Selected,
        onClick() {
          saveClicked = true;
          stage = 'disconnected_a100';
          renderDom();
        },
      });
      children.push(makeEl('MD-DIALOG', {
        children: [
          makeEl('DIV', { text: 'Change runtime type Hardware accelerator' }),
          makeEl('LABEL', {
            text: 'A100 GPU',
            onClick() {
              a100Selected = true;
              saveBtn.disabled = false;
            },
          }),
          saveBtn,
        ],
      }));
    }
    h.setBody(children);
  }

  renderDom();
  h.tick();
  await flushAsync(200);

  assert.strictEqual(t4ConnectClicks, 0, 'must NOT connect to T4 before switching to A100');
  assert.strictEqual(a100Selected, true, 'should select A100 in Change runtime type');
  assert.strictEqual(saveClicked, true, 'should save runtime change');
  assert.strictEqual(a100ConnectClicks, 1, 'should connect after switching to A100');
});

test('multi-target GPU rotates from A100 to H100 after Failed to assign a backend', async () => {
  let stage = 'a100_failed';
  let chosenGpu = '';
  let h100ConnectClicks = 0;

  const h = createHarness({
    storeInit: {
      notebookConfigs: {
        '/drive/test123': { targetGpus: 'A100, H100', intervalSec: 60, maxAttempts: 5, wantHighRam: false, idleDisconnectMin: 0 },
      },
    },
    sessionInit: {
      colab_notify_tab_retry_state: JSON.stringify({
        attempts: 1, maxAttempts: 5, baseMs: 60000,
        nextAt: 1_700_000_000_000 - 1000, savedAt: 1_700_000_000_000,
      }),
    },
  });

  function renderDom() {
    const innerBtn = makeEl('BUTTON', {
      id: 'button',
      onClick() { if (chosenGpu === 'H100') h100ConnectClicks += 1; },
    });
    const badge = chosenGpu === 'H100' ? 'Connect H100' : 'Connect A100';
    const tb = makeEl('COLAB-TOOLBAR-BUTTON', {
      id: 'connect',
      shadowRoot: makeShadow([makeEl('MD-TEXT-BUTTON', { shadowRoot: makeShadow([innerBtn]) })]),
      children: [makeEl('DIV', { text: stage === 'a100_failed' ? 'Connecting' : badge })],
    });
    const dropdown = makeEl('MD-ICON-BUTTON', {
      id: 'connect-dropdown',
      attrs: { 'data-aria-haspopup': 'menu' },
      onClick() { stage = 'menu_open'; renderDom(); },
    });
    const children = [makeEl('COLAB-CONNECT-BUTTON', { shadowRoot: makeShadow([tb, dropdown]) })];

    if (stage === 'a100_failed') {
      children.push(makeEl('MD-DIALOG', {
        attrs: { open: '' },
        children: [
          makeEl('DIV', { text: 'Failed to assign a backend' }),
          makeEl('FORM', { text: 'No backend with GPU available.' }),
          makeEl('MD-TEXT-BUTTON', {
            text: 'Cancel',
            onClick() { stage = 'disconnected_a100'; renderDom(); },
          }),
          makeEl('MD-FILLED-BUTTON', { text: 'Connect' }),
        ],
      }));
    } else if (stage === 'menu_open') {
      children.push(makeEl('MD-MENU-ITEM', {
        text: 'Change runtime type',
        onClick() { stage = 'dialog_open'; renderDom(); },
      }));
    } else if (stage === 'dialog_open') {
      const saveBtn = makeEl('MD-FILLED-BUTTON', {
        text: 'Save',
        disabled: !chosenGpu,
        onClick() { stage = 'disconnected_h100'; renderDom(); },
      });
      children.push(makeEl('MD-DIALOG', {
        children: [
          makeEl('DIV', { text: 'Change runtime type Hardware accelerator' }),
          makeEl('LABEL', { text: 'A100 GPU', onClick() { chosenGpu = 'A100'; saveBtn.disabled = false; } }),
          makeEl('LABEL', { text: 'H100 GPU', onClick() { chosenGpu = 'H100'; saveBtn.disabled = false; } }),
          saveBtn,
        ],
      }));
    }
    h.setBody(children);
  }

  renderDom();
  // Tick 1: cancels failure dialog and rotates target from A100 -> H100.
  h.tick();
  assert.strictEqual(stage, 'disconnected_a100');

  // Advance past polite backoff -> should open Change runtime type and pick H100.
  h.advance(180_000);
  h.tick();
  await flushAsync(200);

  assert.strictEqual(chosenGpu, 'H100', 'should rotate to H100 after A100 failed');
  assert.strictEqual(h100ConnectClicks, 1, 'should click Connect after switching to H100');
});

test('walk skips monaco-editor subtrees to avoid false matches and DOM overhead', () => {
  const fakeStopInEditor = makeEl('BUTTON', { attrs: { 'aria-label': 'Interrupt execution' } });
  const editor = makeEl('DIV', { classes: ['monaco-editor'], children: [fakeStopInEditor] });
  const connHost = makeEl('COLAB-CONNECT-BUTTON', {
    shadowRoot: makeShadow([makeEl('COLAB-TOOLBAR-BUTTON', { id: 'connect', text: 'Connected RAM Disk' })]),
  });

  const h = createHarness({ bodyChildren: [connHost, editor] });
  h.menus['Check detected GPU status']();
  assert.match(h.alerts[0], /running=false/, 'must ignore nodes inside .monaco-editor');
});

test('mouse movement defers polite retry UI clicks and resumes cleanly once quiet', () => {
  const innerBtn = makeEl('BUTTON', { id: 'button' });
  const tb = makeEl('COLAB-TOOLBAR-BUTTON', {
    id: 'connect',
    shadowRoot: makeShadow([makeEl('MD-TEXT-BUTTON', { shadowRoot: makeShadow([innerBtn]) })]),
    children: [makeEl('DIV', { text: 'Connect A100' })],
  });
  const h = createHarness({
    bodyChildren: [makeEl('COLAB-CONNECT-BUTTON', { shadowRoot: makeShadow([tb]) })],
    storeInit: {
      notebookConfigs: {
        '/drive/test123': { targetGpus: 'A100', intervalSec: 60, maxAttempts: 5, wantHighRam: false, idleDisconnectMin: 0 },
      },
    },
    sessionInit: {
      colab_notify_tab_retry_state: JSON.stringify({
        attempts: 1, maxAttempts: 5, baseMs: 60000,
        nextAt: 1_700_000_000_000 - 1000, savedAt: 1_700_000_000_000,
      }),
    },
  });

  // User moves mouse in the tab -> retry pauses cleanly without clicking Connect.
  h.dispatch('pointermove', { isTrusted: true });
  h.tick();
  assert.strictEqual(innerBtn.clicked, 0, 'must not click Connect while user mouse is active');
  assert.match(h.document.title, /^\[Retry 1\/5 • paused\] /);

  // Still within 10s quiet window -> still deferred.
  h.advance(5_000);
  h.tick();
  assert.strictEqual(innerBtn.clicked, 0);

  // After 10s of quiet -> proceeds cleanly without losing the attempt or aborting retry.
  h.advance(6_000);
  h.tick();
  assert.strictEqual(innerBtn.clicked, 1, 'should click Connect after user stops moving mouse');
  assert.match(h.document.title, /^\[Retry 2\/5 • \d+s\] /);
});

test('unrelated user dialog (e.g. Notebook settings) defers retry automation', () => {
  const innerBtn = makeEl('BUTTON', { id: 'button' });
  const tb = makeEl('COLAB-TOOLBAR-BUTTON', {
    id: 'connect',
    shadowRoot: makeShadow([makeEl('MD-TEXT-BUTTON', { shadowRoot: makeShadow([innerBtn]) })]),
    children: [makeEl('DIV', { text: 'Connect A100' })],
  });
  const settingsDlg = makeEl('MD-DIALOG', {
    children: [makeEl('DIV', { text: 'Notebook settings' })],
  });
  const host = makeEl('COLAB-CONNECT-BUTTON', { shadowRoot: makeShadow([tb]) });

  const h = createHarness({
    bodyChildren: [host, settingsDlg],
    sessionInit: {
      colab_notify_tab_retry_state: JSON.stringify({
        attempts: 1, maxAttempts: 5, baseMs: 60000,
        nextAt: 1_700_000_000_000 - 1000, savedAt: 1_700_000_000_000,
      }),
    },
  });

  h.tick();
  assert.strictEqual(innerBtn.clicked, 0, 'must defer while user has another dialog open');
  assert.match(h.document.title, /^\[Retry 1\/5 • paused\] /);

  // Close settings dialog -> retry resumes cleanly.
  h.setBody([host]);
  h.tick();
  assert.strictEqual(innerBtn.clicked, 1);
});

test('mid-action user click that dismisses runtime menu backs off without disconnecting or stopping retry', async () => {
  let menuClicks = 0;
  const h = createHarness({
    storeInit: {
      notebookConfigs: {
        '/drive/test123': { targetGpus: 'A100', intervalSec: 60, maxAttempts: 5, wantHighRam: false, idleDisconnectMin: 0 },
      },
    },
    sessionInit: {
      colab_notify_tab_retry_state: JSON.stringify({
        attempts: 1, maxAttempts: 5, baseMs: 60000,
        nextAt: 1_700_000_000_000 - 1000, savedAt: 1_700_000_000_000,
      }),
    },
  });

  const trigger = makeEl('MD-TEXT-BUTTON', {
    id: 'runtime-options',
    text: 'T4 (Python 3)',
    onClick() {
      menuClicks += 1;
      // Simulate user clicking elsewhere in the tab right as the menu opens, dismissing it.
      h.advance(100);
      h.dispatch('pointerdown', { isTrusted: true });
    },
  });
  h.setBody([
    makeEl('COLAB-RUNTIME-STATUS', { shadowRoot: makeShadow([trigger]) }),
    makeEl('COLAB-USAGE-DISPLAY', { text: 'RAM GPU RAM Disk' }),
  ]);

  // First tick registers T4 and schedules nextAt; advance past cooldown so switch starts.
  h.tick();
  h.advance(180_000);
  h.tick();
  await flushAsync(200);

  assert.strictEqual(menuClicks, 1, 'should not re-open menu for fallback disconnect after user click');
  assert.ok(h.session.colab_notify_tab_retry_state, 'retry must stay active (backed off, not aborted)');
  assert.strictEqual(
    h.webhooks.filter((w) => /GPU retry stopped/.test(w.content)).length,
    0,
    'must not spam retry-stopped Discord alert on user click'
  );
});

test('pointermove and wheel cancel pending idle auto-disconnect', () => {
  const h = createHarness({
    storeInit: {
      notebookConfigs: {
        '/drive/test123': { targetGpus: 'L4', intervalSec: 60, maxAttempts: 5, wantHighRam: false, idleDisconnectMin: 10 },
      },
    },
    bodyChildren: [
      makeEl('COLAB-RUNTIME-STATUS', { text: 'L4 (Python 3)' }),
      makeEl('COLAB-USAGE-DISPLAY', { text: 'RAM GPU RAM Disk' }),
    ],
  });

  const idleBody = h.body.children;
  h.setBody([...idleBody, runButton('running')]);
  h.tick(); // L4 claimed, a cell runs
  h.setBody(idleBody);
  h.tick(); // idle starts
  h.advance(8 * 60_000);
  h.tick(); // idle warning sent
  assert.match(h.document.title, /^\[Auto-off in 2m\] /);

  // Moving mouse cancels the pending idle auto-disconnect.
  h.dispatch('pointermove', { isTrusted: true });
  h.tick();
  assert.strictEqual(h.document.title, 'emb_probe_v2.ipynb - Colab');
});

test('polite retry supports min 30s interval, up to 30 attempts, and ±10s Gaussian jitter without linear backoff', () => {
  const innerBtn = makeEl('BUTTON', { id: 'button' });
  const tb = makeEl('COLAB-TOOLBAR-BUTTON', {
    id: 'connect',
    shadowRoot: makeShadow([makeEl('MD-TEXT-BUTTON', { shadowRoot: makeShadow([innerBtn]) })]),
    children: [makeEl('DIV', { text: 'Connect L4' })],
  });
  const h = createHarness({
    bodyChildren: [makeEl('COLAB-CONNECT-BUTTON', { shadowRoot: makeShadow([tb]) })],
  });

  // A saved interval <30s clamps to 30s, >30 attempts clamps to 30.
  h.store.notebookConfigs = { '/drive/test123': { targetGpus: 'L4', intervalSec: 10, maxAttempts: 50 } };
  const ui = mountToolbar(h);
  ui.retryBtn.listeners.click();
  assert.match(h.document.title, /^\[Retry 0\/30 • \d+s\] emb_probe_v2\.ipynb - Colab$/);

  // Sample 20 consecutive retries and verify every delay stays within [15s, 50s] (no escalating backoff).
  let now = 1_700_000_000_000;
  h.advance(4_000);
  now += 4_000;
  for (let i = 1; i <= 20; i += 1) {
    h.tick();
    assert.strictEqual(innerBtn.clicked, i);
    const saved = JSON.parse(h.session.colab_notify_tab_retry_state);
    const delayMs = saved.nextAt - now;
    assert.ok(delayMs >= 15_000 && delayMs <= 50_000, `attempt ${i} delay ${delayMs}ms should stay within [15s, 50s]`);
    h.advance(delayMs + 1_000);
    now += delayMs + 1_000;
  }
});

test('Discord notifications put essential plain text first, secondary details in embed, and Open notebook in Link Button component', () => {
  const h = createHarness({
    storeInit: {
      webhook: 'https://discord.com/api/webhooks/test/abc?thread_id=999',
      mention: '<@123>',
      notebookConfigs: {
        '/drive/test123': { targetGpus: 'L4', intervalSec: 30, maxAttempts: 30, wantHighRam: false, idleDisconnectMin: 0 },
      },
    },
    bodyChildren: [
      makeEl('COLAB-RUNTIME-STATUS', { text: 'L4 (Python 3)' }),
      makeEl('COLAB-USAGE-DISPLAY', { text: 'RAM GPU RAM Disk' }),
    ],
  });

  h.tick();
  assert.strictEqual(h.webhooks.length, 1);
  assert.strictEqual(
    h.webhookReqs[0].url,
    'https://discord.com/api/webhooks/test/abc?thread_id=999&with_components=true',
    'must append with_components=true preserving existing query params'
  );

  const payload = h.webhooks[0];
  assert.strictEqual(payload.content, '🟢 L4 ready · emb_probe_v2 <@123>');
  assert.doesNotMatch(payload.content, /Open notebook|\*\*|`/);
  assert.deepStrictEqual(payload.components, [
    {
      type: 1,
      components: [
        {
          type: 2,
          style: 5,
          label: 'Open notebook',
          url: 'https://colab.research.google.com/drive/test123',
        },
      ],
    },
  ]);
});

test('tab title observer immediately restores Retry prefix on Colab overwrites, renames, and <title> replacement', () => {
  const h = createHarness({
    bodyChildren: [makeEl('COLAB-CONNECT-BUTTON', { text: 'Connect L4' })],
  });

  h.store.notebookConfigs = { '/drive/test123': { targetGpus: 'L4' } };
  const ui = mountToolbar(h);
  ui.retryBtn.listeners.click();
  assert.match(h.document.title, /^\[Retry 0\/30 • \d+s\] emb_probe_v2\.ipynb - Colab$/);

  // Colab overwrites document.title directly (e.g. autosave / status reset) -> observer immediately restores prefix.
  h.document.title = 'emb_probe_v2.ipynb - Colab';
  assert.match(h.document.title, /^\[Retry 0\/30 • \d+s\] emb_probe_v2\.ipynb - Colab$/);

  // User renames notebook in Colab -> observer keeps new name AND restores prefix.
  h.document.title = 'renamed_run.ipynb - Colab';
  assert.match(h.document.title, /^\[Retry 0\/30 • \d+s\] renamed_run\.ipynb - Colab$/);

  // Colab replaces the <title> element inside <head> -> headObserver rebinds and restores prefix.
  h.replaceTitleElement('rebound_nb.ipynb - Colab');
  assert.match(h.document.title, /^\[Retry 0\/30 • \d+s\] rebound_nb\.ipynb - Colab$/);

  // Subsequent overwrites on the NEW <title> element still get caught!
  h.document.title = 'rebound_nb.ipynb - Colab';
  assert.match(h.document.title, /^\[Retry 0\/30 • \d+s\] rebound_nb\.ipynb - Colab$/);

  // Stopping retry immediately restores clean title without waiting for next tick.
  ui.retryBtn.listeners.click();
  assert.strictEqual(h.document.title, 'rebound_nb.ipynb - Colab');
});

test('disconnect confirms Shadow-DOM delete dialog (even when slow) and recognizes Connect button over stale usage node', async () => {
  let stage = 'connected_t4';
  let deleteConfirmClicks = 0;
  let reconnectClicks = 0;

  const h = createHarness({
    storeInit: {
      notebookConfigs: {
        '/drive/test123': { targetGpus: 'L4', intervalSec: 30, maxAttempts: 30, wantHighRam: false, idleDisconnectMin: 0 },
      },
    },
    sessionInit: {
      colab_notify_tab_retry_state: JSON.stringify({
        attempts: 0, maxAttempts: 30, baseMs: 30000,
        nextAt: 1_700_000_000_000 - 1000, savedAt: 1_700_000_000_000,
      }),
    },
  });

  function renderDom() {
    if (stage === 'disconnected_with_stale_usage') {
      const innerBtn = makeEl('BUTTON', { id: 'button', onClick() { reconnectClicks += 1; } });
      const tb = makeEl('COLAB-TOOLBAR-BUTTON', {
        id: 'connect',
        shadowRoot: makeShadow([makeEl('MD-TEXT-BUTTON', { shadowRoot: makeShadow([innerBtn]) })]),
        children: [makeEl('DIV', { text: 'Connect L4' })],
      });
      // Stale usage display still sitting in DOM alongside disconnected Connect button!
      const staleUsage = makeEl('COLAB-USAGE-DISPLAY', { text: 'RAM Disk' });
      h.setBody([makeEl('COLAB-CONNECT-BUTTON', { shadowRoot: makeShadow([tb]) }), staleUsage]);
      return;
    }

    const trigger = makeEl('MD-TEXT-BUTTON', {
      id: 'runtime-options',
      text: 'T4 (Python 3)',
      onClick() {
        stage = 'menu_open';
        renderDom();
      },
    });
    const children = [
      makeEl('COLAB-RUNTIME-STATUS', { shadowRoot: makeShadow([trigger]) }),
      makeEl('COLAB-USAGE-DISPLAY', { text: 'RAM GPU RAM Disk' }),
    ];

    if (stage === 'menu_open') {
      // Only Disconnect item (simulates Change runtime type falling back to disconnect).
      children.push(makeEl('MD-MENU-ITEM', {
        text: 'Disconnect and delete runtime',
        onClick() {
          stage = 'confirm_open';
          renderDom();
        },
      }));
    } else if (stage === 'confirm_open') {
      const delBtn = makeEl('MWC-BUTTON', {
        text: 'Delete',
        onClick() {
          deleteConfirmClicks += 1;
          stage = 'disconnected_with_stale_usage';
          renderDom();
        },
      });
      children.push(makeEl('COLAB-YES-NO-DIALOG', {
        shadowRoot: makeShadow([
          makeEl('DIV', { text: 'Are you sure you want to delete this runtime? Any local files will be lost.' }),
          delBtn,
        ]),
      }));
    }
    h.setBody(children);
  }

  renderDom();
  h.tick(); // detects T4 -> schedules retry
  h.advance(60_000);
  h.tick();
  await flushAsync(250);

  assert.strictEqual(deleteConfirmClicks, 1, 'should click Delete button inside Shadow-DOM confirm dialog');
  assert.strictEqual(reconnectClicks, 1, 'should treat Connect button as disconnected despite stale usage node and reconnect');
  assert.strictEqual(
    h.webhooks.filter((w) => /GPU retry stopped/.test(w.content)).length,
    0,
    'must NOT stop retry'
  );
});

test('transient disconnect failure retries instead of stopping at 0/30 and reloads tab on second consecutive failure', async () => {
  const h = createHarness({
    storeInit: {
      notebookConfigs: {
        '/drive/test123': { targetGpus: 'L4', intervalSec: 30, maxAttempts: 30, wantHighRam: false, idleDisconnectMin: 0 },
      },
    },
    sessionInit: {
      colab_notify_tab_retry_state: JSON.stringify({
        attempts: 0, maxAttempts: 30, baseMs: 30000,
        nextAt: 1_700_000_000_000 - 1000, savedAt: 1_700_000_000_000,
      }),
    },
  });

  // Runtime stays stubbornly connected even after clicking Disconnect and delete runtime.
  let menuOpen = false;
  function renderDom() {
    const trigger = makeEl('MD-TEXT-BUTTON', {
      id: 'runtime-options',
      text: 'T4 (Python 3)',
      onClick() { menuOpen = true; renderDom(); },
    });
    const children = [
      makeEl('COLAB-RUNTIME-STATUS', { shadowRoot: makeShadow([trigger]) }),
      makeEl('COLAB-USAGE-DISPLAY', { text: 'RAM GPU RAM Disk' }),
    ];
    if (menuOpen) {
      children.push(makeEl('MD-MENU-ITEM', {
        text: 'Disconnect and delete runtime',
        onClick() { menuOpen = false; renderDom(); },
      }));
    }
    h.setBody(children);
  }

  renderDom();
  h.tick(); // detects T4 -> schedules nextAt
  h.advance(60_000);
  h.tick(); // disconnect attempt 1 -> times out after 15s (fast-forwarded in harness)
  await flushAsync(600);

  assert.ok(h.session.colab_notify_tab_retry_state, 'retry must STAY ACTIVE after first disconnect timeout');
  assert.strictEqual(JSON.parse(h.session.colab_notify_tab_retry_state).attempts, 1);
  assert.strictEqual(h.reloaded, 0, 'should retry once before reloading');
  assert.strictEqual(
    h.webhooks.filter((w) => /GPU retry stopped/.test(w.content)).length,
    0,
    'must NOT permanently stop retry or spam Discord at 0/30'
  );

  // Second consecutive disconnect timeout -> reloads tab cleanly to unstick Colab frontend.
  h.advance(60_000);
  h.tick();
  await flushAsync(600);

  assert.strictEqual(h.reloaded, 1, 'should reload tab on second consecutive disconnect failure');
  assert.ok(h.session.colab_notify_tab_retry_state, 'retry state must remain persisted across reload');
});

test('Google Closure goog-menuitem activates via mousedown+mouseup (not just .click()) on real Colab DOM structure', async () => {
  let stage = 't4_connected';
  let sawMouseDown = false;
  let dialogOpened = false;
  let l4Selected = false;
  let saveClicked = false;
  let reconnectClicked = false;

  const h = createHarness({
    storeInit: {
      notebookConfigs: {
        '/drive/test123': { targetGpus: 'L4', intervalSec: 30, maxAttempts: 30, wantHighRam: false, idleDisconnectMin: 0 },
      },
    },
    sessionInit: {
      colab_notify_tab_retry_state: JSON.stringify({
        attempts: 0, maxAttempts: 30, baseMs: 30000,
        nextAt: 1_700_000_000_000 - 1000, savedAt: 1_700_000_000_000,
      }),
    },
  });

  function renderDom() {
    if (stage === 'disconnected') {
      const innerBtn = makeEl('BUTTON', { id: 'button', onClick() { reconnectClicked = true; } });
      const tb = makeEl('COLAB-TOOLBAR-BUTTON', {
        id: 'connect',
        shadowRoot: makeShadow([makeEl('MD-TEXT-BUTTON', { shadowRoot: makeShadow([innerBtn]) })]),
        children: [makeEl('DIV', { text: 'Connect L4' })],
      });
      h.setBody([makeEl('COLAB-CONNECT-BUTTON', { shadowRoot: makeShadow([tb]) })]);
      return;
    }

    const dropdownInnerBtn = makeEl('BUTTON', {
      id: 'button',
      attrs: { 'aria-haspopup': 'menu', 'aria-label': 'Additional connection options' },
      onClick() {
        stage = 'menu_open';
        renderDom();
      },
    });
    const dropdown = makeEl('MD-ICON-BUTTON', {
      id: 'connect-dropdown',
      attrs: { 'data-aria-haspopup': 'menu' },
      shadowRoot: makeShadow([dropdownInnerBtn]),
    });
    const connectToolbarBtn = makeEl('COLAB-TOOLBAR-BUTTON', {
      id: 'connect',
      attrs: {
        tooltiptext: 'Connected to\nPython 3 Google Compute Engine backend (GPU)\nRAM: 1.69 GB/50.99 GB\nDisk: 0.08 GB/235.68 GB',
      },
    });
    const connectHost = makeEl('COLAB-CONNECT-BUTTON', { shadowRoot: makeShadow([connectToolbarBtn, dropdown]) });
    const statusBar = makeEl('COLAB-STATUS-BAR', {
      shadowRoot: makeShadow([
        makeEl('COLAB-RUNTIME-STATUS', {
          shadowRoot: makeShadow([makeEl('MD-TEXT-BUTTON', { id: 'runtime-options', text: 'T4 High-RAM (Python 3)' })]),
        }),
      ]),
    });

    const children = [connectHost, statusBar];

    if (stage === 'menu_open') {
      // Real Google Closure goog-menuitem: ignores .click(), ONLY activates on mousedown + mouseup (button: 0)!
      const googItem = makeEl('DIV', {
        classes: ['goog-menuitem'],
        attrs: { role: 'menuitem', command: 'change-runtime-type' },
        children: [makeEl('DIV', { classes: ['goog-menuitem-content'], text: 'Change runtime type' })],
        onEvent(ev, self) {
          if (ev.type === 'mousedown' && ev.button === 0) sawMouseDown = true;
          if (ev.type === 'mouseup' && ev.button === 0 && sawMouseDown) {
            dialogOpened = true;
            self.isConnected = false;
            stage = 'dialog_open';
            renderDom();
          }
        },
        onClick() {
          throw new Error('Closure goog-menuitem should activate via mousedown+mouseup without needing .click()');
        },
      });
      googItem.isConnected = true;
      children.push(makeEl('DIV', { classes: ['goog-menu'], attrs: { role: 'menu' }, children: [googItem] }));
    }

    if (stage === 'dialog_open') {
      const saveBtn = makeEl('MD-FILLED-BUTTON', {
        text: 'Save',
        disabled: !l4Selected,
        onClick() {
          saveClicked = true;
          stage = 'disconnected';
          renderDom();
        },
      });
      children.push(makeEl('MD-DIALOG', {
        children: [
          makeEl('DIV', { text: 'Change runtime type Hardware accelerator' }),
          makeEl('LABEL', {
            text: 'L4 GPU',
            onClick() { l4Selected = true; saveBtn.disabled = false; },
          }),
          saveBtn,
        ],
      }));
    }

    h.setBody(children);
  }

  renderDom();
  h.tick(); // detects T4 inside <colab-status-bar> shadowRoot
  h.advance(60_000);
  h.tick();
  await flushAsync(250);

  assert.strictEqual(dialogOpened, true, 'must activate Closure goog-menuitem via mousedown+mouseup');
  assert.strictEqual(l4Selected, true);
  assert.strictEqual(saveClicked, true);
  assert.strictEqual(reconnectClicked, true);
});

test('disconnected plain Connect button (CPU / no GPU badge) switches to target GPU BEFORE clicking Connect', async () => {
  let stage = 'disconnected_cpu';
  let cpuConnectClicks = 0;
  let l4ConnectClicks = 0;
  let l4Selected = false;
  let saveClicked = false;

  const h = createHarness({
    storeInit: {
      notebookConfigs: {
        '/drive/test123': { targetGpus: 'L4', intervalSec: 30, maxAttempts: 30, wantHighRam: false, idleDisconnectMin: 0 },
      },
    },
    sessionInit: {
      colab_notify_tab_retry_state: JSON.stringify({
        attempts: 0, maxAttempts: 30, baseMs: 30000,
        nextAt: 1_700_000_000_000 - 1000, savedAt: 1_700_000_000_000,
      }),
    },
  });

  function renderDom() {
    const isL4 = stage === 'disconnected_l4';
    const innerBtn = makeEl('BUTTON', {
      id: 'button',
      onClick() {
        if (isL4) l4ConnectClicks += 1;
        else cpuConnectClicks += 1;
      },
    });
    const tb = makeEl('COLAB-TOOLBAR-BUTTON', {
      id: 'connect',
      shadowRoot: makeShadow([makeEl('MD-TEXT-BUTTON', { shadowRoot: makeShadow([innerBtn]) })]),
      children: [makeEl('DIV', { text: isL4 ? 'Connect L4' : 'Connect' })],
    });
    const dropdown = makeEl('MD-ICON-BUTTON', {
      id: 'connect-dropdown',
      attrs: { 'data-aria-haspopup': 'menu' },
      onClick() { stage = 'menu_open'; renderDom(); },
    });
    const children = [makeEl('COLAB-CONNECT-BUTTON', { shadowRoot: makeShadow([tb, dropdown]) })];

    if (stage === 'menu_open') {
      children.push(makeEl('MD-MENU-ITEM', {
        text: 'Change runtime type',
        onClick() { stage = 'dialog_open'; renderDom(); },
      }));
    } else if (stage === 'dialog_open') {
      const saveBtn = makeEl('MD-FILLED-BUTTON', {
        text: 'Save',
        disabled: !l4Selected,
        onClick() {
          saveClicked = true;
          stage = 'disconnected_l4';
          renderDom();
        },
      });
      children.push(makeEl('MD-DIALOG', {
        children: [
          makeEl('DIV', { text: 'Change runtime type Hardware accelerator' }),
          makeEl('LABEL', {
            text: 'L4 GPU',
            onClick() { l4Selected = true; saveBtn.disabled = false; },
          }),
          saveBtn,
        ],
      }));
    }
    h.setBody(children);
  }

  renderDom();
  h.tick();
  await flushAsync(200);

  assert.strictEqual(cpuConnectClicks, 0, 'must NOT connect to CPU before switching to L4');
  assert.strictEqual(l4Selected, true, 'should select L4 in Change runtime type');
  assert.strictEqual(saveClicked, true, 'should click Save');
  assert.strictEqual(l4ConnectClicks, 1, 'should connect to L4 after switching runtime type');
});

test('target "L4 High-RAM" normalizes to L4 with wantHighRam=true, and connected "T4 High-RAM" also sets wantHighRam', () => {
  const h = createHarness({
    bodyChildren: [
      makeEl('COLAB-CONNECT-BUTTON', {
        shadowRoot: makeShadow([
          makeEl('COLAB-TOOLBAR-BUTTON', {
            id: 'connect',
            attrs: { tooltiptext: 'Connected to\nPython 3 Google Compute Engine backend (GPU)\nRAM: 1.6 GB/50.9 GB\nDisk: 0.1 GB/235 GB' },
          }),
        ]),
      }),
      makeEl('COLAB-STATUS-BAR', {
        shadowRoot: makeShadow([
          makeEl('COLAB-RUNTIME-STATUS', {
            shadowRoot: makeShadow([makeEl('MD-TEXT-BUTTON', { id: 'runtime-options', text: 'T4 High-RAM (Python 3)' })]),
          }),
        ]),
      }),
    ],
  });

  // Opening tab already connected to T4 High-RAM auto-preserves wantHighRam=true.
  h.tick();
  assert.strictEqual(h.store.notebookConfigs['/drive/test123'].wantHighRam, true);

  // A saved "L4 High-RAM" target (older versions) normalizes target to L4 and matches L4 cleanly.
  h.store.notebookConfigs['/drive/test123'].targetGpus = 'L4 High-RAM';
  h.menus['Check detected GPU status']();
  assert.match(h.alerts[0], /Targets \(this notebook\): L4\n/);
  assert.match(h.alerts[0], /High-RAM: yes/);

  // Claiming L4 now counts as target match (green claim, not Wrong GPU).
  h.setBody([
    makeEl('COLAB-RUNTIME-STATUS', { text: 'L4 High-RAM (Python 3)' }),
    makeEl('COLAB-USAGE-DISPLAY', { text: 'RAM GPU RAM Disk' }),
  ]);
  h.tick();
  assert.match(h.webhooks[h.webhooks.length - 1].content, /^🟢 L4 ready/);
});

test('hidden/closed dialogs never pause retry, Shadow-DOM CAPTCHA stops retry, and menu Interrupt item never triggers cellRunning', () => {
  const innerBtn = makeEl('BUTTON', { id: 'button' });
  const tb = makeEl('COLAB-TOOLBAR-BUTTON', {
    id: 'connect',
    shadowRoot: makeShadow([makeEl('MD-TEXT-BUTTON', { shadowRoot: makeShadow([innerBtn]) })]),
    children: [makeEl('DIV', { text: 'Connect L4' })],
  });
  const hiddenDlg = makeEl('MD-DIALOG', { attrs: { 'aria-hidden': 'true' }, children: [makeEl('DIV', { text: 'Notebook settings' })] });
  const closedNativeDlg = makeEl('DIALOG', { children: [makeEl('DIV', { text: 'Some closed dialog' })] });
  closedNativeDlg.open = false;
  const menuInterrupt = makeEl('MD-MENU-ITEM', { attrs: { title: 'Interrupt execution', role: 'menuitem' }, text: 'Interrupt execution' });

  const h = createHarness({
    bodyChildren: [makeEl('COLAB-CONNECT-BUTTON', { shadowRoot: makeShadow([tb]) }), hiddenDlg, closedNativeDlg, menuInterrupt],
    sessionInit: {
      colab_notify_tab_retry_state: JSON.stringify({
        notebookKey: '/drive/test123',
        attempts: 0, maxAttempts: 30, baseMs: 30000,
        nextAt: 1_700_000_000_000 - 1000, savedAt: 1_700_000_000_000,
      }),
    },
  });

  h.tick();
  assert.strictEqual(innerBtn.clicked, 1, 'hidden/closed dialogs and menu items must NOT block Connect');

  // Shadow-DOM CAPTCHA dialog MUST stop retry and alert Discord.
  const shadowCaptcha = makeEl('COLAB-DIALOG', {
    shadowRoot: makeShadow([makeEl('DIV', { text: 'Are you still there? Please verify you are not a robot.' })]),
  });
  h.setBody([makeEl('COLAB-CONNECT-BUTTON', { shadowRoot: makeShadow([tb]) }), shadowCaptcha]);
  h.tick();
  assert.strictEqual(h.session.colab_notify_tab_retry_state, undefined, 'Shadow-DOM CAPTCHA must stop retry');
  assert.match(h.webhooks[0].content, /^🟡 Human check waiting/);
});

test('sessionStorage retry state does not leak across different notebooks in the same tab', () => {
  const innerBtn = makeEl('BUTTON', { id: 'button' });
  const tb = makeEl('COLAB-TOOLBAR-BUTTON', {
    id: 'connect',
    shadowRoot: makeShadow([makeEl('MD-TEXT-BUTTON', { shadowRoot: makeShadow([innerBtn]) })]),
    children: [makeEl('DIV', { text: 'Connect L4' })],
  });
  const h = createHarness({
    bodyChildren: [makeEl('COLAB-CONNECT-BUTTON', { shadowRoot: makeShadow([tb]) })],
    sessionInit: {
      colab_notify_tab_retry_state: JSON.stringify({
        notebookKey: '/drive/other_notebook',
        attempts: 2, maxAttempts: 30, baseMs: 30000,
        nextAt: 1_700_000_000_000 - 1000, savedAt: 1_700_000_000_000,
      }),
    },
  });

  h.tick();
  assert.strictEqual(innerBtn.clicked, 0, 'must NOT resume another notebook retry session');
  assert.strictEqual(h.session.colab_notify_tab_retry_state, undefined, 'stale cross-notebook state should be cleared');
});

test('Discord embed includes detected Google Account email (and falls back to authuser when header absent)', () => {
  const accountLink = makeEl('A', {
    attrs: {
      role: 'button',
      'aria-label': 'Google Account: Test User  \n(worker1@gmail.com), Google membership',
    },
  });
  const h = createHarness({
    bodyChildren: [
      accountLink,
      makeEl('COLAB-RUNTIME-STATUS', { text: 'L4 (Python 3)' }),
      makeEl('COLAB-USAGE-DISPLAY', { text: 'RAM GPU RAM Disk' }),
    ],
  });

  h.tick();
  assert.strictEqual(h.webhooks.length, 1);
  assert.strictEqual(h.webhooks[0].content, '🟢 L4 ready · emb_probe_v2 <@123>');
  assert.deepStrictEqual(h.webhooks[0].embeds[0].footer, { text: 'worker1@gmail.com' });

  // Fallback to authuser query param when OneGoogle header is not rendered yet.
  const h2 = createHarness({
    href: 'https://colab.research.google.com/drive/test123?authuser=2',
    bodyChildren: [
      makeEl('COLAB-RUNTIME-STATUS', { text: 'L4 (Python 3)' }),
      makeEl('COLAB-USAGE-DISPLAY', { text: 'RAM GPU RAM Disk' }),
    ],
  });
  h2.tick();
  assert.deepStrictEqual(h2.webhooks[0].embeds[0].footer, { text: 'authuser=2' });
});

test('GPU stats log each request outcome per account, skip already-connected reloads, and summarize to Discord', () => {
  const accountLink = makeEl('A', {
    attrs: { role: 'button', 'aria-label': 'Google Account: Test User (worker1@gmail.comGoogle Account)' },
  });
  const disconnected = () => [
    accountLink,
    makeEl('COLAB-CONNECT-BUTTON', {
      shadowRoot: makeShadow([makeEl('COLAB-TOOLBAR-BUTTON', { id: 'connect', text: 'Connect' })]),
    }),
  ];
  const connected = (gpu) => [
    accountLink,
    makeEl('COLAB-RUNTIME-STATUS', { text: `${gpu} (Python 3)` }),
    makeEl('COLAB-USAGE-DISPLAY', { text: 'RAM GPU RAM Disk' }),
  ];
  const notebookConfigs = {
    '/drive/test123': { targetGpus: 'L4', intervalSec: 30, maxAttempts: 30, wantHighRam: false, idleDisconnectMin: 0 },
  };
  const h = createHarness({ bodyChildren: disconnected(), storeInit: { notebookConfigs } });

  h.tick();
  h.setBody(connected('T4'));
  h.tick();
  h.setBody(disconnected());
  h.tick();
  h.setBody(connected('L4'));
  h.tick();

  const attempts = h.store.gpuStatsLog.filter((e) => e.type === 'attempt');
  assert.strictEqual(JSON.stringify(attempts.map((e) => [e.res, e.got, e.wanted])), JSON.stringify([['wrong', 'T4', 'L4'], ['ok', 'L4', 'L4']]));
  assert.strictEqual(attempts[0].acct, 'worker1@gmail.com', 'glued-on "Google" suffix must be stripped');
  assert.strictEqual(attempts[0].nb, 'emb_probe_v2.ipynb');

  const ui = mountToolbar(h);
  ui.retryBtn.listeners.click();
  h.advance(60_000);
  ui.retryBtn.listeners.click();
  const hunt = h.store.gpuStatsLog.find((e) => e.type === 'hunt');
  assert.strictEqual(hunt.res, 'manual');
  assert.strictEqual(hunt.ms, 60_000);

  const before = h.webhooks.length;
  h.menus['Send GPU stats to Discord (7d)']();
  const summary = h.webhooks[before];
  assert.strictEqual(summary.content, '📊 GPU stats (7d): 50% success — 1/2 attempts');
  assert.strictEqual(summary.embeds[0].description, 'worker1@gmail.com: 1/2 (50%)');
  assert.ok(!summary.embeds[0].fields.some((f) => f.name === 'Account'), 'aggregate summary must not tag one account');

  // Reloading a tab that is already connected re-announces the GPU but is not a new request.
  const h2 = createHarness({ bodyChildren: connected('L4'), storeInit: { notebookConfigs } });
  h2.tick();
  assert.strictEqual(h2.webhooks.length, 1);
  assert.strictEqual(h2.store.gpuStatsLog, undefined);
});

function fakeNode(tag) {
  const attrs = {};
  return {
    tagName: tag.toUpperCase(),
    kids: [],
    listeners: {},
    style: {},
    textContent: '',
    setAttribute(k, v) { attrs[k] = String(v); },
    getAttribute(k) { return k in attrs ? attrs[k] : null; },
    removeAttribute(k) { delete attrs[k]; },
    addEventListener(t, fn) { this.listeners[t] = fn; },
    append(...k) { this.kids.push(...k); },
    replaceChildren(...k) { this.kids = k; },
    remove() {},
    getBoundingClientRect() { return { bottom: 100, right: 900 }; },
    attachShadow() { this.shadow = fakeNode('shadow'); return this.shadow; },
    get text() { return this.kids.map((k) => (k.text !== undefined ? k.text : '')).join('') || this.textContent; },
    find(pred) {
      if (pred(this)) return this;
      for (const k of [...(this.shadow ? [this.shadow] : []), ...this.kids]) {
        const hit = k && k.find && k.find(pred);
        if (hit) return hit;
      }
      return null;
    },
  };
}

function createFakeColabNotebook(startCells, { ignorePaste = false } = {}) {
  const IPYNB = 'application/ipynb';
  const nb = { cells: startCells.slice(), selected: [], history: [] };
  const item = (command, text, onClick) => makeEl('DIV', { attrs: { role: 'menuitem', command }, text, onClick });
  const menu = [
    makeEl('DIV', { id: 'edit-menu-button', text: 'Edit' }),
    item('select-all', 'Select all cells', () => { nb.selected = nb.cells.slice(); }),
    item('delete-cell-or-selection', 'Delete selected cells', () => {
      nb.history.push(nb.cells.slice());
      nb.cells = nb.cells.filter((c) => !nb.selected.includes(c));
      nb.selected = [];
    }),
    item('undo', 'Undo', () => { if (nb.history.length) nb.cells = nb.history.pop(); }),
  ];
  const onEvent = (ev) => {
    if (ev.type === 'copy') ev.clipboardData.setData(IPYNB, JSON.stringify(nb.selected));
    if (ev.type === 'paste' && !ignorePaste) nb.cells.push(...JSON.parse(ev.clipboardData.getData(IPYNB)));
  };
  return { nb, menu, onEvent };
}

async function openReplacePanelWith(fake, fileCells) {
  const h = createHarness({ bodyChildren: fake.menu });
  h.body.onEvent = fake.onEvent;
  const realQsa = h.document.querySelectorAll.bind(h.document);
  h.document.querySelectorAll = (sel) => (sel.startsWith('.notebook-cell') ? fake.nb.cells.map(() => ({})) : realQsa(sel));
  const ui = mountToolbar(h);
  let panel = null;
  h.body.append = (n) => { panel = n; };

  ui.nbBtn.listeners.click();
  const fileInput = panel.find((n) => n.tagName === 'INPUT' && n.getAttribute('type') === 'file');
  fileInput.files = [{ name: 'other.ipynb', text: async () => JSON.stringify({ nbformat: 4, cells: fileCells }) }];
  fileInput.listeners.change();
  await flushAsync(20);
  const btn = panel.find((n) => n.tagName === 'BUTTON' && n.text === 'Replace all cells');
  assert.strictEqual(btn.getAttribute('disabled'), null, 'Replace must be enabled after a valid file');
  btn.listeners.click();
  await flushAsync(400);
  const status = panel.find((n) => n.tagName === 'DIV' && /^(Done|Failed)/.test(n.textContent));
  return { h, status: status ? status.textContent : '' };
}

test('replace notebook swaps every cell via scripted copy/paste and keeps a backup', async () => {
  const oldCells = [
    { cell_type: 'markdown', metadata: {}, source: ['# old'] },
    { cell_type: 'code', metadata: {}, source: ['print(1)'], outputs: [], execution_count: 1 },
  ];
  const fileCells = [
    { cell_type: 'code', metadata: { id: 'a' }, source: ['import torch'], outputs: [{ output_type: 'stream', name: 'stdout', text: ['ok'] }], execution_count: 3 },
    { cell_type: 'markdown', metadata: {}, source: '## new' },
    { cell_type: 'code', metadata: {}, source: 'train()' },
  ];
  const fake = createFakeColabNotebook(oldCells);
  const { h, status } = await openReplacePanelWith(fake, fileCells);

  assert.match(status, /^Done: 2 → 3 cells/);
  assert.strictEqual(JSON.stringify(fake.nb.cells.map((c) => c.source)), JSON.stringify([['import torch'], '## new', 'train()']));
  assert.strictEqual(fake.nb.cells[0].outputs.length, 1, 'outputs kept unless "Drop outputs" is ticked');
  assert.strictEqual(fake.nb.cells[2].outputs.length, 0, 'code cells without outputs get an empty outputs array');
  assert.strictEqual(h.store.replaceBackup.nbKey, '/drive/test123');
  assert.strictEqual(JSON.stringify(h.store.replaceBackup.cells), JSON.stringify(oldCells));
});

test('replace notebook undoes the delete when Colab ignores the scripted paste', async () => {
  const oldCells = [{ cell_type: 'code', metadata: {}, source: ['x = 1'], outputs: [], execution_count: null }];
  const fake = createFakeColabNotebook(oldCells, { ignorePaste: true });
  const { status } = await openReplacePanelWith(fake, [{ cell_type: 'code', metadata: {}, source: 'y = 2' }]);

  assert.match(status, /^Failed: Colab ignored the scripted paste .*Old cells restored with Undo/);
  assert.strictEqual(JSON.stringify(fake.nb.cells), JSON.stringify(oldCells));
});

test('replace notebook opens Closure goog-menu-button and passes distinct coordinates to goog-menuitem', async () => {
  const IPYNB = 'application/ipynb';
  const oldCells = [{ cell_type: 'code', metadata: {}, source: ['old = 1'], outputs: [], execution_count: 1 }];
  const newCells = [
    { cell_type: 'markdown', metadata: {}, source: '# new' },
    { cell_type: 'code', metadata: {}, source: 'new_var = 2' },
  ];
  const nb = { cells: oldCells.slice(), selected: [] };
  let menuOpen = false;
  let openingCoords = null;
  let btnClicks = 0;

  const closeMenu = () => {
    menuOpen = false;
    editBtn.setAttribute('aria-expanded', 'false');
    for (const it of items) it.hidden = true;
  };

  const makeGoogItem = (command, text, top, action) => {
    let sawDown = false;
    const el = makeEl('DIV', {
      classes: ['goog-menuitem'],
      attrs: { role: 'menuitem', command },
      rect: { left: 100, top, width: 200, height: 28 },
      children: [makeEl('DIV', { classes: ['goog-menuitem-content'], text })],
      onEvent(ev) {
        if (ev.type === 'mousedown' && ev.button === 0) sawDown = true;
        if (ev.type === 'mouseup' && ev.button === 0 && sawDown) {
          sawDown = false;
          // Mirror goog.ui.MenuItem.prototype.handleMouseUp: ignore mouseup at same coords as menu open.
          const old = openingCoords;
          openingCoords = null;
          if (old && old.x === ev.clientX && old.y === ev.clientY) return;
          action();
          closeMenu();
        }
      },
      onClick() {
        throw new Error(`Closure goog-menuitem "${command}" should activate via mousedown+mouseup without .click()`);
      },
    });
    el.hidden = true;
    return el;
  };

  const items = [
    makeGoogItem('select-all', 'Select all cells', 140, () => { nb.selected = nb.cells.slice(); }),
    makeGoogItem('delete-cell-or-selection', 'Delete selected cells', 180, () => {
      nb.cells = nb.cells.filter((c) => !nb.selected.includes(c));
      nb.selected = [];
    }),
  ];

  const editBtn = makeEl('DIV', {
    id: 'edit-menu-button',
    classes: ['goog-menu-button', 'goog-inline-block'],
    attrs: { role: 'button', 'aria-expanded': 'false', 'aria-haspopup': 'true' },
    rect: { left: 100, top: 36, width: 40, height: 24 },
    text: 'Edit',
    onEvent(ev) {
      if (ev.type === 'mousedown' && ev.button === 0) {
        menuOpen = !menuOpen;
        editBtn.setAttribute('aria-expanded', String(menuOpen));
        openingCoords = menuOpen ? { x: ev.clientX, y: ev.clientY } : null;
        for (const it of items) it.hidden = !menuOpen;
      }
    },
    onClick() {
      btnClicks += 1;
    },
  });

  const fake = {
    nb,
    menu: [editBtn, ...items],
    onEvent(ev) {
      if (ev.type === 'copy') ev.clipboardData.setData(IPYNB, JSON.stringify(nb.selected));
      if (ev.type === 'paste') nb.cells.push(...JSON.parse(ev.clipboardData.getData(IPYNB)));
    },
  };

  const { status } = await openReplacePanelWith(fake, newCells);
  assert.match(status, /^Done: 1 → 2 cells/);
  assert.strictEqual(btnClicks, 0, 'expanded goog-menu-button should not receive fallback .click()');
  assert.strictEqual(nb.cells.length, 2);
});

function createFakeInteractiveColabNotebook(startCells, {
  ignorePaste = false,
  refuseFocusLast = false,
  pasteAtIndex = null,
  collapsedTailCells = [],
} = {}) {
  const IPYNB = 'application/ipynb';
  let nextId = 1;
  let collapsed = collapsedTailCells.length > 0;
  let deleteCalls = 0;
  let expandCalls = 0;
  let pasteCalls = 0;

  const makeCellEntry = (data) => {
    const id = `cell-c${nextId++}`;
    const cls = new Set(['cell', 'notebook-cell']);
    const contentsEl = makeEl('DIV', { classes: ['cell-contents'] });
    const cellEl = makeEl('DIV', { id, classes: ['cell', 'notebook-cell'], children: [contentsEl] });
    cellEl.classList = {
      contains: (c) => cls.has(c),
      add: (c) => cls.add(c),
      remove: (c) => cls.delete(c),
    };
    cellEl.querySelector = (sel) => (sel === '.cell-contents' ? contentsEl : null);
    cellEl.focus = () => {};
    const entry = { id, data, el: cellEl, cls };
    const onSelectCell = () => {
      if (refuseFocusLast && entry === nb.entries[nb.entries.length - 1]) return;
      for (const e of nb.entries) {
        e.cls.delete('focused');
        e.cls.delete('selected');
      }
      entry.cls.add('focused');
      nb.focused = entry;
      nb.selected = [entry];
    };
    contentsEl.onEvent = (ev) => {
      if (ev.type === 'mousedown' || ev.type === 'click') onSelectCell();
    };
    cellEl.onEvent = (ev) => {
      if (ev.type === 'mousedown' || ev.type === 'click') onSelectCell();
      if (ev.type === 'copy' || ev.type === 'paste') onEvent(ev);
    };
    return entry;
  };

  const nb = {
    entries: startCells.map(makeCellEntry),
    hiddenTail: collapsedTailCells.map(makeCellEntry),
    focused: null,
    selected: [],
    history: [],
    get cells() { return this.entries.map((e) => e.data); },
    get ids() { return this.entries.map((e) => e.id); },
    get deleteCalls() { return deleteCalls; },
    get expandCalls() { return expandCalls; },
    get pasteCalls() { return pasteCalls; },
  };
  if (nb.entries.length) {
    nb.entries[0].cls.add('focused');
    nb.focused = nb.entries[0];
    nb.selected = [nb.entries[0]];
  }

  const collapsedBanner = makeEl('DIV', { classes: ['section-header'] });
  collapsedBanner.hidden = !collapsed;

  const item = (command, text, onClick) => makeEl('DIV', { attrs: { role: 'menuitem', command }, text, onClick });
  const menu = [
    makeEl('DIV', { id: 'edit-menu-button', text: 'Edit' }),
    makeEl('DIV', { id: 'view-menu-button', text: 'View' }),
    item('select-all', 'Select all cells', () => {
      nb.selected = nb.entries.slice();
      for (const e of nb.entries) e.cls.add('selected');
    }),
    item('delete-cell-or-selection', 'Delete selected cells', () => {
      deleteCalls += 1;
      nb.history.push(nb.entries.slice());
      nb.entries = nb.entries.filter((e) => !nb.selected.includes(e));
      nb.selected = [];
      nb.focused = nb.entries[0] || null;
    }),
    item('undo', 'Undo', () => {
      if (nb.history.length) {
        nb.entries = nb.history.pop();
        nb.focused = nb.entries[0] || null;
      }
    }),
    item('expand-sections', 'Expand sections', () => {
      expandCalls += 1;
      if (collapsed) {
        collapsed = false;
        collapsedBanner.hidden = true;
        nb.entries.push(...nb.hiddenTail);
        nb.hiddenTail = [];
      }
    }),
  ];

  const onEvent = (ev) => {
    if (ev.type === 'copy') {
      ev.clipboardData.setData(IPYNB, JSON.stringify(nb.selected.map((e) => e.data)));
    }
    if (ev.type === 'paste') {
      pasteCalls += 1;
      if (ignorePaste) return;
      nb.history.push(nb.entries.slice());
      const pasted = JSON.parse(ev.clipboardData.getData(IPYNB)).map(makeCellEntry);
      const insertAt = pasteAtIndex !== null
        ? pasteAtIndex
        : (nb.focused ? nb.entries.indexOf(nb.focused) + 1 : nb.entries.length);
      nb.entries.splice(insertAt, 0, ...pasted);
    }
  };

  return { nb, menu, collapsedBanner, onEvent };
}

async function openAppendPanelWith(fake, fileCells, { dropOutputs = false } = {}) {
  const h = createHarness({ bodyChildren: fake.menu });
  h.body.onEvent = fake.onEvent;
  const realQsa = h.document.querySelectorAll.bind(h.document);
  h.document.querySelectorAll = (sel) => {
    if (sel.includes('.section-header')) return fake.collapsedBanner.hidden ? [] : [fake.collapsedBanner];
    if (sel.startsWith('.notebook-cell')) return fake.nb.entries.map((e) => e.el);
    return realQsa(sel);
  };
  const ui = mountToolbar(h);
  let panel = null;
  h.body.append = (n) => { panel = n; };

  ui.nbBtn.listeners.click();
  const fileInput = panel.find((n) => n.tagName === 'INPUT' && n.getAttribute('type') === 'file');
  fileInput.files = [{ name: 'extra.ipynb', text: async () => JSON.stringify({ nbformat: 4, cells: fileCells }) }];
  fileInput.listeners.change();
  await flushAsync(20);
  if (dropOutputs) {
    const cb = panel.find((n) => n.tagName === 'INPUT' && n.getAttribute('type') === 'checkbox');
    cb.checked = true;
  }
  const btn = panel.find((n) => n.tagName === 'BUTTON' && n.text === 'Append cells');
  assert.strictEqual(btn.getAttribute('disabled'), null, 'Append must be enabled after a valid file');
  btn.listeners.click();
  await flushAsync(500);
  const status = panel.find((n) => n.tagName === 'DIV' && /^(Done|Failed)/.test(n.textContent));
  return { h, panel, status: status ? status.textContent : '' };
}

test('append notebook focuses the last cell, keeps existing cells untouched, drops outputs when ticked, and saves backup', async () => {
  const oldCells = [
    { cell_type: 'markdown', metadata: {}, source: ['# existing 0'] },
    { cell_type: 'code', metadata: {}, source: ['a = 1'], outputs: [], execution_count: 1 },
  ];
  const extraCells = [
    { cell_type: 'markdown', metadata: {}, source: '## appended' },
    { cell_type: 'code', metadata: {}, source: ['print(a)'], outputs: [{ output_type: 'stream', name: 'stdout', text: ['1'] }], execution_count: 4 },
  ];
  const fake = createFakeInteractiveColabNotebook(oldCells);
  const originalIds = fake.nb.ids.slice();

  const { h, status } = await openAppendPanelWith(fake, extraCells, { dropOutputs: true });

  assert.match(status, /^Done: 2 → 4 cells \(\+2 appended\)/);
  assert.strictEqual(fake.nb.deleteCalls, 0, 'append must never delete existing cells');
  assert.strictEqual(JSON.stringify(fake.nb.ids.slice(0, 2)), JSON.stringify(originalIds), 'existing cell IDs stay first and untouched');
  assert.strictEqual(
    JSON.stringify(fake.nb.cells.map((c) => c.source)),
    JSON.stringify([['# existing 0'], ['a = 1'], '## appended', ['print(a)']]),
  );
  assert.strictEqual(fake.nb.cells[3].outputs.length, 0, 'Drop outputs checkbox applies to appended cells');
  assert.strictEqual(fake.nb.cells[3].execution_count, null);
  assert.strictEqual(h.store.replaceBackup.nbKey, '/drive/test123');
  assert.strictEqual(JSON.stringify(h.store.replaceBackup.cells), JSON.stringify(oldCells));
});

test('append notebook expands collapsed sections before focusing the true last cell', async () => {
  const visibleCells = [{ cell_type: 'markdown', metadata: {}, source: ['# Section 1'] }];
  const hiddenCells = [{ cell_type: 'code', metadata: {}, source: ['tail = 1'], outputs: [], execution_count: 1 }];
  const extraCells = [{ cell_type: 'code', metadata: {}, source: ['after_tail = 2'] }];
  const fake = createFakeInteractiveColabNotebook(visibleCells, { collapsedTailCells: hiddenCells });

  const { status } = await openAppendPanelWith(fake, extraCells);

  assert.match(status, /^Done: 2 → 3 cells \(\+1 appended\)/);
  assert.strictEqual(fake.nb.expandCalls, 1, 'View > Expand sections should run when a collapsed section is visible');
  assert.strictEqual(
    JSON.stringify(fake.nb.cells.map((c) => c.source)),
    JSON.stringify([['# Section 1'], ['tail = 1'], ['after_tail = 2']]),
  );
});

test('append notebook aborts before pasting if focusing the last cell fails', async () => {
  const oldCells = [
    { cell_type: 'code', metadata: {}, source: ['first = 1'], outputs: [], execution_count: 1 },
    { cell_type: 'code', metadata: {}, source: ['last = 2'], outputs: [], execution_count: 2 },
  ];
  const fake = createFakeInteractiveColabNotebook(oldCells, { refuseFocusLast: true });

  const { status } = await openAppendPanelWith(fake, [{ cell_type: 'code', metadata: {}, source: ['new_cell = 3'] }]);

  assert.match(status, /^Failed: could not focus the last cell\. Nothing was changed\./);
  assert.strictEqual(fake.nb.pasteCalls, 0, 'must not dispatch paste when last cell failed to focus');
  assert.strictEqual(fake.nb.cells.length, 2);
});

test('append notebook undoes when Colab pastes cells in the wrong position instead of the end', async () => {
  const oldCells = [
    { cell_type: 'code', metadata: {}, source: ['first = 1'], outputs: [], execution_count: 1 },
    { cell_type: 'code', metadata: {}, source: ['last = 2'], outputs: [], execution_count: 2 },
  ];
  // Simulate Colab inserting after cell 0 (index 1) instead of after the last cell (index 2).
  const fake = createFakeInteractiveColabNotebook(oldCells, { pasteAtIndex: 1 });

  const { status } = await openAppendPanelWith(fake, [{ cell_type: 'code', metadata: {}, source: ['misplaced = 3'] }]);

  assert.match(status, /^Failed: Colab pasted the cells in the wrong position instead of the end\. Reverted with Undo\./);
  assert.strictEqual(JSON.stringify(fake.nb.cells), JSON.stringify(oldCells));
});

test('append notebook into an empty notebook pastes directly without Select all', async () => {
  const fake = createFakeInteractiveColabNotebook([]);
  const extraCells = [
    { cell_type: 'markdown', metadata: {}, source: '# fresh' },
    { cell_type: 'code', metadata: {}, source: 'x = 42' },
  ];

  const { status } = await openAppendPanelWith(fake, extraCells);

  assert.match(status, /^Done: 0 → 2 cells \(\+2 appended\)\. Runtime untouched\.$/);
  assert.strictEqual(fake.nb.cells.length, 2);
});

test('append notebook reports clean failure when Colab ignores scripted paste', async () => {
  const oldCells = [{ cell_type: 'code', metadata: {}, source: ['keep = 1'], outputs: [], execution_count: 1 }];
  const fake = createFakeInteractiveColabNotebook(oldCells, { ignorePaste: true });

  const { status } = await openAppendPanelWith(fake, [{ cell_type: 'code', metadata: {}, source: ['ignored = 2'] }]);

  assert.match(status, /^Failed: Colab ignored the scripted paste \(0\/1 cells added\)\. Nothing was changed\./);
  assert.strictEqual(JSON.stringify(fake.nb.cells), JSON.stringify(oldCells));
});

function makeMwcAcceleratorOption(label, value, { checked = false, disabled = false, onSelect = null } = {}) {
  const inputAttrs = { type: 'radio', name: 'accelerator', 'aria-label': label, value };
  if (disabled) inputAttrs.disabled = '';
  const nativeInput = makeEl('INPUT', {
    attrs: inputAttrs,
    type: 'radio',
    checked,
    disabled,
    onClick() {
      if (disabled) return;
      radio.checked = true;
      radio.setAttribute('checked', '');
      nativeInput.checked = true;
      if (onSelect) onSelect();
    },
  });
  const radioAttrs = { name: 'accelerator', value };
  if (checked) radioAttrs.checked = '';
  if (disabled) radioAttrs.disabled = '';
  const radio = makeEl('MWC-RADIO', {
    attrs: radioAttrs,
    checked,
    disabled,
    shadowRoot: makeShadow([makeEl('DIV', { children: [nativeInput] })]),
    onClick() {
      if (disabled) return;
      radio.checked = true;
      radio.setAttribute('checked', '');
      nativeInput.checked = true;
      if (onSelect) onSelect();
    },
  });
  const ffAttrs = { label };
  if (disabled) ffAttrs.disabled = '';
  // Note: real Colab <mwc-formfield> shadow <label class="mdc-label"> has NO disabled attribute even when host is disabled.
  const shadowLabel = makeEl('LABEL', { classes: ['mdc-label'], text: label });
  const formfield = makeEl('MWC-FORMFIELD', {
    attrs: ffAttrs,
    disabled,
    shadowRoot: makeShadow([makeEl('DIV', { children: [shadowLabel] })]),
    children: [radio],
  });
  return { formfield, radio, nativeInput, shadowLabel };
}

test('real Colab md-dialog (0x0 host + shadow dialog) and mwc-formfield/mwc-radio select target GPU without false stop', async () => {
  let stage = 't4_connected';
  let a100Selected = false;
  let saveClicked = false;
  let reconnectClicked = false;

  const h = createHarness({
    storeInit: {
      notebookConfigs: {
        '/drive/test123': { targetGpus: 'A100, L4', intervalSec: 60, maxAttempts: 30, wantHighRam: true, idleDisconnectMin: 0 },
      },
    },
    sessionInit: {
      colab_notify_tab_retry_state: JSON.stringify({
        attempts: 0, maxAttempts: 30, baseMs: 60000, nextAt: 1_700_000_000_000 - 1000, savedAt: 1_700_000_000_000,
      }),
    },
  });

  function renderDom() {
    if (stage === 'disconnected') {
      const innerBtn = makeEl('BUTTON', { onClick() { reconnectClicked = true; } });
      const tb = makeEl('COLAB-TOOLBAR-BUTTON', {
        shadowRoot: makeShadow([makeEl('MD-TEXT-BUTTON', { shadowRoot: makeShadow([innerBtn]) })]),
        children: [makeEl('DIV', { text: 'Connect A100 High-RAM' })],
      });
      h.setBody([makeEl('COLAB-CONNECT-BUTTON', { shadowRoot: makeShadow([tb]) })]);
      return;
    }

    const menuTrigger = makeEl('MD-TEXT-BUTTON', {
      id: 'runtime-options',
      text: 'T4 (Python 3)',
      onClick() { stage = 'menu_open'; renderDom(); },
    });
    const statusHost = makeEl('COLAB-RUNTIME-STATUS', { shadowRoot: makeShadow([menuTrigger]) });
    const usageHost = makeEl('COLAB-USAGE-DISPLAY', { text: 'RAM GPU RAM Disk' });
    const children = [statusHost, usageHost];

    if (stage === 'menu_open') {
      children.push(makeEl('DIV', {
        attrs: { role: 'menuitem', command: 'change-runtime-type' },
        text: 'Change runtime type',
        onClick() { stage = 'dialog_open'; renderDom(); },
      }));
    }

    if (stage === 'dialog_open') {
      const a100Opt = makeMwcAcceleratorOption('A100 GPU', 'GPU,A100', {
        checked: a100Selected,
        onSelect() { a100Selected = true; },
      });
      const l4Opt = makeMwcAcceleratorOption('L4 GPU', 'GPU,L4', { checked: !a100Selected });
      const h100Opt = makeMwcAcceleratorOption('H100 GPU', 'GPU,H100', { disabled: true });
      const selector = makeEl('COLAB-RUNTIME-ATTRIBUTES-SELECTOR', {
        shadowRoot: makeShadow([
          makeEl('LABEL', { text: 'Hardware accelerator' }),
          makeEl('DIV', { children: [a100Opt.formfield, l4Opt.formfield, h100Opt.formfield] }),
        ]),
      });
      const saveBtn = makeEl('MD-FILLED-BUTTON', {
        text: 'Save',
        shadowRoot: makeShadow([makeEl('BUTTON', { onClick() { saveClicked = true; stage = 'disconnected'; renderDom(); } })]),
      });
      const cancelBtn = makeEl('MD-TEXT-BUTTON', {
        text: 'Cancel',
        shadowRoot: makeShadow([makeEl('BUTTON', {})]),
      });
      // Simulate real Material Web <md-dialog>: host has 0x0 rect, while top-layer shadow <dialog open> is visible
      // and exposes slotted headline text via innerText.
      const innerDialog = makeEl('DIALOG', {
        open: true,
        attrs: { role: 'alertdialog', open: '' },
        rect: { width: 480, height: 520 },
        text: 'Change runtime type',
      });
      const mdDialog = makeEl('MD-DIALOG', {
        attrs: { open: '', type: 'alert' },
        rect: { width: 0, height: 0 },
        shadowRoot: makeShadow([innerDialog]),
        children: [
          makeEl('DIV', { attrs: { slot: 'headline' }, text: 'Change runtime type' }),
          makeEl('FORM', { attrs: { slot: 'content' }, children: [selector] }),
          makeEl('DIV', { attrs: { slot: 'actions' }, children: [cancelBtn, saveBtn] }),
        ],
      });
      children.push(mdDialog);
    }

    h.setBody(children);
  }

  renderDom();
  h.tick();
  h.advance(180_000);
  h.tick();
  await flushAsync(250);

  assert.strictEqual(a100Selected, true, 'must find and select A100 inside md-dialog light DOM + mwc-formfield');
  assert.strictEqual(saveClicked, true, 'must click slotted Save button inside md-dialog');
  assert.strictEqual(reconnectClicked, true, 'must reconnect after switching runtime');
  assert.strictEqual(
    h.webhooks.some((w) => /GPU retry stopped/.test(w.content)),
    false,
    'must not stop retry with unavailable/disabled'
  );
});

test('genuinely disabled mwc-formfield GPU (H100) is not falsely clicked via shadow label and stops cleanly', async () => {
  let stage = 't4_connected';
  let cancelClicked = false;
  let h100ShadowLabelClicks = 0;

  const h = createHarness({
    storeInit: {
      notebookConfigs: {
        '/drive/test123': { targetGpus: 'H100', intervalSec: 60, maxAttempts: 30, wantHighRam: false, idleDisconnectMin: 0 },
      },
    },
    sessionInit: {
      colab_notify_tab_retry_state: JSON.stringify({
        attempts: 0, maxAttempts: 30, baseMs: 60000, nextAt: 1_700_000_000_000 - 1000, savedAt: 1_700_000_000_000,
      }),
    },
  });

  function renderDom() {
    const menuTrigger = makeEl('MD-TEXT-BUTTON', {
      id: 'runtime-options',
      text: 'T4 (Python 3)',
      onClick() { stage = 'menu_open'; renderDom(); },
    });
    const statusHost = makeEl('COLAB-RUNTIME-STATUS', { shadowRoot: makeShadow([menuTrigger]) });
    const usageHost = makeEl('COLAB-USAGE-DISPLAY', { text: 'RAM GPU RAM Disk' });
    const children = [statusHost, usageHost];

    if (stage === 'menu_open') {
      children.push(makeEl('DIV', {
        attrs: { role: 'menuitem', command: 'change-runtime-type' },
        text: 'Change runtime type',
        onClick() { stage = 'dialog_open'; renderDom(); },
      }));
    }

    if (stage === 'dialog_open') {
      const cpuOpt = makeMwcAcceleratorOption('CPU', '');
      const l4Opt = makeMwcAcceleratorOption('L4 GPU', 'GPU,L4');
      const h100Opt = makeMwcAcceleratorOption('H100 GPU', 'GPU,H100', { disabled: true });
      h100Opt.shadowLabel.onClick = () => { h100ShadowLabelClicks += 1; };
      const selector = makeEl('COLAB-RUNTIME-ATTRIBUTES-SELECTOR', {
        shadowRoot: makeShadow([
          makeEl('LABEL', { text: 'Hardware accelerator' }),
          makeEl('DIV', { children: [cpuOpt.formfield, l4Opt.formfield, h100Opt.formfield] }),
        ]),
      });
      const cancelBtn = makeEl('MD-TEXT-BUTTON', {
        text: 'Cancel',
        shadowRoot: makeShadow([makeEl('BUTTON', { onClick() { cancelClicked = true; stage = 't4_connected'; renderDom(); } })]),
      });
      const innerDialog = makeEl('DIALOG', {
        open: true,
        attrs: { role: 'alertdialog', open: '' },
        rect: { width: 480, height: 520 },
        text: 'Change runtime type',
      });
      children.push(makeEl('MD-DIALOG', {
        attrs: { open: '', type: 'alert' },
        rect: { width: 0, height: 0 },
        shadowRoot: makeShadow([innerDialog]),
        children: [
          makeEl('DIV', { attrs: { slot: 'headline' }, text: 'Change runtime type' }),
          makeEl('FORM', { attrs: { slot: 'content' }, children: [selector] }),
          makeEl('DIV', { attrs: { slot: 'actions' }, children: [cancelBtn] }),
        ],
      }));
    }

    h.setBody(children);
  }

  renderDom();
  h.tick();
  h.advance(180_000);
  h.tick();
  await flushAsync(250);

  assert.strictEqual(h100ShadowLabelClicks, 0, 'must not click shadow label of disabled mwc-formfield');
  assert.strictEqual(cancelClicked, true, 'must close md-dialog via slotted Cancel button');
  assert.strictEqual(
    h.webhooks.some((w) => /GPU retry stopped/.test(w.content) && /H100.*unavailable\/disabled/.test(w.embeds[0].description)),
    true,
    'must stop retry when options rendered and target GPU is genuinely disabled'
  );
});

test('delayed accelerator options in Change runtime type wait instead of falsely stopping', async () => {
  let stage = 't4_connected';
  let optionsReady = false;
  let l4Selected = false;
  let saveClicked = false;

  const h = createHarness({
    storeInit: {
      notebookConfigs: {
        '/drive/test123': { targetGpus: 'L4', intervalSec: 60, maxAttempts: 30, wantHighRam: false, idleDisconnectMin: 0 },
      },
    },
    sessionInit: {
      colab_notify_tab_retry_state: JSON.stringify({
        attempts: 0, maxAttempts: 30, baseMs: 60000, nextAt: 1_700_000_000_000 - 1000, savedAt: 1_700_000_000_000,
      }),
    },
  });

  function renderDom() {
    if (stage === 'disconnected') {
      const tb = makeEl('COLAB-TOOLBAR-BUTTON', {
        shadowRoot: makeShadow([makeEl('MD-TEXT-BUTTON', { shadowRoot: makeShadow([makeEl('BUTTON', {})]) })]),
        children: [makeEl('DIV', { text: 'Connect L4' })],
      });
      h.setBody([makeEl('COLAB-CONNECT-BUTTON', { shadowRoot: makeShadow([tb]) })]);
      return;
    }

    const menuTrigger = makeEl('MD-TEXT-BUTTON', {
      id: 'runtime-options',
      text: 'T4 (Python 3)',
      onClick() { stage = 'menu_open'; renderDom(); },
    });
    const statusHost = makeEl('COLAB-RUNTIME-STATUS', { shadowRoot: makeShadow([menuTrigger]) });
    const usageHost = makeEl('COLAB-USAGE-DISPLAY', { text: 'RAM GPU RAM Disk' });
    const children = [statusHost, usageHost];

    if (stage === 'menu_open') {
      children.push(makeEl('DIV', {
        attrs: { role: 'menuitem', command: 'change-runtime-type' },
        text: 'Change runtime type',
        onClick() {
          stage = 'dialog_open';
          optionsReady = false;
          renderDom();
          // Simulate Lit async render of <colab-runtime-attributes-selector> after dialog opens.
          setTimeout(() => {
            optionsReady = true;
            renderDom();
          }, 15);
        },
      }));
    }

    if (stage === 'dialog_open') {
      const selectorChildren = optionsReady
        ? [makeMwcAcceleratorOption('L4 GPU', 'GPU,L4', { onSelect() { l4Selected = true; } }).formfield]
        : [];
      const selector = makeEl('COLAB-RUNTIME-ATTRIBUTES-SELECTOR', {
        shadowRoot: makeShadow(selectorChildren),
      });
      const saveBtn = makeEl('MD-FILLED-BUTTON', {
        text: 'Save',
        shadowRoot: makeShadow([makeEl('BUTTON', { onClick() { saveClicked = true; stage = 'disconnected'; renderDom(); } })]),
      });
      children.push(makeEl('MD-DIALOG', {
        attrs: { open: '' },
        children: [
          makeEl('DIV', { attrs: { slot: 'headline' }, text: 'Change runtime type' }),
          makeEl('FORM', { attrs: { slot: 'content' }, children: [selector] }),
          makeEl('DIV', { attrs: { slot: 'actions' }, children: [saveBtn] }),
        ],
      }));
    }

    h.setBody(children);
  }

  renderDom();
  h.tick();
  h.advance(180_000);
  h.tick();
  await flushAsync(250);

  assert.strictEqual(l4Selected, true, 'must wait for async accelerator options to render');
  assert.strictEqual(saveClicked, true);
  assert.strictEqual(h.webhooks.some((w) => /GPU retry stopped/.test(w.content)), false);
});

test('no-op Save on downgraded T4 (when L4 is already checked in Change runtime type) falls back to Disconnect and delete runtime', async () => {
  let stage = 't4_connected';
  let saveClicked = false;
  let disconnectClicked = false;
  let reconnectClicked = false;

  const h = createHarness({
    storeInit: {
      notebookConfigs: {
        '/drive/test123': { targetGpus: 'L4', intervalSec: 60, maxAttempts: 30, wantHighRam: true, idleDisconnectMin: 0 },
      },
    },
    sessionInit: {
      colab_notify_tab_retry_state: JSON.stringify({
        attempts: 0, maxAttempts: 30, baseMs: 60000, nextAt: 1_700_000_000_000 - 1000, savedAt: 1_700_000_000_000,
      }),
    },
  });

  function renderDom() {
    if (stage === 'disconnected') {
      const innerBtn = makeEl('BUTTON', { onClick() { reconnectClicked = true; } });
      const tb = makeEl('COLAB-TOOLBAR-BUTTON', {
        shadowRoot: makeShadow([makeEl('MD-TEXT-BUTTON', { shadowRoot: makeShadow([innerBtn]) })]),
        children: [makeEl('DIV', { text: 'Connect L4 High-RAM' })],
      });
      h.setBody([makeEl('COLAB-CONNECT-BUTTON', { shadowRoot: makeShadow([tb]) })]);
      return;
    }

    const menuTrigger = makeEl('MD-TEXT-BUTTON', {
      id: 'runtime-options',
      text: 'T4 (Python 3)',
      onClick() { stage = 'menu_open'; renderDom(); },
    });
    const statusHost = makeEl('COLAB-RUNTIME-STATUS', { shadowRoot: makeShadow([menuTrigger]) });
    const usageHost = makeEl('COLAB-USAGE-DISPLAY', { text: 'RAM GPU RAM Disk' });
    const children = [statusHost, usageHost];

    if (stage === 'menu_open') {
      children.push(makeEl('DIV', {
        attrs: { role: 'menuitem', command: 'change-runtime-type' },
        text: 'Change runtime type',
        onClick() { stage = 'dialog_open'; renderDom(); },
      }));
      children.push(makeEl('DIV', {
        attrs: { role: 'menuitem', command: 'disconnect-and-delete-runtime' },
        text: 'Disconnect and delete runtime',
        onClick() {
          disconnectClicked = true;
          stage = 'disconnected';
          renderDom();
        },
      }));
    }

    if (stage === 'dialog_open') {
      const l4Opt = makeMwcAcceleratorOption('L4 GPU', 'GPU,L4', { checked: true });
      const highRam = makeEl('MD-SWITCH', {
        attrs: { 'data-aria-label': 'High-RAM', selected: '', disabled: '' },
        selected: true,
        disabled: true,
      });
      const selector = makeEl('COLAB-RUNTIME-ATTRIBUTES-SELECTOR', {
        shadowRoot: makeShadow([
          makeEl('LABEL', { text: 'Hardware accelerator' }),
          makeEl('DIV', { children: [l4Opt.formfield] }),
          highRam,
        ]),
      });
      // Exact dump.html behavior: Save is enabled even when L4 is already checked, and clicking Save closes dialog without disconnecting T4.
      const saveBtn = makeEl('MD-FILLED-BUTTON', {
        text: 'Save',
        shadowRoot: makeShadow([makeEl('BUTTON', { onClick() { saveClicked = true; stage = 't4_connected'; renderDom(); } })]),
      });
      children.push(makeEl('MD-DIALOG', {
        attrs: { open: '' },
        children: [
          makeEl('DIV', { attrs: { slot: 'headline' }, text: 'Change runtime type' }),
          makeEl('FORM', { attrs: { slot: 'content' }, children: [selector] }),
          makeEl('DIV', { attrs: { slot: 'actions' }, children: [saveBtn] }),
        ],
      }));
    }

    h.setBody(children);
  }

  renderDom();
  h.tick();
  h.advance(180_000);
  h.tick();
  await flushAsync(300);

  assert.strictEqual(saveClicked, true, 'clicks enabled Save button');
  assert.strictEqual(disconnectClicked, true, 'falls back to Disconnect and delete runtime when Save kept T4 connected');
  assert.strictEqual(reconnectClicked, true, 'reconnects to L4 after disconnecting T4');
});

test('toolbar: one button toggles GPU retry with the saved target, re-mounts after a Colab re-render, and shows why it stopped', () => {
  const notebookConfigs = { '/drive/test123': { targetGpus: 'L4', intervalSec: 45, maxAttempts: 7 } };
  const h = createHarness({ storeInit: { notebookConfigs } });
  const ui = mountToolbar(h);
  assert.strictEqual(ui.toolbar.kids.indexOf(ui.host), ui.toolbar.kids.indexOf(ui.connect) - 1, 'sits directly left of Connect');
  assert.strictEqual(ui.retryBtn.getAttribute('aria-pressed'), 'false');

  h.setPrompt(null); // a saved target must not need the prompt
  ui.retryBtn.listeners.click();
  assert.strictEqual(ui.retryBtn.getAttribute('aria-pressed'), 'true');
  assert.match(ui.label.textContent, /^GPU 0\/7 • 3s$/);
  assert.match(ui.toast.textContent, /^GPU retry on: L4, up to 7 tries, about every 45s$/);
  assert.strictEqual(h.alerts.length, 0);

  ui.toolbar.kids = [ui.connect];
  ui.host.parentElement = null;
  h.advance(6000);
  h.syncUi();
  assert.strictEqual(ui.toolbar.kids[0], ui.host);
  assert.strictEqual(ui.toast.textContent, '');

  h.setBody([
    makeEl('COLAB-RUNTIME-STATUS', { text: 'L4 (Python 3)' }),
    makeEl('COLAB-USAGE-DISPLAY', { text: 'RAM GPU RAM Disk' }),
  ]);
  h.tick();
  assert.strictEqual(ui.retryBtn.getAttribute('aria-pressed'), 'false');
  assert.match(ui.toast.textContent, /^GPU retry off: claimed L4/);
});

test('toolbar: first use opens the retry menu; picks are saved in order and survive Colab\'s own High-RAM badge', () => {
  const h = createHarness({ bodyChildren: [makeEl('COLAB-CONNECT-BUTTON', { text: 'Connect T4' })] });
  const ui = mountToolbar(h);
  ui.retryBtn.listeners.click();
  assert.strictEqual(ui.retryBtn.getAttribute('aria-pressed'), 'false', 'no target yet: ask, do not start');
  assert.strictEqual(ui.menu.hidden, false);

  ui.pick('A100');
  ui.pick('L4');
  ui.pick('High-RAM');
  ui.pick('60s');
  ui.pick('10 tries');
  h.tick(); // the disconnected badge has no High-RAM; it must not undo the user's choice
  const cfg = h.store.notebookConfigs['/drive/test123'];
  assert.strictEqual(cfg.targetGpus, 'A100, L4');
  assert.strictEqual(cfg.wantHighRam, true);
  assert.strictEqual(cfg.intervalSec, 60);
  assert.strictEqual(cfg.maxAttempts, 10);

  ui.pick('Start GPU retry');
  assert.strictEqual(ui.retryBtn.getAttribute('aria-pressed'), 'true');
  assert.match(ui.label.textContent, /^GPU 0\/10/);
  assert.strictEqual(ui.menu.hidden, true);
});

test('toolbar: off/on while a runtime switch is in flight does not start a second one', async () => {
  let opened = 0;
  const notebookConfigs = { '/drive/test123': { targetGpus: 'L4', intervalSec: 30, maxAttempts: 30 } };
  const h = createHarness({
    storeInit: { notebookConfigs },
    bodyChildren: [
      makeEl('COLAB-RUNTIME-STATUS', {
        shadowRoot: makeShadow([makeEl('MD-TEXT-BUTTON', { id: 'runtime-options', text: 'T4 (Python 3)', onClick() { opened += 1; } })]),
      }),
      makeEl('COLAB-USAGE-DISPLAY', { text: 'RAM GPU RAM Disk' }),
    ],
  });
  const ui = mountToolbar(h);
  h.tick(); // T4 is already known before the user turns retry on
  ui.retryBtn.listeners.click();
  h.advance(4000);
  h.tick();
  assert.strictEqual(opened, 1);
  ui.retryBtn.listeners.click();
  ui.retryBtn.listeners.click();
  h.advance(4000);
  h.tick();
  assert.strictEqual(opened, 1, 'the in-flight step still owns the runtime menu');
  assert.match(ui.label.textContent, /working$/);
  ui.retryBtn.listeners.click();
  await flushAsync(300);
});

test('a running cell (class only, label still "Run cell", even in a collapsed section) blocks Auto-off and stops retry', () => {
  const h = autoOffHarness(2);
  const hidden = runButton('running');
  hidden.hidden = true;
  h.setBody([...CONNECTED_L4(), hidden]);
  const ui = mountToolbar(h);
  for (let i = 0; i < 60; i += 1) {
    h.tick();
    h.advance(60_000);
  }
  assert.strictEqual(h.webhooks.length, 1, 'only the GPU message after an hour of training');
  assert.doesNotMatch(h.document.title, /Auto-off/);

  h.setBody([makeEl('COLAB-RUNTIME-STATUS', { text: 'T4 (Python 3)' }), CONNECTED_L4()[1], runButton('pending')]);
  ui.retryBtn.listeners.click();
  h.tick();
  assert.strictEqual(ui.retryBtn.getAttribute('aria-pressed'), 'false');
});

test('run finished: one message says so and announces Auto-off, then is edited when the user comes back', () => {
  const h = autoOffHarness(5);
  const ui = mountToolbar(h);
  h.setBody([...CONNECTED_L4(), runButton('running')]);
  h.tick();
  h.advance(133 * 60_000);
  h.setBody(CONNECTED_L4());
  h.tick();
  assert.strictEqual(h.webhooks.length, 1, 'wait for a second look before calling it finished');
  h.advance(5000);
  h.tick();
  h.syncUi();
  assert.strictEqual(h.webhooks.length, 2);
  assert.strictEqual(h.webhooks[1].content, '✅ Finished in 2h13 · emb_probe_v2 <@123>');
  assert.match(h.webhooks[1].embeds[0].description, /^Auto-off disconnects the runtime <t:\d+:R> and deletes files in \/content/);
  assert.match(h.webhooks[1].embeds[0].footer.text, /^L4/);
  assert.strictEqual(ui.offLabel.textContent, 'Off in 5:00');

  h.dispatch('pointermove', { isTrusted: true });
  const edit = h.webhookReqs[2];
  assert.strictEqual(edit.method, 'PATCH');
  assert.match(edit.url, /\/webhooks\/test\/abc\/messages\/777\?with_components=true$/);
  assert.strictEqual(h.webhooks[2].content, '✅ Finished in 2h13 · emb_probe_v2');
  assert.match(h.webhooks[2].embeds[0].description, /^Auto-off cancelled/);
  h.syncUi();
  assert.strictEqual(ui.offLabel.textContent, 'Auto-off 5m');
});

test('run failed: names the failing cell and its heading; no message when the user is watching', () => {
  const cells = [
    makeEl('DIV', { id: 'cell-a', attrs: { 'aria-label': 'Cell 0: Text cell: Train probe' } }),
    makeEl('DIV', { id: 'cell-b', attrs: { 'aria-label': 'Cell 1: Code cell: ' } }),
    makeEl('DIV', { id: 'cell-c', attrs: { 'aria-label': 'Cell 2: Code cell: ' } }),
  ];
  const runOnce = (watching) => {
    const h = autoOffHarness(0);
    const realQsa = h.document.querySelectorAll.bind(h.document);
    h.document.querySelectorAll = (sel) => (sel.startsWith('.notebook-cell') ? cells : realQsa(sel));
    // cell-b failed in an earlier run and must not be blamed for this one
    h.setBody([...CONNECTED_L4(), runButton('error', cells[1]), runButton('running', cells[2])]);
    h.tick();
    h.advance(5 * 60_000);
    h.setBody([...CONNECTED_L4(), runButton('error', cells[1]), runButton('error', cells[2])]);
    h.tick();
    h.advance(5000);
    if (watching) h.dispatch('keydown', { isTrusted: true });
    h.tick();
    return h.webhooks.slice(1);
  };
  const [msg] = runOnce(false);
  assert.match(msg.content, /^❌ Failed after 5m · emb_probe_v2/);
  assert.strictEqual(msg.embeds[0].description, 'Error in cell 3 (Train probe).');
  assert.strictEqual(runOnce(true).length, 0);
});

test('Auto-off waits at least 30 min when nothing has run since connecting', () => {
  const h = autoOffHarness(5);
  h.tick();
  h.advance(27 * 60_000);
  h.tick();
  assert.strictEqual(h.webhooks.length, 1);
  h.advance(60_000);
  h.tick();
  assert.match(h.webhooks[1].content, /^⏳ Auto-off in 2 min/);
});

test('a Drive permission dialog left unanswered is reported once', () => {
  const h = autoOffHarness(0);
  h.setBody([...CONNECTED_L4(), runButton('running'), makeEl('MD-DIALOG', {
    open: true,
    attrs: { role: 'dialog', open: '' },
    text: 'Permit this notebook to access your Google Drive files?',
  })]);
  for (let i = 0; i < 10; i += 1) {
    h.tick();
    h.advance(5000);
  }
  assert.strictEqual(h.webhooks.filter((w) => /^🔐 Waiting for your permission/.test(w.content)).length, 1);
});

test('a GPU hunt keeps one silent message and edits it, instead of posting every wrong GPU', () => {
  const h = createHarness({ storeInit: { notebookConfigs: { '/drive/test123': { targetGpus: 'L4' } } } });
  h.setWebhookReply(discordReply);
  const ui = mountToolbar(h);
  ui.retryBtn.listeners.click();
  const disconnected = [makeEl('COLAB-CONNECT-BUTTON', { text: 'Connecting' })];
  for (const gpu of ['T4', 'T4', 'L4']) {
    h.setBody(disconnected);
    h.tick();
    h.advance(1000);
    h.setBody([makeEl('COLAB-RUNTIME-STATUS', { text: `${gpu} (Python 3)` }), CONNECTED_L4()[1]]);
    h.tick();
    h.advance(1000);
  }
  assert.strictEqual(h.webhookReqs.map((r) => r.method).join(), 'POST,PATCH,PATCH,POST');
  assert.strictEqual(h.webhooks[0].flags, 4096);
  assert.doesNotMatch(h.webhooks[0].content, /<@123>/);
  assert.match(h.webhooks[2].content, /^🔎 Found L4/);
  assert.match(h.webhooks[3].content, /^🟢 L4 ready .*<@123>$/);
});

test('desktop notifications: stand in when no webhook is set, otherwise follow the user choice', () => {
  const h = createHarness();
  h.store.webhook = '';
  h.menus['Send test notification']();
  assert.strictEqual(h.webhooks.length, 0);
  assert.strictEqual(h.desktop.length, 1);
  assert.match(h.desktop[0].text, /^emb_probe_v2\.ipynb\n/);
  h.desktop[0].onclick();
  assert.strictEqual(h.focused, 1);

  h.store.webhook = 'https://discord.com/api/webhooks/1/x';
  h.menus['Send test notification']();
  assert.deepStrictEqual([h.webhooks.length, h.desktop.length], [1, 1]);

  h.menus['Toggle desktop notifications']();
  h.menus['Send test notification']();
  assert.deepStrictEqual([h.webhooks.length, h.desktop.length], [2, 2]);

  h.store.webhook = '';
  h.menus['Toggle desktop notifications']();
  h.menus['Send test notification']();
  assert.deepStrictEqual([h.webhooks.length, h.desktop.length], [2, 2]);
});

test('desktop Auto-off warning shows a plain time instead of Discord markup', () => {
  const h = autoOffHarness(5);
  h.store.desktopNotify = true;
  h.tick();
  h.advance(28 * 60_000);
  h.tick();
  const warning = h.desktop.find((n) => /^⏳ Auto-off/.test(n.title));
  assert.match(warning.text, /disconnects the runtime at .*\d/);
  assert.doesNotMatch(warning.text, /<t:/);
});

test('GPU retry spends no tries while offline and waits for Colab to settle once back online', () => {
  const h = createHarness({ storeInit: { notebookConfigs: { '/drive/test123': { targetGpus: 'L4' } } } });
  const button = makeEl('BUTTON', { text: 'Connect L4' });
  h.setBody([makeEl('COLAB-CONNECT-BUTTON', { children: [button] })]);
  const ui = mountToolbar(h);
  ui.retryBtn.listeners.click();
  h.navigator.onLine = false;
  for (let i = 0; i < 20; i += 1) {
    h.advance(5000);
    h.tick();
  }
  h.syncUi();
  assert.strictEqual(button.clicked, 0);
  assert.match(ui.label.textContent, /0\/30 • offline/);

  h.navigator.onLine = true;
  h.tick();
  h.advance(25_000);
  h.tick();
  assert.strictEqual(button.clicked, 0);
  h.advance(6000);
  h.tick();
  assert.strictEqual(button.clicked, 1);
});
