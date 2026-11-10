  // ───── Tauri runtime for main/preload.js ────────────────────────────────────────────────────
  // Spliced into renderer/stage-tauri.js by scripts/stage-web.js. It gives preload.js the three things
  // it takes from require('electron'), built on Tauri instead:
  //   contextBridge.exposeInMainWorld  puts the API on window;
  //   ipcRenderer.invoke / on / removeListener  go through the Rust command stage_call and this
  //     window's own event listeners (events Rust sends to one window reach only that window);
  //   webUtils.getPathForFile  returns '' for now (step 4 restores real paths for dropped files).
  // It also takes over the work main.js does in 'before-input-event': Ctrl +/-/0 zoom, and in main
  // windows Ctrl+W / Ctrl+T / Ctrl+1-9 tab keys, unless a terminal has focus.
  const T = window.__TAURI_INTERNALS__;
  const LABEL = (T.metadata && T.metadata.currentWebview && T.metadata.currentWebview.label) || 'main';
  const KIND = LABEL.replace(/-\d+$/, ''); // main, main-2, agents, github

  // IPC payloads are JSON: typed arrays (attachment bytes) travel as plain number arrays.
  function plain(v) {
    if (ArrayBuffer.isView(v)) return Array.from(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    if (v instanceof ArrayBuffer) return Array.from(new Uint8Array(v));
    if (Array.isArray(v)) return v.map(plain);
    if (v && typeof v === 'object' && Object.getPrototypeOf(v) === Object.prototype) {
      const o = {};
      for (const k of Object.keys(v)) o[k] = plain(v[k]);
      return o;
    }
    return v;
  }

  // Channel -> Map(handler -> Promise<unlisten>), plus channels raised inside this page (stage:key, stage:zoom).
  const listeners = new Map();
  function local(ch, value) {
    const hs = listeners.get(ch);
    if (hs) for (const h of [...hs.keys()]) h(null, value);
  }
  let termFocused = false;

  // Bytes come back as { $bytes: base64 } (src-tauri/src/ipc.rs bytes_out): a Uint8Array again, as Electron sent.
  function revive(v) {
    if (Array.isArray(v)) return v.map(revive);
    if (v && typeof v === 'object') {
      const keys = Object.keys(v);
      if (keys.length === 1 && keys[0] === '$bytes' && typeof v.$bytes === 'string') {
        const s = atob(v.$bytes);
        const u = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i);
        return u;
      }
      for (const k of keys) v[k] = revive(v[k]);
    }
    return v;
  }

  const ipcRenderer = {
    invoke(ch, ...args) {
      if (ch === 'term:focus') termFocused = !!args[0];
      return T.invoke('stage_call', { ch, args: plain(args) }).then(revive);
    },
    on(ch, h) {
      if (!listeners.has(ch)) listeners.set(ch, new Map());
      const off = T.invoke('plugin:event|listen', {
        event: ch,
        target: { kind: 'WebviewWindow', label: LABEL },
        handler: T.transformCallback((e) => h(null, e.payload)),
      }).then((id) => () => T.invoke('plugin:event|unlisten', { event: ch, eventId: id }));
      listeners.get(ch).set(h, off);
    },
    removeListener(ch, h) {
      const hs = listeners.get(ch);
      const off = hs && hs.get(h);
      if (!off) return;
      hs.delete(h);
      off.then((f) => f()).catch(() => {});
    },
  };

  // ───── File paths (webUtils.getPathForFile) ────────────────────────────────────────────────────
  // getPathForFile is synchronous, and only the native side knows a File's disk path. So a drop, a paste
  // or a file picker's change is held back in the capture phase, its files go to Rust
  // (postMessageWithAdditionalObjects; src-tauri/src/filepaths.rs answers with "cdt:file-paths"), and the
  // event is dispatched again once the paths are known. '' for data with no file (a clipboard screenshot).
  const filePath = new WeakMap();
  const fileKey = (f) => `${f.name}|${f.size}|${f.lastModified}|${f.type}`;
  const pathByKey = new Map();
  const replaying = new WeakSet();
  let seq = 0;
  const waiting = new Map();
  ipcRenderer.on('cdt:file-paths', (_e, p) => {
    const done = waiting.get(p.id);
    if (done) { waiting.delete(p.id); done(p.paths || []); }
  });
  function resolvePaths(files) {
    const wv = window.chrome && window.chrome.webview;
    if (!files.length || !wv || !wv.postMessageWithAdditionalObjects) return Promise.resolve();
    const id = String(++seq);
    return new Promise((resolve) => {
      const timer = setTimeout(() => { waiting.delete(id); resolve([]); }, 3000);
      waiting.set(id, (paths) => { clearTimeout(timer); resolve(paths); });
      try { wv.postMessageWithAdditionalObjects(`cdt-file-paths:${id}`, files); } catch (_) { clearTimeout(timer); waiting.delete(id); resolve([]); }
    }).then((paths) => {
      files.forEach((f, i) => { const p = paths[i] || ''; filePath.set(f, p); pathByKey.set(fileKey(f), p); });
    });
  }
  function hold(type, filesOf, again) {
    window.addEventListener(type, (e) => {
      if (replaying.has(e)) return;
      const files = filesOf(e);
      if (!files.length || files.every((f) => filePath.has(f))) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const target = e.target;
      resolvePaths(files).then(() => {
        const ev = again(e, files);
        replaying.add(ev);
        target.dispatchEvent(ev);
      });
    }, true);
  }
  const listOf = (dt) => [...((dt && dt.files) || [])];
  const transfer = (files) => { const dt = new DataTransfer(); for (const f of files) dt.items.add(f); return dt; };
  hold('drop', (e) => listOf(e.dataTransfer), (e, files) => new DragEvent('drop', {
    bubbles: true, cancelable: true, composed: true, clientX: e.clientX, clientY: e.clientY, dataTransfer: transfer(files),
  }));
  hold('paste', (e) => listOf(e.clipboardData), (e, files) => {
    const dt = transfer(files);
    for (const t of (e.clipboardData ? e.clipboardData.types : [])) {
      if (t !== 'Files') { try { dt.setData(t, e.clipboardData.getData(t)); } catch (_) { /* not copyable */ } }
    }
    return new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: dt });
  });
  hold('change', (e) => (e.target && e.target.type === 'file' ? [...(e.target.files || [])] : []), () => new Event('change', { bubbles: true }));
  const getPathForFile = (f) => (filePath.has(f) ? filePath.get(f) : (pathByKey.get(fileKey(f)) || ''));
  // ─────────────────────────────────────────────────────────

  const electron = {
    contextBridge: { exposeInMainWorld: (key, api) => { window[key] = api; } },
    ipcRenderer,
    webUtils: { getPathForFile },
  };
  function stageTauriRequire(name) {
    if (name !== 'electron') throw new Error(`stage-tauri: cannot require ${name}`);
    return electron;
  }

  // ───── Window chrome ────────────────────────────────────────────────────
  // Electron syncs document.title to the window (taskbar) title; Tauri does not.
  const win = (cmd, args) => T.invoke(`plugin:window|${cmd}`, { label: LABEL, ...(args || {}) });
  function syncTitle() { if (document.title) win('set_title', { value: document.title }).catch(() => {}); }
  document.addEventListener('DOMContentLoaded', () => {
    syncTitle();
    const t = document.querySelector('title');
    if (t) new MutationObserver(syncTitle).observe(t, { childList: true, characterData: true, subtree: true });
  });

  // Main windows are frameless at the top: Electron let Windows draw min / max / close over the page's
  // title bar (titleBarOverlay #181818 / #cccccc, 32 px). Here the shim draws the same three buttons.
  // Dragging and double-click-to-maximize come from the page's own -webkit-app-region: drag (WebView2
  // non-client region support, enabled by the Rust side).
  if (KIND === 'main') {
    const CAPTION_W = 138;
    const css = `
      .cdt-caption { position: fixed; top: 0; right: 0; height: 32px; display: flex; z-index: 2147483647; background: #181818; -webkit-app-region: no-drag; }
      .cdt-caption button { width: 46px; height: 32px; border: 0; margin: 0; padding: 0; background: transparent; color: #cccccc; display: grid; place-items: center; cursor: default; outline: none; }
      .cdt-caption button:hover { background: rgba(255,255,255,0.08); }
      .cdt-caption button:active { background: rgba(255,255,255,0.14); }
      .cdt-caption button.close:hover { background: #c42b1c; color: #fff; }
      .cdt-caption svg { width: 10px; height: 10px; fill: none; stroke: currentColor; stroke-width: 1; shape-rendering: crispEdges; }
      .titlebar { padding-right: ${CAPTION_W + 8}px !important; }`;
    const ICON = {
      min: '<svg viewBox="0 0 10 10"><path d="M0 5.5h10"/></svg>',
      max: '<svg viewBox="0 0 10 10"><rect x="0.5" y="0.5" width="9" height="9"/></svg>',
      restore: '<svg viewBox="0 0 10 10"><rect x="0.5" y="2.5" width="7" height="7"/><path d="M2.5 2.5v-2h7v7h-2"/></svg>',
      close: '<svg viewBox="0 0 10 10"><path d="M0 0l10 10M10 0L0 10" shape-rendering="geometricPrecision"/></svg>',
    };
    document.addEventListener('DOMContentLoaded', () => {
      const style = document.createElement('style');
      style.textContent = css;
      document.head.append(style);
      const bar = document.createElement('div');
      bar.className = 'cdt-caption';
      const btn = (cls, title, html, fn) => {
        const b = document.createElement('button');
        b.className = cls; b.title = title; b.tabIndex = -1; b.innerHTML = html;
        b.addEventListener('click', fn);
        bar.append(b);
        return b;
      };
      btn('min', 'Minimize', ICON.min, () => win('minimize'));
      const max = btn('max', 'Maximize', ICON.max, () => win('toggle_maximize'));
      btn('close', 'Close', ICON.close, () => win('close'));
      const sync = () => win('is_maximized').then((m) => {
        max.innerHTML = m ? ICON.restore : ICON.max;
        max.title = m ? 'Restore Down' : 'Maximize';
      }).catch(() => {});
      window.addEventListener('resize', sync);
      sync();
      document.body.append(bar);
    });
  }
  // ─────────────────────────────────────────────────────────

  window.addEventListener('keydown', (e) => {
    if (!e.ctrlKey || e.altKey) return;
    const dir = { '=': 'in', '+': 'in', '-': 'out', '_': 'out', '0': 'reset' }[e.key];
    if (dir) {
      e.preventDefault();
      e.stopImmediatePropagation();
      local('stage:zoom', dir);
      return;
    }
    if (KIND !== 'main' || e.shiftKey || e.metaKey || termFocused) return;
    const k = String(e.key || '').toLowerCase();
    const cmd = k === 'w' ? 'close-tab' : k === 't' ? 'new-session' : /^[1-9]$/.test(k) ? `tab:${k}` : null;
    if (!cmd) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    local('stage:key', cmd);
  }, true);
  // ─────────────────────────────────────────────────────────
