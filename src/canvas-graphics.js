// Android drawing primitives mapped to a browser 2D context. The APK owns
// the draw order, coordinates, typography, hit testing and animation timing.
module.exports = function graphics(env) {
  'use strict';
  const { api, unsupported } = env;
  const probe = document.createElement('canvas').getContext('2d');
  const font = p => (p.face || '500') + ' ' + Math.min(1024, Math.max(.5, p.size)) +
    'px ' + (p.face === 'normal' ? 'AppTitle, ' : '') + 'system-ui, "Microsoft YaHei", sans-serif';
  const rgb = n => '#' + (n & 0xffffff).toString(16).padStart(6, '0');
  const rgba = n => rgb(n) + (n >>> 24).toString(16).padStart(2, '0');
  api('Color', (o, name, [r, g, b]) => 0xff000000 | r << 16 | g << 8 | b);
  api('Typeface', (o, name, [family, value]) => {
    if (name === 'create') return value === 1 ? '700' : '500';
    return env.asset('assets/' + value).then(async bytes => {
      const face = new FontFace('AppTitle', bytes);
      document.fonts.add(await face.load());
      return 'normal';
    });
  });
  api('Rect RectF', (o, name, [x = 0, y = 0, z = 0, w = 0], m, type) => {
    switch (name) {
      case '<init>':
      case 'set': o.left = x; o.top = y; o.right = z; o.bottom = w; return;
      case 'centerX': return (o.left + o.right) / 2;
      case 'centerY': return (o.top + o.bottom) / 2;
      case 'width': return o.right - o.left;
      case 'height': return o.bottom - o.top;
      case 'contains': return x >= o.left && x < o.right && y >= o.top && y < o.bottom;
      case 'offset': o.left += x; o.top += y; o.right += x; o.bottom += y; return;
      default: unsupported(type, name);
    }
  });
  api('Path', (o, name, a) => {
    switch (name) {
      case '<init>':
      case 'rewind': o.path = new Path2D(); return;
      case 'close': o.path.closePath(); return;
      case 'moveTo': o.path.moveTo(...a); return;
      case 'lineTo': o.path.lineTo(...a); return;
      case 'cubicTo': o.path.bezierCurveTo(...a); return;
      case 'quadTo': o.path.quadraticCurveTo(...a); return;
      default: unsupported('Path', name);
    }
  });
  api('LinearGradient', (o, name, a) => {
    o.points = a.slice(0, 4);
    o.colors = typeof a[4] === 'number' ? a.slice(4, 6) : a[4];
    o.stops = typeof a[4] === 'number' ? null : a[5];
    env.bounded(o.colors.length, 256);
  });
  api('Paint Paint$FontMetrics', (o, name, [x], m, type) => {
    switch (name) {
      case '<init>': Object.assign(o, { color: 0xff000000, alpha: 1, size: 16, width: 1, align: 'left' }); return;
      case 'setColor': o.color = x; o.alpha = (x >>> 24) / 255; return;
      case 'setAlpha': o.alpha = Math.min(255, Math.max(0, x)) / 255; return;
      case 'setStyle': o.stroke = x === 'STROKE'; return;
      case 'setStrokeWidth': o.width = x; return;
      case 'setStrokeJoin': o.join = x === 'ROUND' ? 'round' : 'miter'; return;
      case 'setStrokeCap': o.cap = x === 'ROUND' ? 'round' : 'butt'; return;
      case 'setShader': o.shader = x; return x;
      case 'setTextAlign': o.align = x === 'CENTER' ? 'center' : 'left'; return;
      case 'setTextSize': o.size = x; return;
      case 'setTypeface': o.face = x === 'DEFAULT_BOLD' ? '700' : x; return x;
      case 'measureText': probe.font = font(o); return probe.measureText(x).width;
      case 'ascent': return -.82 * o.size;
      case 'descent': return .22 * o.size;
      case 'getFontMetrics':
        x.ascent = -.82 * o.size; x.descent = .22 * o.size;
        return x.descent - x.ascent;
      default: unsupported(type, name);
    }
  });
  function apply(ctx, p, text) {
    let style = rgb(p.color);
    if (p.shader) {
      const { points, colors, stops } = p.shader;
      style = ctx.createLinearGradient(...points);
      for (let i = 0; i < colors.length; i++) {
        const t = stops ? env.float(stops[i]) : i / (colors.length - 1);
        style.addColorStop(Math.min(1, Math.max(0, t)), rgba(colors[i]));
      }
    }
    ctx.globalAlpha = p.alpha;
    ctx.fillStyle = ctx.strokeStyle = style;
    ctx.lineWidth = p.width || 1;
    ctx.lineJoin = p.join || 'miter';
    ctx.lineCap = p.cap || 'butt';
    if (text) { ctx.font = font(p); ctx.textAlign = p.align; }
  }
  api('Canvas', (o, name, a) => {
    const [x, y, z, w, rx] = a, ctx = o.ctx, p = a.at(-1);
    switch (name) {
      case '<init>': o.ctx = x.image.getContext('2d'); return;
      case 'save': ctx.save(); o.depth = (o.depth || 0) + 1; return env.bounded(o.depth, 128);
      case 'restore': ctx.restore(); o.depth--; return;
      case 'translate': ctx.translate(x, y); return;
      case 'rotate': ctx.translate(y, z); ctx.rotate(x * Math.PI / 180); ctx.translate(-y, -z); return;
      case 'scale':
        if (z !== undefined) ctx.translate(z, w);
        ctx.scale(x, y);
        if (z !== undefined) ctx.translate(-z, -w);
        return;
      case 'drawColor':
      case 'drawPaint':
        ctx.save();
        if (name === 'drawColor') { ctx.globalAlpha = 1; ctx.fillStyle = rgba(x); }
        else apply(ctx, p);
        ctx.resetTransform(); ctx.fillRect(0, 0, ctx.canvas.width, ctx.canvas.height); ctx.restore();
        return;
      case 'drawBitmap': {
        ctx.globalAlpha = p ? p.alpha : 1;
        const width = z.right - z.left, height = z.bottom - z.top;
        if (y) ctx.drawImage(x.image, y.left, y.top, y.right - y.left, y.bottom - y.top, z.left, z.top, width, height);
        else ctx.drawImage(x.image, z.left, z.top, width, height);
        return;
      }
    }
    apply(ctx, p, name === 'drawText');
    ctx.beginPath();
    switch (name) {
      case 'drawText':
        if (p.stroke) ctx.strokeText(x, y, z); else ctx.fillText(x, y, z);
        return;
      case 'drawLine': ctx.moveTo(x, y); ctx.lineTo(z, w); ctx.stroke(); return;
      case 'drawPath':
        if (p.stroke) ctx.stroke(x.path); else ctx.fill(x.path);
        return;
      case 'drawCircle': ctx.arc(x, y, Math.max(0, z), 0, 2 * Math.PI); break;
      case 'drawRoundRect': ctx.roundRect(x, y, z - x, w - y, Math.max(0, rx)); break;
      default: unsupported('Canvas', name);
    }
    if (p.stroke) ctx.stroke(); else ctx.fill();
  });
};
