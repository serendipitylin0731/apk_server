// Adapter callbacks run against ordinary guest View handles. Retain holders
// across refreshes, so a notifyItemChanged does not recreate unrelated views.
module.exports = function recycler(env) {
  'use strict';
  const { widgets: w, call, maybe, api, bounded, error } = env;
  const attached = new WeakMap(), positions = new WeakMap(), layouts = new WeakMap();
  const maxRows = 128;
  function arrange(s) {
    const layout = layouts.get(s.manager);
    s.vertical = layout?.vertical ?? true;
    const style = s.el.style;
    if (layout?.columns > 1) {
      style.display = 'grid'; style.gridTemplateColumns = 'repeat(' + layout.columns + ',minmax(0,1fr))';
      style.alignContent = 'start';
    } else {
      style.display = 'flex';
      style.flexDirection = (s.vertical ? 'column' : 'row') + (layout?.reverse ? '-reverse' : '');
    }
    w.arrange(s);
  }
  function release(row) {
    const { s, owner, holder } = row;
    w.remove(s, s.children.indexOf(w.state(holder.itemView)));
    positions.delete(holder);
    maybe(owner, 'onViewRecycled', holder);
  }
  function refresh(s, one) {
    if (!s) return;
    s.changes ??= new Set();
    if (one === undefined) s.all = true;
    else s.changes.add(one);
    if (s.queued) return;
    s.queued = true;
    env.enqueue(async () => {
      const { adapter, all, changes } = s;
      s.queued = false; s.changes = new Set(); s.all = false;
      const count = adapter ? bounded(await call(adapter, 'getItemCount'), 1_000_000) : 0;
      if (count > maxRows) env.warn('列表较长，轻量预览一次最多显示 128 项。');
      const start = Math.max(0, Math.min(s.first || 0, count - maxRows));
      const end = Math.min(start + maxRows, count), next = new Map();
      s.first = start;
      const rows = s.rows ?? new Map();
      for (const [i, row] of rows) {
        if (i < start || i >= end || row.owner !== adapter) { release(row); rows.delete(i); }
      }
      for (let i = start; i < end; i++) {
        env.tick();
        let row = rows.get(i);
        const kind = await maybe(adapter, 'getItemViewType', i) ?? 0;
        if (row && row.kind !== kind) { release(row); row = null; }
        if (!row) {
          const holder = await call(adapter, 'onCreateViewHolder', s.o, kind);
          if (!holder?.itemView) throw error('IllegalStateException', '列表项缺少 itemView');
          row = { holder, kind, owner: adapter, s, index: i };
          positions.set(holder, row);
          w.add(s, w.state(holder.itemView), undefined, i - start);
          await call(adapter, 'onBindViewHolder', holder, i);
        } else if (all || changes.has(i)) await call(adapter, 'onBindViewHolder', row.holder, i);
        next.set(i, row);
      }
      s.rows = next;
      if (s.target != null) {
        const row = next.get(s.target);
        if (row) w.state(row.holder.itemView).el.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        s.target = undefined;
      }
      env.invalidate();
    });
  }
  env.extend('RecyclerView', (o, name, [x], m, type, next) => {
    const s = w.state(o, 'RecyclerView');
    switch (name) {
      case 'setLayoutManager': s.manager = x; arrange(s); return;
      case 'getLayoutManager': return s.manager || 0;
      case 'swapAdapter':
      case 'setAdapter': {
        if (s.adapter) {
          attached.delete(s.adapter);
          maybe(s.adapter, 'onDetachedFromRecyclerView', o);
        }
        s.adapter = x; s.first = 0;
        if (x) {
          attached.set(x, s);
          maybe(x, 'onAttachedToRecyclerView', o);
        }
        refresh(s); return;
      }
      case 'getAdapter': return s.adapter || 0;
      case 'getChildAdapterPosition': {
        const index = s.children.indexOf(w.state(x));
        return index < 0 ? -1 : index + (s.first ?? 0);
      }
      case 'findViewHolderForAdapterPosition': return s.rows?.get(x)?.holder || 0;
      case 'scrollToPosition':
      case 'smoothScrollToPosition':
        s.target = x;
        if (!s.rows?.has(x)) s.first = Math.max(0, x - maxRows + 1);
        refresh(s, x); return;
      case 'setHasFixedSize':
      case 'setItemAnimator':
      case 'setItemViewCacheSize':
      case 'addItemDecoration': return;
      default: return next();
    }
  });
  api('RecyclerView$Adapter Landroidx/recyclerview/widget/ListAdapter;', (o, name, [x, y], m, type) => {
    switch (name) {
      case '<init>':
      case 'setHasStableIds':
      case 'onAttachedToRecyclerView':
      case 'onDetachedFromRecyclerView':
      case 'onViewRecycled': return;
      case 'getItemId': return -1n;
      case 'getItemViewType': return 0;
      case 'getItemCount': return o.entries?.items?.length ?? 0;
      case 'getCurrentList': return o.entries || { items: [] };
      case 'getItem': return o.entries?.items?.[x] ?? 0;
      case 'submitList': o.entries = x; refresh(attached.get(o)); if (y) env.enqueue(() => call(y, 'run')); return;
      case 'notifyItemChanged': refresh(attached.get(o), x); return;
      case 'notifyItemInserted':
      case 'notifyItemMoved':
      case 'notifyItemRemoved':
      case 'notifyItemRangeChanged':
      case 'notifyItemRangeInserted':
      case 'notifyItemRangeRemoved':
      case 'notifyDataSetChanged': refresh(attached.get(o)); return;
      default: env.unsupported(type, name);
    }
  });
  api('RecyclerView$ViewHolder', (o, name, [x], m, type) => {
    switch (name) {
      case '<init>': o.itemView = x; return;
      case 'getAdapterPosition':
      case 'getBindingAdapterPosition':
      case 'getAbsoluteAdapterPosition':
      case 'getLayoutPosition': return positions.get(o)?.index ?? -1;
      case 'getItemViewType': return positions.get(o)?.kind ?? 0;
      case 'getBindingAdapter': return positions.get(o)?.owner || 0;
      case 'setIsRecyclable': return;
      default: env.unsupported(type, name);
    }
  });
  api('LinearLayoutManager GridLayoutManager RecyclerView$LayoutManager', (o, name, a, m, type) => {
    const grid = type === 'GridLayoutManager';
    switch (name) {
      case '<init>':
        layouts.set(o, { columns: grid ? bounded(a[1], 32) : 1, vertical: a[grid ? 2 : 1] !== 0,
          reverse: !!a[grid ? 3 : 2] }); return;
      case 'getOrientation': return +layouts.get(o).vertical;
      case 'getSpanCount': return layouts.get(o).columns;
      case 'setStackFromEnd': return;
      default: env.unsupported(type, name);
    }
  });
};
