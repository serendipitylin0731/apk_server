// Adapter for the calls emitted by the Kotlin Compose compiler. Widget text,
// layout order, state reads and event handlers all come from the APK's DEX.
module.exports = function compose(env) {
  'use strict';
  const { api, call, has, callFunction, unsupported, bounded, data } = env;
  const empty = {}, applier = { t: data.types.indexOf('Landroidx/compose/runtime/Applier;') };
  let current;
  const unit = x => Math.max(-4096, Math.min(4096, Number(x) || 0)) + 'px';
  const text = v => String(v?.integer ?? v?.text ?? v ?? '').slice(0, 16384);
  const argb = v => typeof v === 'bigint' ? env.widgets.color(Number(BigInt.asIntN(32, v >> 32n))) : '';
  const value = x => x?.integer ?? x;
  function group(tag = 'div') {
    const c = current;
    bounded(++c.count, 1200);
    const el = document.createElement(tag);
    el.style.boxSizing = 'border-box';
    el.style.minWidth = '0';
    if (tag === 'div' || tag === 'button') Object.assign(el.style, {
      display: 'flex', flexDirection: 'column', alignItems: 'flex-start', flexShrink: '0'
    });
    c.stack.at(-1).append(el);
    return el;
  }
  const alignment = n => /[Cc]enter/.test(n) ? 'center' : /[Ee]nd|Bottom/.test(n) ? 'flex-end' :
    n === 'SpaceBetween' ? 'space-between' : n === 'SpaceEvenly' ? 'space-evenly' :
      n === 'SpaceAround' ? 'space-around' : 'flex-start';
  function modify(el, mod) {
    if (!mod?.css) return;
    Object.assign(el.style, mod.css);
    if (mod.click) {
      el.tabIndex = 0; el.style.cursor = 'pointer'; el.setAttribute('role', 'button');
      el.onclick = action(mod.click);
      el.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') el.click(); };
    }
  }
  function modifier(name, a, m, raw) {
    const [source, x, y, z, w] = a;
    const css = { ...source?.css }, result = { css, click: source?.click };
    switch (name) {
      case 'then': return { css: { ...css, ...x?.css }, click: x?.click || result.click };
      case 'fillMaxWidth': case 'fillMaxHeight': case 'fillMaxSize': {
        const size = (raw.endsWith('$default') && (y & 1) ? 1 : Math.min(1, Math.max(0, x))) * 100 + '%';
        if (name !== 'fillMaxHeight') css.width = size;
        if (name !== 'fillMaxWidth') css.height = size;
        break;
      }
      case 'size': case 'requiredSize': css.width = unit(x); css.height = unit(m.args[2] === 'F' ? y : x); break;
      case 'width': case 'requiredWidth': css.width = unit(x); break;
      case 'height': case 'requiredHeight': css.height = unit(x); break;
      case 'weight': css.flexGrow = String(Math.max(0, Math.min(100, x))); break;
      case 'padding':
        css.padding = m.args[4] === 'F' ? [y, z, w, x].map(unit).join(' ') :
          m.args[2] === 'F' ? unit(y) + ' ' + unit(x) : unit(x?.inset ?? x);
        break;
      case 'offset': css.position = 'relative'; css.left = unit(x); css.top = unit(y); break;
      case 'alpha': css.opacity = String(Math.max(0, Math.min(1, x))); break;
      case 'background': css.background = argb(x) || x?.gradient || ''; break;
      case 'clip': css.borderRadius = unit(x?.radius); break;
      case 'verticalScroll': css.overflowY = 'auto'; break;
      case 'horizontalScroll': css.overflowX = 'auto'; break;
      case 'windowInsetsPadding': case 'statusBarsPadding': case 'navigationBarsPadding': break;
      case 'clickable': result.click = a[m.args.indexOf('Lkotlin/jvm/functions/Function0;')]; break;
      case 'align': css.alignSelf = alignment(x?.token); break;
      default: env.warn('未应用 Compose 修饰符 ' + name.slice(0, 64));
    }
    return result;
  }
  function action(fn, ...args) {
    const owner = current;
    return () => {
      if (!fn || env.view !== owner.root.o) return;
      env.enqueue(async () => {
        if (env.view !== owner.root.o) return;
        await env.withView(() => callFunction(fn, ...args), 'Compose 事件');
        env.invalidate();
      });
    };
  }
  function schedule(c) {
    if (!c || c.pending || c.rendering || env.view !== c.root.o) return;
    c.pending = true;
    env.enqueue(() => {
      c.pending = false;
      if (env.view === c.root.o) return env.withView(() => render(c), 'Compose 更新');
    });
  }
  function content(fn, scope) {
    if (!fn) return;
    if (has(fn, 'invoke', 3)) return callFunction(fn, scope || {}, current, 1);
    if (has(fn, 'invoke', 2)) return callFunction(fn, current, 1);
    if (has(fn, 'invoke', 0)) return callFunction(fn);
    unsupported('Compose', 'invoke');
  }
  function render(c) {
    current = c;
    const panel = c.root.el, focus = document.activeElement;
    const saved = focus && panel.contains(focus) ? [focus.dataset.input, focus.selectionStart, focus.selectionEnd] : [];
    const fragment = document.createDocumentFragment();
    Object.assign(c, { stack: [fragment], position: 0, count: 0, rendering: true });
    try {
      try { content(c.fn); }
      catch (e) {
        // Preserve visible first-frame content only for adapter gaps. Failed
        // updates leave the previously mounted tree intact.
        if (panel.childElementCount || !env.missingApi(e) || !fragment.querySelector('span,button,input')) throw e;
        env.warn('Compose 首屏显示不完整 · ' + e.message.slice(0, 160));
      }
      if (!fragment.childElementCount) env.fail('Compose 没有生成可显示的控件');
      panel.replaceChildren(fragment);
      if (saved[0]) {
        const field = Array.from(panel.querySelectorAll('input')).find(v => v.dataset.input === saved[0]);
        field?.focus({ preventScroll: true });
        if (field?.type === 'text') field.setSelectionRange(saved[1], saved[2]);
      }
    } finally { c.rendering = false; }
  }
  function mount(fn) {
    const root = env.widgets.handle('FrameLayout');
    root.params = { width: -1, height: -1 };
    root.el.dataset.widget = 'Compose';
    Object.assign(root.el.style, { display: 'flex', flexDirection: 'column', overflow: 'auto', alignItems: 'flex-start' });
    render({ root, fn, slots: [] });
    env.mount(root.o);
  }
  api('Landroidx/activity/compose/ComponentActivityKt;', (o, name, a, m, type) => {
    if (name !== 'setContent' && name !== 'setContent$default') unsupported(type, name);
    mount(a[m.args.indexOf('Lkotlin/jvm/functions/Function2;')]);
  });
  function layout(name, a, m) {
    const [x, y] = a;
    const mod = a[m.args.indexOf('Landroidx/compose/ui/Modifier;')];
    const fn = a[m.args.findLastIndex(s => /^Lkotlin\/jvm\/functions\/Function[23];$/.test(s))];
    const button = /Button$/.test(name), field = /TextField$/.test(name);
    const el = group(button ? 'button' : field || name === 'Checkbox' || name === 'Switch' ? 'input' :
      /Text$/.test(name) ? 'span' : 'div');
    el.dataset.compose = name;
    if (button) {
      const colors = a[m.args.findIndex(t => t.endsWith('/ButtonColors;'))];
      const outlined = name === 'OutlinedButton' || name === 'TextButton';
      Object.assign(el.style, { minHeight: '40px', padding: '9px 20px', borderRadius: '22px', cursor: 'pointer',
        color: colors?.ink || (outlined ? '#65558f' : '#fff'), background: colors?.fill || (outlined ? 'transparent' : '#65558f'),
        font: '500 14px system-ui', flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
        border: name === 'OutlinedButton' ? '1px solid #79747e' : '0' });
      el.onclick = action(x);
      const enabled = m.args.indexOf('Z');
      if (enabled >= 0 && !(a.at(-1) & (1 << enabled))) el.disabled = !a[enabled];
    } else if (field) {
      el.type = 'text'; el.value = text(x); el.dataset.input = String(current.count);
      el.style.cssText = 'font:inherit;padding:12px;border:1px solid #777;border-radius:6px;max-width:100%;box-sizing:border-box';
      const owner = current;
      el.oninput = e => {
        if (e.isComposing || env.view !== owner.root.o) return;
        const s = el.value.slice(0, 16384);
        env.enqueue(() => {
          if (env.view === owner.root.o) return env.withView(() => callFunction(y, s), 'Compose 输入');
        });
      };
    } else if (name === 'Checkbox' || name === 'Switch') {
      el.type = 'checkbox'; el.checked = !!value(x);
      el.onchange = action(y, { integer: !value(x) });
    } else if (/Text$/.test(name)) {
      el.textContent = text(x);
      el.style.whiteSpace = 'pre-wrap'; el.style.overflowWrap = 'anywhere';
      if (typeof a[2] === 'bigint' && a[2]) el.style.color = argb(a[2]);
      if (typeof a[3] === 'bigint' && a[3] > 0n) el.style.fontSize = unit(Number(a[3]));
      if (a[5]?.weight) el.style.fontWeight = a[5].weight;
      if (a[9]?.integer === 3 || a[9]?.token === 'Center') el.style.textAlign = 'center';
    } else if (name === 'Row') el.style.flexDirection = 'row';
    else if (name === 'Icon') el.textContent = y || x?.token || '';
    else if (name === 'Surface' && typeof a[2] === 'bigint' && a[2]) el.style.background = argb(a[2]);
    modify(el, mod);
    if (fn && !field && !/Text$/.test(name)) {
      bounded(current.stack.length, 64);
      current.stack.push(el);
      try { content(fn); } finally { current.stack.pop(); }
    }
  }

  const stateValue = (o, name, x) => {
    if (name.startsWith('get')) return o.value ?? 0;
    if (!Object.is(o.value, x)) {
      o.value = x; schedule(o.owner || current);
      for (const notify of o.observers || []) notify(x);
    }
  };
  env.compose = (o, raw, a, m, type) => {
    const [x, y, z] = a, c = current;
    const name = raw.replace(/\$default$/, '').split('-')[0];
    if (type === 'Composer') {
      switch (name) {
        case 'getSkipping': case 'getDefaultsInvalid': return false;
        case 'getInserting': case 'changed': case 'changedInstance': case 'shouldExecute': return true;
        case 'getApplier': return applier;
        case 'startRestartGroup': return o;
        case 'getCurrentCompositionLocalMap': return {};
        case 'rememberedValue': bounded(c.position, 4095); return c.slots[c.position++] ?? empty;
        case 'updateRememberedValue': c.slots[c.position - 1] = x; return;
        case 'startReusableNode': case 'startNode':
          bounded(c.stack.length, 64); c.stack.push(group()); return;
        case 'endNode': if (c.stack.length > 1) c.stack.pop(); return;
        case 'endRestartGroup': return 0;
        case 'consume': return x?.local === 'context' ? env.host : {};
      }
      if (m.result === 'V' && /^(?:start|end|record|createNode|useNode|apply|skip|sourceInformation)/.test(name)) return;
    }
    if (type === 'Composer$Companion' && name === 'getEmpty') return empty;
    if (type === 'ComposableLambdaKt' && /omposableLambda/.test(name)) {
      return a[m.args.lastIndexOf('Ljava/lang/Object;')] || a.find(fn => has(fn, 'invoke', 2) || has(fn, 'invoke', 3));
    }
    if (type === 'ComposerKt' && (name === 'isTraceInProgress' || /^(sourceInformation|traceEvent)/.test(name))) return false;
    if (name === 'updateChangedFlags') return x;
    if (/^mutable(?:Int|Long|Float|Double)?StateOf$/.test(name)) return { owner: c, value: x };
    if (/State$/.test(type) && /^(get|set)(?:Int|Long|Float|Double)?Value$/.test(name)) return stateValue(o, name, x);
    if (name === 'collectAsState' || name === 'collectAsStateWithLifecycle') return x;
    if (/^(LaunchedEffect|SideEffect|DisposableEffect)$/.test(name)) {
      env.warn('Compose 预览不调度后台协程或副作用。'); return;
    }
    if (type === 'ComposeUiNode$Companion') return { token: name };
    if (type === 'Updater') {
      if (name === 'constructor') return x;
      if (name === 'set' || name === 'update') {
        const el = c.stack.at(-1);
        if (z?.token === 'getSetMeasurePolicy' && y?.policy) Object.assign(el.style, y.policy);
        if (z?.token === 'getSetModifier') modify(el, y);
        return;
      }
    }
    if (name === 'materializeModifier' || name === 'materialize') return y?.css ? y : x;
    if (name === 'getCurrentCompositeKeyHash' || name === 'getCurrentCompositeKeyHashCode') return 0;
    if (/MeasurePolicy/.test(name)) {
      const box = name.toLowerCase().includes('box');
      return { policy: { flexDirection: name.startsWith('row') ? 'row' : 'column', gap: unit(x?.gap),
        alignItems: alignment((box ? x : y)?.token || ''), justifyContent: alignment(x?.token || '') } };
    }
    if (name === 'spacedBy') return { gap: x };
    if (name === 'getLocalContext') return { local: 'context' };
    if (name === 'stringResource') return env.resource(x);
    if (type === 'ColorKt' && name === 'Color') return BigInt.asIntN(64, BigInt(x) << 32n);
    if (type === 'Color$Companion') {
      const colors = { getWhite: 0xffffffff, getBlack: 0xff000000, getRed: 0xffff0000, getBlue: 0xff0000ff,
        getGreen: 0xff00ff00, getTransparent: 0, getUnspecified: 0 };
      if (Object.hasOwn(colors, name)) return BigInt.asIntN(64, BigInt(colors[name]) << 32n);
    }
    if (type === 'Color' && name === 'copy') return x;
    if (type === 'FontWeight$Companion') return { weight: ({ getBold: '700', getMedium: '500', getSemiBold: '600' })[name] || '400' };
    if (/^(?:getSp|getEm)$/.test(name)) return BigInt(Math.round(x));
    if (name === 'constructor' || name === 'unbox') return x ?? o;
    if (name === 'box') return { integer: x };
    if (name === 'RoundedCornerShape') return { radius: x };
    if (type === 'Brush$Companion' && name.endsWith('Gradient')) {
      const colors = (x?.items || []).slice(0, 16).map(v => argb(value(v))).filter(Boolean);
      return { gradient: colors.length > 1 ? (name.startsWith('radial') ? 'radial' : 'linear') + '-gradient(' + colors.join(',') + ')' : colors[0] };
    }
    if (type === 'ButtonDefaults' && /[cC]olors$/.test(name)) return { fill: x && argb(x), ink: y && argb(y) };
    if (type === 'TextAlign$Companion' && name === 'getCenter') return 3;
    if (name === 'MaterialTheme' || name === 'CompositionLocalProvider') return content(a[m.args.lastIndexOf('Lkotlin/jvm/functions/Function2;')]);
    if (/^(?:Surface|Scaffold|Column|Row|Box|Spacer|Icon|Text|BasicText|TextField|OutlinedTextField|Checkbox|Switch|Button|IconButton|TextButton|OutlinedButton|FilledTonalButton|ElevatedButton)$/.test(name)) {
      layout(name, a, m); return;
    }
    if (m.result === 'Landroidx/compose/ui/Modifier;') return modifier(name, a, m, raw);
    if (/^get/.test(name) && /^(Alignment|Arrangement|TextAlign|Icons|RefreshKt|WindowInsets|Typography|MaterialTheme|ButtonDefaults|ColorScheme|EasingFunctionsKt)/.test(type)) {
      return m.result === 'I' ? 0 : m.result === 'J' ? 0n : { token: name.slice(3) };
    }
    if (/^(?:lightColorScheme|darkColorScheme|dynamicLightColorScheme|dynamicDarkColorScheme|tween)$/.test(name)) return {};
    if (name === 'animateFloatAsState') return { value: x };
    unsupported(type, raw);
  };
  api('StateFlow MutableStateFlow', (o, name, [x], m, type) => {
    if (name === 'setValue' || name === 'getValue') return stateValue(o, name, x);
    unsupported(type, name);
  });
  api('Reflection', (o, name, [x], m, type) => {
    if (name === 'getOrCreateKotlinClass') return x;
    unsupported(type, name);
  });
  api('ViewModelLazy Lazy ViewModel AndroidViewModel ViewModelKt', (o, name, [x], m, type) => {
    if (name === '<init>') { o.modelClass = x?.typeIndex; return; }
    if (name === 'getValue' && Number.isInteger(o.modelClass)) {
      if (!o.instance) {
        const instance = env.make(o.modelClass);
        if (has(instance, '<init>', 0)) call(instance, '<init>');
        else if (env.base[o.modelClass] === 'AndroidViewModel') call(instance, '<init>', env.host);
        else unsupported(type, 'ViewModelProvider');
        o.instance = instance;
      }
      return o.instance;
    }
    if (name === 'getApplication') return env.host;
    if (name === 'getViewModelScope') return {};
    unsupported(type, name);
  });
  // Synchronous StateFlow subscriptions are scoped to the originating
  // screen. No coroutine scheduler, timers or background services run.
  const suspended = {};
  api('SuspendLambda ResultKt IntrinsicsKt LifecycleOwnerKt Boxing', (o, name, [x], m, type) => {
    if (name === '<init>' || name === 'throwOnFailure') return;
    if (name === 'getLifecycleScope') return { host: x };
    if (name === 'getCOROUTINE_SUSPENDED') return suspended;
    if (type === 'Boxing' && name.startsWith('box')) return { integer: x };
    unsupported(type, name);
  });
  api('StateFlowKt FlowKt FlowExtKt SharingStarted$Companion', (o, name, [x, y, z, initial], m, type) => {
    switch (name) {
      case 'MutableStateFlow': return { value: x };
      case 'onEach': return { source: x, callback: y };
      case 'launchIn': {
        if (!x.source || !x.callback || !Object.hasOwn(x.source, 'value')) unsupported(type, name);
        const owner = env.host;
        const notify = v => env.enqueue(() => env.withView(async () => {
          if (env.host !== owner) return;
          if (await callFunction(x.callback, v, 0) === suspended) env.warn('当前数据回调需要后台协程。');
          env.invalidate();
        }, '更新数据'));
        const list = x.source.observers ??= new Set();
        bounded(list.size, 63); list.add(notify); notify(x.source.value);
        return {};
      }
      case 'stateIn': return x || { value: initial };
      case 'collectAsStateWithLifecycle':
      case 'asStateFlow': return x;
      case 'getEagerly': return {};
      default: unsupported(type, name);
    }
  });
  api('EdgeToEdge', (o, name, a, m, type) => {
    if (name !== 'enable' && name !== 'enable$default') unsupported(type, name);
  });
  api('ContextCompat', (o, name, a, m, type) => {
    if (name === 'checkSelfPermission') return -1;
    if (name === 'getColor') return env.argb(env.resource(a[1]));
    if (name === 'getDrawable') return env.drawable(a[1]);
    unsupported(type, name);
  });
  api('ActivityResultContracts$StartActivityForResult ActivityResultContracts$RequestPermission ActivityResultContracts$RequestMultiplePermissions',
    (o, name, a, m, type) => {
      if (name !== '<init>') unsupported(type, name);
      o.permission = type.includes('Permission');
    });
  env.extend('Activity', (o, name, [contract, handler], m, type, next) => {
    if (name === 'registerForActivityResult') return { contract, handler };
    return next();
  });
  api('ActivityResultLauncher', (o, name, [input], m, type) => {
    if (name === 'unregister') return;
    if (name !== 'launch') unsupported(type, name);
    if (o.contract.permission) {
      env.warn('本地预览不会授予设备权限。');
      if (typeof input === 'string') env.enqueue(() => call(o.handler, 'onActivityResult', { integer: false }));
    } else env.launchActivity(env.host, input, -1);
  });
  api('NotificationChannel NotificationManager', (o, name, a, m, type) => {
    if (['<init>', 'setDescription', 'createNotificationChannel', 'setShowBadge', 'setSound'].includes(name)) return;
    unsupported(type, name);
  });
};
