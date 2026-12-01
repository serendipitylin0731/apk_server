import { strict as assert } from 'node:assert';
import { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { DisplayStream } from '../src/display-stream';
import { test } from 'node:test';
import { inflateSync, crc32 } from 'node:zlib';
import { encodeRgb } from '../src/screenshot';

test('raw Android frames retain the original pixels and dimensions in the fast PNG path', async () => {
  const raw = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  const png = await encodeRgb(raw, 2, 2);
  assert.ok(png);
  assert.equal(png.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.equal(png.readUInt32BE(16), 2); assert.equal(png.readUInt32BE(20), 2);
  for (let off = 8; off < png.length;) {
    const length = png.readUInt32BE(off);
    assert.equal(png.readUInt32BE(off + length + 8), crc32(png.subarray(off + 4, off + length + 8)));
    if (png.toString('ascii', off + 4, off + 8) === 'IDAT') {
      assert.deepEqual(inflateSync(png.subarray(off + 8, off + 8 + length)), Buffer.from([0, ...raw.subarray(0, 6), 0, ...raw.subarray(6)]));
    }
    off += length + 12;
  }
  await assert.rejects(encodeRgb(raw.subarray(1), 2, 2));
});

test('display packets can split or contain multiple frames while only the latest completed frame is kept', () => {
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), kill: () => true
  });
  let delivered = 0, stopped = 0;
  const stream = new DisplayStream(2, 1, child as unknown as ChildProcessWithoutNullStreams,
    () => delivered++, (available, paused) => { assert.ok(available && paused); stopped++; });
  try {
    child.stdout.write(Buffer.from([1, 2]));
    assert.equal(stream.take(), undefined);
    child.stdout.write(Buffer.from([3, 4, 5, 6, 7, 8, 9, 10, 11, 12]));
    assert.equal(delivered, 2);
    assert.deepEqual(stream.take(), Buffer.from([7, 8, 9, 10, 11, 12]));
    assert.equal(stream.take(), undefined);
  } finally { stream.stop(true); }
  child.emit('close');
  assert.equal(stopped, 1);
});
