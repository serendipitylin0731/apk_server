// Only this closure receives a MessagePort. The compiled methods see typed
// Android APIs and cannot send arbitrary messages or name a host file.
module.exports = function screen(env) {
  'use strict';
  const { data, call, error, bounded } = env;
  const output = document.getElementById('surface'), ctx = output.getContext('2d');
  const surface = env.surface = document.createElement('canvas');
  const back = surface.getContext('2d'), note = document.getElementById('status');
  const pending = new Map(), assets = new Map(), files = new Map(data.assets);
  let port, seq = 0, total = 0, active = false, stopped = false, queued = false;
  let ready = false, animation = 0, noteTimer;
  const delayed = new Map();
  let hostHidden = false, resumed = false;
  env.hidden = () => !!env.covered || hostHidden || document.hidden;
  env.finish = (code, intent) => port?.postMessage({ type: 'finish', code, intent });
  const queue = [];
  const connectTimer = setTimeout(() => fatal(Error('预览资源通道连接超时')), 12000);
  function fatal(reason) {
    if (stopped) return;
    stopped = true;
    clearTimeout(noteTimer); clearTimeout(connectTimer);
    for (const timer of delayed.values()) clearTimeout(timer);
    delayed.clear();
    cancelAnimationFrame(animation);
    queue.length = 0;
    env.cancelPosts(); env.stopNetwork();
    const { operation, exception } = env.failureInfo(reason);
    const message = String(reason?.message || reason?.javaType || '接口不受支持');
    const detail = (operation && !message.includes(operation) ? operation + ' · ' + message : message).slice(0, 160);
    port?.postMessage({ type: 'diagnostic', message: detail, stopped: true, operation, exception, ready });
    port?.close();
    env.stopAudio();
    note.hidden = false;
    note.className = 'error';
    note.textContent = '交互预览停止 · ' + detail;
    console.error('Canvas preview', reason);
  }
  const warnings = new Set();
  env.warn = message => {
    if (warnings.size >= 16 || warnings.has(message)) return;
    warnings.add(message);
    port?.postMessage({ type: 'diagnostic', message });
  };
  env.note = message => {
    if (stopped) return;
    clearTimeout(noteTimer);
    note.textContent = message;
    note.className = 'toast';
    note.hidden = false;
    noteTimer = setTimeout(() => { note.hidden = true; }, 2800);
  };
  env.focus = () => { if (!output.hidden) output.focus({ preventScroll: true }); };
  env.request = (action, value) => new Promise((resolve, reject) => {
    if (stopped || pending.size >= 8) { reject(error('IOException', '资源请求过多')); return; }
    const id = ++seq;
    const timeout = setTimeout(() => {
      pending.delete(id); reject(error('IOException', '读取安装包超时'));
    }, 15000);
    pending.set(id, ({ status, body }) => {
      clearTimeout(timeout);
      if (status === 200) {
        try { resolve(JSON.parse(body)); return; } catch {}
      }
      reject(error('IOException', '无法读取或保存预览资源'));
    });
    port.postMessage({ id, action, value });
  });
  const group = file => file.slice(0, file.lastIndexOf('/') + 1);
  async function fetchAssets(names) {
    const values = await env.request('read', names);
    for (let i = 0; i < names.length; i++) {
      const bytes = env.decode(values[i]);
      if (assets.has(names[i])) continue;
      total += bytes.length;
      assets.set(names[i], bytes);
      while (total > 8 * 1024 * 1024) {
        const first = assets.keys().next().value;
        total -= assets.get(first).length; assets.delete(first);
      }
    }
  }
  env.asset = async file => {
    if (!files.has(file)) throw error('IOException', '找不到应用资源');
    if (!assets.has(file)) {
      const names = [file];
      const indexed = /\/(\d+)\.png$/.exec(file);
      let size = files.get(file);
      if (indexed) {
        const start = Math.floor(Number(indexed[1]) / 16) * 16;
        for (let i = start; i < start + 16; i++) {
          const next = group(file) + i + '.png';
          if (files.has(next) && file !== next && !assets.has(next) && size + files.get(next) <= 1048576) {
            names.push(next); size += files.get(next);
          }
        }
      }
      await fetchAssets(names);
    }
    return assets.get(file);
  };
  async function preload() {
    const names = [];
    let bytes = 0;
    for (const [file, size] of files) {
      if (!file.startsWith('assets/') || !/\.(?:json|csv|tsv|properties|ttf|otf)$/i.test(file)) continue;
      if (names.length >= 16 || bytes + size > 1048576) continue;
      names.push(file); bytes += size;
    }
    if (names.length) await fetchAssets(names);
  }

  // A single UI queue keeps touches, timers and async asset reads in order.
  // Consecutive moves coalesce. At most one draw waits for the next frame.
  async function drain() {
    if (active || stopped) return;
    active = true;
    try {
      let events = 0;
      while (queue.length && !stopped) {
        if (++events > 512) env.fail('界面回调反复触发');
        if (events % 16 === 0) await new Promise(resolve => setTimeout(resolve, 0));
        env.reset();
        await queue.shift().fn();
      }
    } catch (e) { fatal(e); } finally { env.releasePixels(); active = false; }
  }
  env.enqueue = (fn, kind) => {
    if (stopped) return;
    if (kind && queue.at(-1)?.kind === kind) queue[queue.length - 1].fn = fn;
    else if (queue.length < 128) queue.push({ fn, kind });
    else { fatal(Error('操作队列已满')); return; }
    drain();
  };
  let alarms = 0;
  env.later = (cb, ms) => {
    bounded(++alarms, 64);
    setTimeout(() => { alarms--; env.enqueue(cb); }, Math.min(Math.max(0, ms), 60000));
  };
  function resize() {
    const w = Math.max(1, innerWidth), h = Math.max(1, innerHeight);
    const density = env.density = Math.min(2, devicePixelRatio, Math.sqrt(1600000 / (w * h)));
    const width = Math.max(1, Math.round(w * density)), height = Math.max(1, Math.round(h * density));
    if (surface.width !== width || surface.height !== height) {
      surface.width = width; surface.height = height;
    }
  }
  let refresh = true, lastRefresh = -Infinity;
  async function render() {
    queued = false;
    if (env.hidden() || !env.view) return;
    resize();
    await env.drawViews();
    if (env.drawing) {
      back.reset();
      await call(env.view, 'onDraw', { ctx: back, depth: 0 });
      if (output.width !== surface.width || output.height !== surface.height) {
        output.width = surface.width; output.height = surface.height;
      }
      ctx.clearRect(0, 0, output.width, output.height);
      ctx.drawImage(surface, 0, 0);
    }
    // Draws can enable targets after a deal or an animation completes.
    if (refresh || !animation || performance.now() - lastRefresh > 450) {
      await env.withView(env.controls, '无障碍控件');
      refresh = false;
      lastRefresh = performance.now();
    }
    if (!ready) {
      ready = true; output.setAttribute('aria-busy', 'false'); if (!note.className) note.hidden = true;
    }
  }
  env.invalidate = (ms = 0) => {
    if (stopped || env.hidden()) return;
    if (ms > 0) {
      // Keep animation deadlines separate from one-off messages and
      // long-press feedback. Repeated short ticks only need one callback.
      const wait = Math.min(ms, 60000);
      if (delayed.has(wait)) {
        if (wait < 100) return;
        clearTimeout(delayed.get(wait));
      }
      bounded(delayed.size, 63);
      delayed.set(wait, setTimeout(() => {
        delayed.delete(wait);
        env.invalidate();
      }, wait));
    } else if (!animation && !queued) {
      animation = requestAnimationFrame(() => {
        animation = 0; queued = true; env.enqueue(render);
      });
    }
  };
  function input(fn, kind) {
    if (ready && !stopped && !env.hidden()) env.enqueue(async () => {
      await env.withView(fn, '当前操作');
      refresh = true;
      env.invalidate();
    }, kind);
  }
  let pointer = null;
  function touch(event, action) {
    if (!ready || (action === 0 ? pointer !== null || event.button !== 0 : pointer !== event.pointerId)) return;
    if (action === 0) {
      pointer = event.pointerId; output.setPointerCapture(pointer);
      env.focus(); env.unlockAudio();
    }
    const bounds = output.getBoundingClientRect();
    const x = (event.clientX - bounds.left) * output.width / bounds.width;
    const y = (event.clientY - bounds.top) * output.height / bounds.height;
    const ev = { x, y, pointer, action, time: event.timeStamp };
    if (action === 1 || action === 3) pointer = null;
    input(() => env.dispatchTouch(env.view, ev), action === 2 ? 'move' : '');
  }
  output.onpointerdown = event => touch(event, 0);
  output.onpointermove = event => touch(event, 2);
  output.onpointerup = event => touch(event, 1);
  output.onpointercancel = output.onlostpointercapture = event => touch(event, 3);
  output.oncontextmenu = event => event.preventDefault();
  let lastWheel = -Infinity;
  output.addEventListener('wheel', event => {
    if (event.ctrlKey || pointer !== null) return;
    event.preventDefault();
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    if (!delta || performance.now() - lastWheel < 180) return;
    lastWheel = performance.now();
    input(async () => {
      const bounds = output.getBoundingClientRect();
      const px = (event.clientX - bounds.left) * env.density, py = (event.clientY - bounds.top) * env.density;
      if (await env.maybe(env.view, 'onGenericMotionEvent', { x: px, y: py, action: 8, dx: -event.deltaX / 120, dy: -event.deltaY / 120 })) return;
      const dx = Math.sign(delta) * Math.min(output.width * .25, output.height * .18);
      const center = output.width / 2;
      for (const [action, x] of [[0, center + dx], [2, center], [1, center - dx]]) {
        await env.dispatchTouch(env.view, { x, y: py, action, pointer: 1 });
      }
    });
  }, { passive: false });
  const keys = new Map(Object.entries({ Tab: 61, ArrowLeft: 21, ArrowRight: 22, ArrowUp: 19, ArrowDown: 20, Enter: 66, ' ': 23 }));
  output.onkeydown = event => {
    if (event.metaKey || event.ctrlKey || event.altKey || event.isComposing) return;
    const key = keys.get(event.key);
    if (!key && event.key !== 'Escape' && event.key !== 'Backspace') return;
    event.preventDefault(); env.unlockAudio();
    input(async () => {
      if (!key) return env.back();
      const ev = { key, shift: event.shiftKey, action: 0, char: event.key.length === 1 ? event.key.charCodeAt(0) : 0 };
      if (!await env.maybe(env.view, 'onKeyDown', key, ev)) await env.maybe(env.host, 'onKeyDown', key, ev);
    });
  };
  document.addEventListener('keydown', event => {
    if (!env.drawing && event.key === 'Escape' && !event.isComposing && !document.querySelector('dialog[open]')) {
      event.preventDefault(); input(env.back);
    }
  });
  async function synchronizeVisibility() {
    if (!env.host || resumed === !env.hidden()) return;
    resumed = !env.hidden();
    if (!resumed) { pointer = null; cancelAnimationFrame(animation); animation = 0; }
    await env.withView(() => env.lifecycle(env.host, resumed ? 'onResume' : 'onPause'), '窗口状态更新');
    if (resumed) { refresh = true; env.invalidate(); }
  }
  document.addEventListener('visibilitychange', () => env.enqueue(synchronizeVisibility));
  window.addEventListener('pagehide', env.stopAudio);
  new ResizeObserver(() => { refresh = true; if (env.view) env.invalidate(); }).observe(document.documentElement);
  env.start = () => {
    function connect(event) {
      if (event.source !== parent || event.data?.type !== 'apkPreview.canvas' || !event.ports[0]) return;
      window.removeEventListener('message', connect);
      clearTimeout(connectTimer);
      port = event.ports[0];
      env.level = event.data.level || 0;
      port.onmessage = ({ data: reply }) => {
        if (Number.isSafeInteger(reply.memory) && reply.memory > 0) {
          data.memory = reply.memory;
          env.childMemory(reply.memory);
          return;
        }
        if (typeof reply.visible === 'boolean') {
          hostHidden = !reply.visible;
          env.childVisible(reply.visible);
          env.enqueue(synchronizeVisibility);
          return;
        }
        const callback = pending.get(reply.id);
        if (callback) { pending.delete(reply.id); callback(reply); }
      };
      env.enqueue(async () => {
        resize();
        await Promise.all([env.restore(), preload()]);
        await env.openActivity(env.activityType, event.data.intent);
        resumed = !env.hidden();
      });
    }
    window.addEventListener('message', connect);
  };
};
