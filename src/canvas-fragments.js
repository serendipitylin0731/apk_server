// Fragment transactions are scoped to one host Activity. A back stack
// retains only its detached guest views, never a second browser document.
module.exports = function fragments(env) {
  'use strict';
  const { widgets: w, maybe, bounded, error, data } = env;
  const records = new WeakMap(), managers = new WeakMap(), transactions = new WeakMap();
  function manager(host) {
    if (!managers.has(host)) managers.set(host, { host, active: [], stack: [], pending: [], stage: 0, count: 0 });
    return managers.get(host);
  }
  function record(o) {
    if (!records.has(o)) records.set(o, { o, stage: 0 });
    return records.get(o);
  }
  async function move(item, target) {
    while (item.stage < target) await maybe(item.o, ++item.stage === 1 ? 'onStart' : 'onResume');
    while (item.stage > target) await maybe(item.o, item.stage-- === 2 ? 'onPause' : 'onStop');
  }
  async function detach(item, destroy) {
    await move(item, 0);
    if (item.view?.parent) {
      const parent = item.view.parent;
      w.remove(parent, parent.children.indexOf(item.view));
    }
    item.attached = false;
    if (destroy && item.host) {
      if (item.view) await maybe(item.o, 'onDestroyView');
      await maybe(item.o, 'onDestroy'); await maybe(item.o, 'onDetach');
      item.host = item.view = item.target = undefined;
    }
  }
  async function attach(m, item) {
    if (!item.host) {
      const { o, target } = item;
      item.host = m.host;
      if (item.attrs) await maybe(o, 'onInflate', m.host, item.attrs, 0);
      await maybe(o, 'onAttach', m.host);
      await maybe(o, 'onCreate', 0);
      const raw = await maybe(o, 'onCreateView', {}, target.o, 0) || (item.layout && env.inflate(item.layout));
      if (raw) {
        item.view = w.state(raw);
        if (item.view.params.width === -2) item.view.params.width = -1;
        await maybe(o, 'onViewCreated', raw, 0);
      }
      await maybe(o, 'onActivityCreated', 0);
    }
    if (item.view && !item.view.parent) w.add(item.target, item.view);
    item.attached = true;
    await move(item, m.stage);
  }
  async function restore(m, previous) {
    for (const item of m.active) if (!previous.some(entry => entry.item === item)) {
      await detach(item, !m.stack.some(snapshot => snapshot.some(entry => entry.item === item)));
    }
    m.active = [];
    for (const { item, hidden } of previous) {
      if (!item.attached) await attach(m, item);
      if (item.view) item.view.el.hidden = hidden;
      m.active.push(item);
    }
    env.invalidate();
  }
  async function pop(host) {
    const m = managers.get(host);
    if (!m?.stack.length) return false;
    await restore(m, m.stack.pop());
    return true;
  }
  function container(id) {
    if (id === 0x01020002) {
      if (!env.view) env.mount(w.handle('FrameLayout').o);
      return w.state(env.view);
    }
    const view = env.view && w.find(w.state(env.view), id);
    if (!view) throw error('IllegalArgumentException', '没有找到 Fragment 的容器');
    return w.state(view);
  }
  async function flush(host) {
    const m = managers.get(host);
    if (!m?.pending.length || m.busy) return false;
    m.busy = true;
    try {
      let n = 0;
      while (m.pending.length) {
        bounded(++n, 32);
        const { actions, remember } = m.pending.shift();
        if (remember) {
          bounded(m.stack.length, 11);
          m.stack.push(m.active.map(item => ({ item, hidden: item.view?.el.hidden ?? false })));
        }
        for (const { op, id, o, tag, target } of actions) {
          const item = record(o);
          if (op === 'show' || op === 'hide') {
            if (item.view) item.view.el.hidden = op === 'hide';
            await maybe(o, 'onHiddenChanged', +(op === 'hide'));
            continue;
          }
          const parent = target || (op === 'remove' ? item.target : container(id));
          if (op === 'replace' || op === 'remove') {
            for (const current of [...m.active]) {
              if (op === 'remove' ? current !== item : current.target !== parent) continue;
              m.active.splice(m.active.indexOf(current), 1);
              await detach(current, !m.stack.some(snapshot => snapshot.some(entry => entry.item === current)));
            }
            if (op === 'remove') continue;
          }
          if (item.attached) throw error('IllegalStateException', 'Fragment 已添加');
          bounded(m.active.length, 31);
          item.target = parent; item.tag = tag; item.id = id;
          m.active.push(item);
          await attach(m, item);
        }
      }
      env.invalidate();
      return true;
    } finally { m.busy = false; }
  }
  function enqueue(m, tx, now) {
    bounded(m.pending.length, 23);
    m.pending.push(tx);
    if (now) return flush(m.host);
    if (m.pending.length === 1) env.enqueue(() => flush(m.host));
    return ++m.count;
  }
  env.fragmentFromXml = (s, name, tag, attrs) => {
    const path = name.startsWith('.') ? data.packageName + name : name;
    const t = data.types.indexOf('L' + path.replaceAll('.', '/') + ';');
    if (t < 0 || env.base[t] !== 'Fragment' || data.parents[t] < 0) {
      env.warn('无法创建布局中的 Fragment ' + name.slice(0, 120)); return;
    }
    const o = env.make(t);
    env.call(o, '<init>');
    Object.assign(record(o), { attrs, tag, id: s.id });
    enqueue(manager(env.host), { actions: [{ op: 'add', o, tag, target: s, id: s.id, fromXml: true }] });
  };
  env.fragments = { flush, pop };
  env.lifecycle = async (host, name) => {
    const m = managers.get(host);
    const stage = { onStart: 1, onResume: 2, onPause: 1, onStop: 0, onDestroy: 0 }[name];
    if (name === 'onStart' || name === 'onResume') await maybe(host, name);
    if (m && stage != null) {
      m.stage = stage;
      for (const item of m.active) await move(item, stage);
      if (name === 'onDestroy') {
        const all = new Set([...m.active, ...m.stack.flat().map(entry => entry.item)]);
        for (const item of all) await detach(item, true);
        managers.delete(host);
      }
    }
    if (name !== 'onStart' && name !== 'onResume') await maybe(host, name);
  };
  env.extend('Activity', (o, name, a, m, type, next) => {
    if (name === 'getFragmentManager' || name === 'getSupportFragmentManager') return manager(o);
    return next();
  });
  env.api('FragmentManager', (m, name, [x], method, type) => {
    // XML fragments are discoverable immediately after setContentView, even
    // before the first asynchronous lifecycle flush has built their views.
    const find = key => m.active.findLast(f => f[key] === x)?.o ||
      m.pending.flatMap(t => t.actions).find(a => a.fromXml && a[key] === x)?.o || 0;
    switch (name) {
      case 'beginTransaction': {
        const tx = {};
        transactions.set(tx, { manager: m, actions: [] });
        return tx;
      }
      case 'executePendingTransactions': return flush(m.host);
      case 'getBackStackEntryCount': return m.stack.length;
      case 'getFragments': return { items: m.active.map(v => v.o) };
      case 'isStateSaved': return false;
      case 'findFragmentById': return find('id');
      case 'findFragmentByTag': return find('tag');
      case 'popBackStack': env.enqueue(() => pop(m.host)); return;
      case 'popBackStackImmediate': return pop(m.host);
      default: env.unsupported(type, name);
    }
  });
  env.api('FragmentTransaction', (o, name, [x, y, z], method, type) => {
    const tx = transactions.get(o);
    if (!tx || tx.committed) throw error('IllegalStateException', '无效的 Fragment 事务');
    bounded(tx.actions.length, 16);
    switch (name) {
      case 'setTransition':
      case 'setCustomAnimations':
      case 'setReorderingAllowed': return o;
      case 'addToBackStack': tx.remember = true; return o;
      case 'add':
      case 'replace': {
        let fragment = y;
        if (y?.typeIndex != null) {
          fragment = env.make(y.typeIndex); env.call(fragment, '<init>');
          record(fragment).args = z;
          z = 0;
        }
        tx.actions.push({ op: name, id: x, o: fragment, tag: z }); return o;
      }
      case 'remove':
      case 'show':
      case 'hide': tx.actions.push({ op: name, o: x }); return o;
      case 'commit':
      case 'commitAllowingStateLoss':
      case 'commitNow':
      case 'commitNowAllowingStateLoss':
        tx.committed = true;
        return enqueue(tx.manager, tx, name.startsWith('commitNow'));
      default: env.unsupported(type, name);
    }
  });
  env.api('Fragment', (o, name, [x, y], method, type) => {
    const item = record(o);
    if (/^on(?:Inflate|Attach|Create|Start|Resume|ActivityCreated|ViewCreated|ViewStateRestored|HiddenChanged|Pause|Stop|SaveInstanceState|Destroy|DestroyView|Detach)$/.test(name)) return;
    switch (name) {
      case '<init>': if (method.args[0] === 'I') item.layout = x; return;
      case 'onCreateView': return item.layout ? env.inflate(item.layout) : 0;
      case 'getActivity':
      case 'requireActivity':
      case 'getContext':
      case 'requireContext': return item.host || 0;
      case 'setArguments': item.args = x; return;
      case 'getArguments': return item.args || 0;
      case 'requireArguments': if (!item.args) throw error('IllegalStateException'); return item.args;
      case 'getId': return item.id || 0;
      case 'getTag': return item.tag || 0;
      case 'isAdded': return !!item.attached;
      case 'isHidden': return !!item.view?.el.hidden;
      case 'isVisible': return item.attached && !item.view?.el.hidden;
      case 'getFragmentManager':
      case 'getParentFragmentManager': return manager(item.host);
      case 'requireView':
      case 'getView': return item.view?.o || 0;
      case 'getLayoutInflater':
      case 'getResources': return {};
      case 'getText':
      case 'getString': return y ? env.format(env.resource(x), y) : env.resource(x);
      case 'setHasOptionsMenu': return;
      default: env.unsupported(type, name);
    }
  });
};
