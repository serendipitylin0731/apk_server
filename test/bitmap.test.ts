import { test, type TestContext } from 'node:test';
import * as assert from 'node:assert/strict';
import launch = require('../src/canvas-runtime');
import bitmap = require('../src/canvas-bitmap');

const image = 'Landroid/graphics/Bitmap;', config = 'Landroid/graphics/Bitmap$Config;';
const crop = [image, 'I', 'I', 'I', 'I'];
const signatures = [crop, [image], [...crop, 'Landroid/graphics/Matrix;', 'Z'], ['I', 'I', config],
  ['[I', 'I', 'I', config], ['[I', 'I', 'I', 'I', 'I', config], ['Landroid/util/DisplayMetrics;', 'I', 'I', config]];

interface Surface { width: number; height: number; draw?: unknown[]; rgba?: Uint8ClampedArray }
interface Picture { width: number; height: number; image: Surface }
type Invoke = (id: number, mode: number, ...values: unknown[]) => Picture;
interface Runtime { start(): void; failureInfo(e: unknown): { operation?: string; exception?: string } }

// Exercise overload dispatch through the same runtime link as compiled DEX.
// Record the canvas operations without decoding any third-party artwork.
function harness(t: TestContext, memory = 4096) {
  let created = 0, transfers = 0, invoke!: Invoke, runtime!: Runtime;
  const createElement = (tag: string) => {
    assert.equal(tag, 'canvas');
    created++;
    return {
      width: 0, height: 0,
      getContext(this: Surface) {
        return {
          drawImage: (...values: unknown[]) => { this.draw = values; },
          createImageData: (width: number, height: number) => {
            transfers++;
            return { width, height, data: new Uint8ClampedArray(width * height * 4) };
          },
          getImageData: (x: number, y: number, width: number, height: number) => {
            assert.deepEqual([x, y, width, height], [0, 0, this.width, this.height]);
            return { width, height, data: this.rgba!.slice() };
          },
          putImageData: (data: { data: Uint8ClampedArray }) => { this.rgba = data.data.slice(); }
        };
      }
    };
  };
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { createElement } });
  Object.defineProperty(globalThis, 'ImageBitmap', { configurable: true, value: class {} });
  t.after(() => { Reflect.deleteProperty(globalThis, 'document'); Reflect.deleteProperty(globalThis, 'ImageBitmap'); });
  const methods = signatures.map(args => ({ owner: 0, name: 'createBitmap', result: image, args }));
  methods.push({ owner: 0, name: 'getPixels', result: 'V', args: ['[I', 'I', 'I', 'I', 'I', 'I', 'I'] });
  launch({ types: [image], parents: [-1], methods, initial: [], memory },
    (ops: { invoke: Invoke }) => { invoke = ops.invoke; return {}; },
    [bitmap, (env: Runtime) => { runtime = env; env.start = () => {}; }], 0, () => []);
  return {
    count: () => created,
    transfers: () => transfers,
    read: (picture: Picture, ...args: unknown[]) => invoke(signatures.length, 0, picture, ...args),
    info: (e: unknown) => runtime.failureInfo(e),
    create: (index: number, ...args: unknown[]) => invoke(index, 3, ...args)
  };
}

test('a bitmap region can start at zero, touch the far edge, or cover the entire image', t => {
  const { create } = harness(t);
  const source = create(3, 8, 5, {});
  const corner = create(0, source, 0, 0, 3, 2);
  assert.deepEqual([corner.width, corner.height], [3, 2]);
  assert.deepEqual(corner.image.draw, [source.image, 0, 0, 3, 2, 0, 0, 3, 2]);
  const edge = create(0, source, 3, 1, 5, 4);
  assert.deepEqual(edge.image.draw, [source.image, 3, 1, 5, 4, 0, 0, 5, 4]);
  const nested = create(2, edge, 1, 0, 4, 4, 0, false);
  assert.deepEqual(nested.image.draw, [edge.image, 1, 0, 4, 4, 0, 0, 4, 4]);
  assert.deepEqual(create(1, source).image.draw, [source.image, 0, 0, 8, 5, 0, 0, 8, 5]);
  assert.notEqual(corner.image, source.image);
  assert.equal(create(6, 0, 4, 2, {}).width, 4);
});

test('invalid and over-budget crops are rejected before drawing and report their API without changing Java errors', t => {
  const { create, count, info } = harness(t, 6 * 16);
  const source = { width: 8, height: 5, image: {} };
  for (const region of [[-1, 1, 2, 2], [1, -1, 1, 2], [0, 0, 0, 1], [0, 0, 1, 0], [7, 1, 2, 1], [0, 5, 1, 1]]) {
    assert.throws(() => create(0, source, ...region), (e: unknown) => {
      assert.deepEqual(info(e), { operation: 'Bitmap.createBitmap', exception: 'IllegalArgumentException' });
      return true;
    });
  }
  assert.throws(() => create(0, 0, 0, 0, 1, 1), { javaType: 'NullPointerException' });
  assert.throws(() => create(1, { ...source, recycled: true }), { javaType: 'IllegalArgumentException' });
  assert.throws(() => create(0, source, 0, 0, 3, 2), (e: unknown) => {
    assert.deepEqual(info(e), { operation: 'Bitmap.createBitmap', exception: 'MemoryBudgetError' });
    return true;
  });
  assert.equal(count(), 0);
});

test('color arrays retain ARGB channels, offsets, padding and reverse row order', t => {
  const { create } = harness(t);
  const colors = Int32Array.of(0x80123456, 0xff000000, 0, 0xff908070, 0x40ffffff);
  const top = [0x12, 0x34, 0x56, 0x80, 0, 0, 0, 255], bottom = [0x90, 0x80, 0x70, 255, 255, 255, 255, 0x40];
  const rgba = (index: number, ...args: number[]) => Array.from(create(index, colors, ...args, {}).image.rgba!);
  assert.deepEqual(rgba(4, 2, 1), top);
  assert.deepEqual(rgba(5, 0, 3, 2, 2), [...top, ...bottom]);
  assert.deepEqual(rgba(5, 3, -3, 2, 2), [...bottom, ...top]);
  assert.throws(() => rgba(5, 2, -3, 2, 2), { javaType: 'ArrayIndexOutOfBoundsException' });
  assert.throws(() => rgba(5, 0, 1, 2, 2), { javaType: 'IllegalArgumentException' });
});

test('bitmap transforms refill matching readbacks without overwriting the original pixels', t => {
  const { create, read, transfers } = harness(t);
  const colors = Int32Array.of(0xff0000ff, 0xff00ff00, 0xffff0000, 0xffff00ff);
  const source = create(4, colors, 2, 2, {});
  const target = new Int32Array(5);
  read(source, target, 3, -3, 0, 0, 2, 2);
  assert.deepEqual(target, Int32Array.of(colors[2], colors[3], 0, colors[0], colors[1]));
  const flipped = create(5, target, 0, 3, 2, 2, {});
  assert.equal(transfers(), 1);
  assert.deepEqual(flipped.image.rgba, Uint8ClampedArray.of(255, 0, 0, 255, 255, 0, 255, 255,
    0, 0, 255, 255, 0, 255, 0, 255));
  read(source, target, 0, 2, 0, 0, 2, 2);
  assert.deepEqual(target.slice(0, 4), colors);
  create(4, target, 1, 4, {});
  assert.equal(transfers(), 2);
  assert.throws(() => read(source, target, 0, -3, 0, 0, 2, 2), { javaType: 'ArrayIndexOutOfBoundsException' });
});

test('a pixel readback is released at the next asynchronous boundary', async t => {
  const { create, read, transfers } = harness(t);
  const colors = Int32Array.of(0xff000000, 0xffffffff);
  const source = create(4, colors, 2, 1, {});
  read(source, colors, 0, 2, 0, 0, 2, 1);
  await Promise.resolve();
  create(4, colors, 2, 1, {});
  assert.equal(transfers(), 2);
});
