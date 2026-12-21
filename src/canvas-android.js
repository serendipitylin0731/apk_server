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
  api('Log', () => 0);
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
  const controls = document.getElementById('controls');
  let owner, provider, previous = '';
  env.controls = async () => {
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
      button.onclick = () => env.enqueue(() => call(provider, 'performAction', id, 16, 0));
      fragment.append(button);
    }
    controls.replaceChildren(fragment);
  };
};
