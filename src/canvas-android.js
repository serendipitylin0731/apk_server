module.exports = function android(env) {
  'use strict';
  const { api, call, unsupported } = env;
  api('Activity Context Window WindowInsets WindowInsets$Type WindowInsetsController Resources OnBackInvokedDispatcher',
    (o, name, [x, y], m, type) => {
      switch (name) {
        case '<init>':
        case 'onCreate':
        case 'onDestroy':
        case 'onPause':
        case 'onResume':
        case 'onActivityResult':
        case 'onTrimMemory':
        case 'setDecorFitsSystemWindows':
        case 'setNavigationBarContrastEnforced':
        case 'setNavigationBarColor':
        case 'setSoftInputMode':
        case 'setSystemBarsAppearance':
        case 'registerOnBackInvokedCallback': return;
        case 'getApplicationContext': return env.host;
        case 'getPackageName': return env.data.packageName;
        case 'getString': return env.data.resources[x] ?? '';
        case 'getDisplayMetrics': return { density: env.density };
        case 'getAssets':
        case 'getContentResolver':
        case 'getOnBackInvokedDispatcher':
        case 'getWindow':
        case 'getResources':
        case 'getSystemService':
        case 'getSharedPreferences':
        case 'getDecorView':
        case 'getInsetsIgnoringVisibility':
        case 'getInsetsController': return {};
        case 'getSystemWindowInsetLeft':
        case 'getSystemWindowInsetRight':
        case 'getSystemWindowInsetTop':
        case 'getSystemWindowInsetBottom':
        case 'displayCutout':
        case 'systemBars':
        case 'isDestroyed': return 0;
        case 'setContentView': env.view = x; env.invalidate(); return;
        case 'runOnUiThread': env.enqueue(() => call(x, 'run')); return;
        case 'startActivityForResult': env.pick(o, y); return;
        case 'onBackPressed':
        case 'finish': env.note('已在首页'); return;
        default: unsupported(type, name);
      }
    });
  api('SystemClock', () => BigInt(Math.floor(performance.now())));
  api('SensorManager', (o, name, a, m, type) => {
    if (name === 'getDefaultSensor' || name === 'registerListener') {
      env.warn('本地预览不提供设备传感器，应用将收到不可用状态。');
      return 0;
    }
    if (name === 'getSensorList') return { items: [] };
    if (name !== 'unregisterListener') unsupported(type, name);
  });
  api('Log', () => 0);
  // Android's sparse arrays expose keys in numeric order even if inserted
  // out of order. Use the same insertion point for lookups and append.
  api('SparseArray SparseArrayCompat LongSparseArray SparseBooleanArray SparseIntArray SparseLongArray',
    (o, name, args, m, type) => {
      const [x, y] = args;
      if (name === '<init>') { o.keys = []; o.values = []; return; }
      const { keys, values } = o;
      const at = i => {
        if (!Number.isInteger(i) || i < 0 || i >= keys.length) throw env.error('ArrayIndexOutOfBoundsException');
        return i;
      };
      const remove = (i, n) => { keys.splice(i, n); values.splice(i, n); };
      switch (name) {
        case 'size': return keys.length;
        case 'isEmpty': return !keys.length;
        case 'clear': keys.length = values.length = 0; return;
        case 'keyAt': return keys[at(x)];
        case 'valueAt': return values[at(x)];
        case 'setValueAt': values[at(x)] = y; return;
        case 'removeAt': remove(at(x), 1); return;
        case 'removeAtRange': remove(at(x), env.bounded(y)); return;
        case 'indexOfValue': return values.indexOf(x);
        case 'containsValue': return values.includes(x);
        case 'clone':
          env.allocate(keys.length * 16);
          return { ...o, keys: keys.slice(), values: values.slice() };
      }
      let lo = 0, hi = keys.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (keys[mid] < x) lo = mid + 1; else hi = mid;
      }
      const found = lo < keys.length && keys[lo] === x;
      switch (name) {
        case 'indexOfKey': return found ? lo : ~lo;
        case 'containsKey':
        case 'contains': return found;
        case 'get': return found ? values[lo] : y ?? (m.result === 'J' ? 0n : 0);
        case 'remove':
        case 'delete': if (found) remove(lo, 1); return;
        case 'append':
        case 'put':
          if (found) { values[lo] = y; return; }
          env.bounded(keys.length + 1); env.allocate(16);
          keys.splice(lo, 0, x); values.splice(lo, 0, y); return;
        default: unsupported(type, name);
      }
    });
  api('View ViewParent MotionEvent KeyEvent', (o, name, [x, y], m, type) => {
    switch (name) {
      case '<init>':
      case 'onDraw':
      case 'onInitializeAccessibilityNodeInfo':
      case 'setClickable':
      case 'setFocusable':
      case 'setImportantForAccessibility':
      case 'setKeepScreenOn':
      case 'setOnApplyWindowInsetsListener':
      case 'setSystemUiVisibility':
      case 'sendAccessibilityEvent': return;
      case 'getLocationOnScreen': x[0] = 0; x[1] = 0; return;
      case 'getParent': return {};
      case 'getContext': return env.host;
      case 'getWidth': return env.surface.width;
      case 'getHeight': return env.surface.height;
      case 'getKeyCode': return o.key;
      case 'isShiftPressed': return o.shift;
      case 'getX': return o.x;
      case 'getY': return o.y;
      case 'getActionMasked': return o.action;
      case 'getPointerId': return o.pointer;
      case 'getActionIndex': return 0;
      case 'findPointerIndex': return x === o.pointer ? 0 : -1;
      case 'invalidate':
      case 'postInvalidateOnAnimation': env.invalidate(); return;
      case 'postInvalidateDelayed': env.invalidate(Number(x)); return;
      case 'postDelayed': env.later(() => call(x, 'run'), Number(y)); return true;
      case 'isShown': return !env.hidden();
      case 'performClick':
      case 'requestSendAccessibilityEvent': return true;
      case 'dispatchHoverEvent':
      case 'onKeyDown':
      case 'performHapticFeedback':
      case 'performAccessibilityAction': return false;
      case 'announceForAccessibility': document.getElementById('live').textContent = x; return;
      default: unsupported(type, name);
    }
  });
  api('AccessibilityNodeProvider AccessibilityEvent AccessibilityNodeInfo AccessibilityManager',
    (o, name, [x, y], m, type) => {
      switch (name) {
        case 'obtain': return { children: [] };
        case 'addChild': env.bounded(o.children.length, 255); o.children.push(y); return;
        case 'setContentDescription': o.label = x; return;
        case 'setBoundsInParent': o.bounds = x; return;
        case 'isEnabled':
        case 'isTouchExplorationEnabled': return false;
        case '<init>':
        case 'setClassName':
        case 'setSource':
        case 'setPackageName':
        case 'setParent':
        case 'setClickable':
        case 'setAccessibilityFocused':
        case 'setBoundsInScreen':
        case 'setEnabled':
        case 'setFocusable':
        case 'setVisibleToUser':
        case 'addAction': return;
        default: unsupported(type, name);
      }
    });
  let owner, provider, previous = '';
  env.controls = async () => {
    const controls = document.getElementById('controls');
    if (owner !== env.view) {
      owner = env.view; provider = null; previous = ''; controls.replaceChildren();
    }
    if (!env.drawing || !env.has(owner, 'getAccessibilityNodeProvider', 0)) return;
    provider ??= await call(owner, 'getAccessibilityNodeProvider');
    if (!provider) return;
    const root = await call(provider, 'createAccessibilityNodeInfo', -1);
    const nodes = [];
    for (const id of root?.children || []) {
      const { label, bounds } = await call(provider, 'createAccessibilityNodeInfo', id) || {};
      if (!bounds) continue;
      nodes.push({ id, label, bounds: [bounds.left, bounds.top, bounds.right, bounds.bottom] });
    }
    const signature = JSON.stringify(nodes);
    if (signature === previous) return;
    previous = signature;
    const fragment = document.createDocumentFragment();
    for (const { id, label, bounds } of nodes) {
      const button = document.createElement('button');
      button.tabIndex = -1;
      button.textContent = label;
      button.dataset.bounds = bounds.join(',');
      button.onclick = () => env.enqueue(() => env.withView(() => call(provider, 'performAction', id, 16, 0), '无障碍操作'));
      fragment.append(button);
    }
    controls.replaceChildren(fragment);
  };
};
