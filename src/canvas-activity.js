// Internal Activity navigation never opens a host URL or invokes another
// application. The stack retains view handles, input state and result codes.
module.exports = function activity(env) {
  'use strict';
  const { call, maybe, has, api, widgets: w, data, bounded, error } = env;
  const stack = [], handlers = new Map(), fields = new WeakMap();
  let current;
  function showProgress() {
    let bar = document.getElementById('app-progress');
    if (!current?.progressVisible) { bar?.remove(); return; }
    if (!bar) {
      bar = document.createElement('progress');
      bar.id = 'app-progress'; bar.className = 'view'; bar.max = 10000;
      document.body.append(bar);
    }
    bar.value = current.progress || 0;
    bar.style.setProperty('--secondary', Math.max(0, Math.min(100, (current.secondary || 0) / 100)) + '%');
  }
  const state = o => {
    if (!fields.has(o)) fields.set(o, { extras: new Map() });
    return fields.get(o);
  };
  function binding(o, name, a, m, type, next) {
    const [x, y] = a;
    const record = state(o);
    if (/^put(?:Extra|Int|String|Boolean|Long|CharSequence|Float|Double|Bundle|StringArray|IntArray)$/.test(name)) {
      bounded(record.extras.size, 256); record.extras.set(x, y); return o;
    }
    if (/^get(?:Int|String|Boolean|Long|Float|Double|Bundle|CharSequence|StringArray|IntArray|Parcelable)(?:Extra)?$/.test(name)) {
      return record.extras.get(x) ?? y ?? (m.result === 'J' ? 0n : 0);
    }
    switch (name) {
      case '<init>':
        if (typeof x === 'string') record.action = x;
        if (y?.typeIndex != null) record.target = y.typeIndex;
        if (x && typeof x === 'object' && fields.has(x) && a.length === 1) record.extras = new Map(state(x).extras);
        return;
      case 'setClass': record.target = y.typeIndex; return o;
      case 'setClassName': {
        const pkg = typeof x === 'string' ? x : data.packageName;
        record.name = y.startsWith('.') ? pkg + y : y.includes('.') ? y : pkg + '.' + y;
        record.target = data.activities.find(e => e.name === record.name)?.type ?? -1; return o;
      }
      case 'addCategory': (record.categories ??= new Set()).add(x); return o;
      case 'setPackage': record.packageName = x; return o;
      case 'getAction': return record.action || 0;
      case 'setAction': record.action = x; return o;
      case 'setData': record.uri = x; return o;
      case 'getData': return record.uri ?? o.files?.[0] ?? 0;
      case 'getDataString': return record.uri?.text || o.files?.[0]?.text || 0;
      case 'putExtras':
        for (const [k, v] of state(x).extras) { bounded(record.extras.size, 256); record.extras.set(k, v); }
        return o;
      case 'getExtras': return record.extras.size ? o : 0;
      case 'setFlags': record.flags = x; return o;
      case 'addFlags': record.flags |= x; return o;
      case 'getFlags': return record.flags || 0;
      case 'hasExtra':
      case 'containsKey': return record.extras.has(x);
      case 'get': return record.extras.get(x) ?? 0;
      case 'remove':
      case 'removeExtra': record.extras.delete(x); return;
      case 'isEmpty': return !record.extras.size;
      case 'size': return record.extras.size;
      case 'clear': record.extras.clear(); return;
      default: return next();
    }
  }
  env.extend('Intent Bundle BaseBundle', binding);
  function matches(intent) {
    const { action, categories, packageName, name } = state(intent);
    if (packageName && packageName !== data.packageName) return [];
    const found = new Map();
    for (const entry of data.manifest) {
      if (name && entry.name !== name && entry.alias !== name) continue;
      if (!name && (action && !entry.actions.includes(action) ||
          categories && ![...categories].every(key => entry.categories.includes(key)))) continue;
      const applicationInfo = { packageName: data.packageName, name: data.packageName };
      found.set(entry.name, { label: entry.label || entry.name.split('.').pop(),
        activityInfo: { name: entry.name, packageName: data.packageName, applicationInfo } });
    }
    env.allocate(found.size * 128);
    return [...found.values()];
  }
  api('PackageManager ResolveInfo ActivityInfo ApplicationInfo', (o, name, [x], m, type) => {
    switch (name) {
      case 'queryIntentActivities': return { items: matches(x) };
      case 'resolveActivity': return matches(x)[0] || 0;
      case 'loadLabel': return o.label || o.name || data.packageName;
      case 'getApplicationInfo': return { name: data.packageName, packageName: data.packageName };
      case 'hasSystemFeature': return false;
      default: env.unsupported(type, name);
    }
  });
  env.extend('Uri', (o, name, [x], m, type, next) => {
    if (name === 'parse') return { text: String(x) };
    if (name === 'toString') return o.text || '';
    if (name === 'getScheme' && typeof o.text === 'string') return o.text.includes(':') ? o.text.split(':')[0] : 0;
    return next();
  });
  async function open(t, intent = {}, code = -1) {
    bounded(stack.length, 7);
    const old = current;
    if (old) {
      await env.lifecycle(old.host, 'onPause');
      old.root = env.view; stack.push(old);
    }
    const host = env.make(t);
    current = { host, intent, code, result: 0, returned: 0, title: '' };
    showProgress();
    env.host = host; env.view = null;
    await call(host, '<init>');
    await env.withView(() => call(host, 'onCreate', 0), '页面初始化');
    await env.fragments.flush(host);
    await env.withView(() => env.lifecycle(host, 'onStart'), '页面启动');
    if (!env.hidden()) await env.withView(() => env.lifecycle(host, 'onResume'), '页面恢复');
    if (old) await env.lifecycle(old.host, 'onStop');
    if (!env.view) throw error('IllegalStateException', '应用没有创建可显示的视图');
    await env.withView(() => maybe(env.view, 'onAttachedToWindow'), '加载视图');
    await env.withView(() => maybe(host, 'onWindowFocusChanged', 1), '窗口聚焦');
    env.invalidate();
  }
  function copyIntent(intent) {
    if (!intent) return null;
    const record = state(intent);
    let length = 0;
    const extras = [...record.extras].filter(([key, value]) => {
      if (!['number', 'string', 'bigint', 'boolean'].includes(typeof value)) return false;
      length += String(key).length + String(value).length;
      return length < 65536;
    });
    if (extras.length !== record.extras.size) env.warn('跨批次打开的页面只传递 64 KiB 内的基本类型参数。');
    return { action: record.action, flags: record.flags, extras };
  }
  function restoreIntent(record) {
    const intent = {};
    if (record) fields.set(intent, { ...record, extras: new Map(record.extras) });
    return intent;
  }
  env.openActivity = (type, intent) => open(type, restoreIntent(intent));
  async function back(finish = false) {
    if (!finish && await env.fragments.pop(env.host)) return;
    if (!stack.length) {
      if (env.level) env.finish(current.result, copyIntent(current.returned));
      else env.note('已在首页');
      return;
    }
    const child = current;
    await env.lifecycle(child.host, 'onPause');
    await maybe(env.view, 'onDetachedFromWindow');
    current = stack.pop();
    showProgress();
    env.host = current.host;
    env.mount(current.root);
    await maybe(current.host, 'onRestart');
    await env.lifecycle(current.host, 'onStart');
    if (child.code >= 0) await maybe(current.host, 'onActivityResult', child.code, child.result, child.returned);
    if (!env.hidden()) await env.lifecycle(current.host, 'onResume');
    await env.lifecycle(child.host, 'onStop');
    await env.lifecycle(child.host, 'onDestroy');
    env.invalidate();
  }
  env.back = () => has(env.host, 'onBackPressed', 0) ? call(env.host, 'onBackPressed') : back();
  function launch(o, intent, code) {
    const { target, action, name } = state(intent);
    const declared = target >= 0 ? data.types[target]?.slice(1, -1).replaceAll('/', '.') : name;
    const destination = declared ? data.manifest.find(e => e.name === declared || e.alias === declared)?.name :
      action ? matches(intent)[0]?.activityInfo.name : undefined;
    const entry = data.activities.find(e => e.name === destination);
    if (entry) {
      env.enqueue(() => open(entry.type, intent, code));
    } else if (destination) {
      env.enqueue(() => env.navigate(destination, copyIntent(intent), async (status, result) => {
        await maybe(o, 'onRestart');
        await env.lifecycle(o, 'onStart');
        if (code >= 0) await maybe(o, 'onActivityResult', code, status, result ? restoreIntent(result) : 0);
      }));
    } else if (code >= 0 && ['android.intent.action.OPEN_DOCUMENT', 'android.intent.action.GET_CONTENT', 'android.intent.action.PICK'].includes(action)) {
      env.pick(o, code);
    } else {
      env.warn('当前预览无法打开外部应用或此目标页面。');
      throw error('ActivityNotFoundException', '没有可打开的应用内目标页面');
    }
  }
  env.launchActivity = launch;
  env.extend('Activity Context', (o, name, a, m, type, next) => {
    const [x, y] = a;
    switch (name) {
      case '<init>': if (m.args[0] === 'I' && current?.host === o) current.layout = x; return;
      case 'onCreate': if (current?.host === o && current.layout) env.mount(env.inflate(current.layout)); return;
      case 'onAttachedToWindow':
      case 'onDetachedFromWindow':
      case 'onStart':
      case 'onStop':
      case 'onRestart':
      case 'onWindowFocusChanged':
      case 'onSaveInstanceState':
      case 'onConfigurationChanged':
      case 'onNewIntent':
      case 'onPostCreate':
      case 'onPostResume':
      case 'setTheme':
      case 'setRequestedOrientation':
      case 'overridePendingTransition': return;
      case 'requestWindowFeature': return true;
      case 'isFinishing':
      case 'isChangingConfigurations': return false;
      case 'getApplication':
      case 'getBaseContext': return env.host;
      case 'getActionBar':
      case 'getSupportActionBar': return 0;
      case 'getPackageManager': return {};
      case 'getApplicationInfo': return { name: data.packageName, packageName: data.packageName };
      case 'getCurrentFocus': return w.current();
      case 'setTitle': current.title = w.label(x, m.args[0]); return;
      case 'setProgressBarVisibility': current.progressVisible = !!x; showProgress(); return;
      case 'setProgress': current.progress = x; showProgress(); return;
      case 'setSecondaryProgress': current.secondary = x; showProgress(); return;
      case 'getTitle': return current.title;
      case 'setContentView': env.mount(m.args[0] === 'I' ? env.inflate(x) : x, y); return;
      case 'addContentView': {
        if (!env.view) env.mount(x, y);
        else {
          const root = w.handle('FrameLayout');
          w.add(root, w.state(env.view)); w.add(root, w.state(x), y); env.mount(root.o);
        }
        return;
      }
      case 'getListView':
      case 'setListAdapter': {
        if (!current.list) { current.list = w.handle('ListView'); env.mount(current.list.o); }
        if (name === 'setListAdapter') w.property(current.list, 'setAdapter', [x], m);
        return current.list.o;
      }
      case 'findViewById':
      case 'requireViewById': {
        const result = env.view ? x === 0x01020002 ? env.view : w.find(w.state(env.view), x) : 0;
        if (!result && name === 'requireViewById') throw error('IllegalArgumentException');
        return result;
      }
      case 'getIntent': return current.intent;
      case 'setIntent': current.intent = x; return;
      case 'startActivity':
      case 'startActivityForResult': launch(o, x, name === 'startActivity' ? -1 : y); return;
      case 'setResult': current.result = x; current.returned = y || 0; return;
      case 'finish': env.enqueue(() => back(true)); return;
      case 'onBackPressed': env.enqueue(back); return;
      case 'getPreferences': return { namespace: data.types[o.t] };
      case 'getSharedPreferences': return { namespace: String(x) };
      case 'checkSelfPermission':
      case 'checkCallingOrSelfPermission': return -1;
      case 'requestPermissions': {
        env.warn('无法授予 Android 系统权限。');
        env.enqueue(() => maybe(o, 'onRequestPermissionsResult', y, x, new Int32Array(x.length).fill(-1)));
        return;
      }
      default: return next();
    }
  });
  env.alias('ListActivity ExpandableListActivity ComponentActivity FragmentActivity AppCompatActivity', 'Activity');
  env.api('PreferenceManager', (o, name, a, m, type) => {
    if (name === 'getDefaultSharedPreferences') return { namespace: data.packageName + '_preferences' };
    env.unsupported(type, name);
  });
  env.api('Toast', (o, name, a, m, type) => {
    switch (name) {
      case '<init>':
      case 'setDuration':
      case 'setGravity':
      case 'cancel': return;
      case 'makeText': return { text: w.label(a[1], m.args[1]) };
      case 'setText': o.text = w.label(a[0], m.args[0]); return;
      case 'show': env.note(o.text); return;
      default: env.unsupported(type, name);
    }
  });
  env.post = (name, task, delay) => {
    if (name === 'removeCallbacks') {
      for (const [id, r] of handlers) if (r === task) { clearTimeout(id); handlers.delete(id); }
      return true;
    }
    bounded(handlers.size, 63);
    const id = setTimeout(() => {
      handlers.delete(id);
      if (!env.hidden()) env.enqueue(() => call(task, 'run'));
    }, Math.min(Math.max(4, Number(delay) || (name === 'postOnAnimation' ? 16 : 4)), 60000));
    handlers.set(id, task); return true;
  };
  env.cancelPosts = () => { for (const id of handlers.keys()) clearTimeout(id); handlers.clear(); };
  api('Handler Looper', (o, name, [x, y], m, type) => {
    if (name === '<init>') return;
    if (['getMainLooper', 'getLooper', 'myLooper'].includes(name)) return {};
    if (['post', 'postDelayed', 'removeCallbacks'].includes(name)) return env.post(name, x, y);
    env.unsupported(type, name);
  });
  env.extend('Window', (o, name, a, m, type, next) => {
    if (['addFlags', 'clearFlags', 'setFlags', 'setStatusBarColor', 'setBackgroundDrawable', 'setLayout'].includes(name)) return;
    return next();
  });
  env.extend('MotionEvent KeyEvent', (o, name, [x], m, type, next) => {
    switch (name) {
      case 'getAction': return o.action;
      case 'getPointerCount': return 1;
      case 'getRawX': return o.x;
      case 'getRawY': return o.y;
      case 'getEventTime': return BigInt(Math.round(o.time ?? performance.now()));
      case 'getAxisValue': return x === 9 ? o.dy : x === 10 ? o.dx : 0;
      case 'getUnicodeChar': return o.char || 0;
      case 'getRepeatCount': return 0;
      default: return next();
    }
  });
};
