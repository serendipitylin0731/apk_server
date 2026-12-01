import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { availableBytes, checkHeadroom, effectiveAvailable } from '../src/wsl-memory';

const gib = 1024 ** 3;
const idle = 'some avg10=4.00 avg60=0.0\nfull avg10=0.00 avg60=0.00';
test('WSL admission uses available physical RAM and reserves space for other processes', () => {
  assert.equal(availableBytes('MemTotal: 9900000 kB\nMemAvailable:  1024 kB\nSwapFree: 20000 kB'), 1024 ** 2);
  assert.throws(() => availableBytes('MemFree: 9999999 kB'));
  assert.throws(() => checkHeadroom(6 * gib - 1, idle, true), /启动需要至少 6/);
  checkHeadroom(6 * gib, idle, true);
});
test('WSL runtime stops on low headroom, sustained stalls or unreadable telemetry', () => {
  checkHeadroom(1.5 * gib, idle, false);
  assert.throws(() => checkHeadroom(1.5 * gib - 1, idle, false), /正在结束/);
  const reclaim = 'full avg10=2.00 avg60=1.00';
  assert.throws(() => checkHeadroom(8 * gib, reclaim, true), /内存持续阻塞/);
  assert.throws(() => checkHeadroom(6 * gib - 1, reclaim, false), /内存持续阻塞/);
  checkHeadroom(6 * gib, reclaim, false);
  for (const starting of [true, false]) {
    assert.throws(() => checkHeadroom(8 * gib, 'full avg10=10.00 avg60=1.00', starting), /内存持续阻塞/);
    assert.throws(() => checkHeadroom(8 * gib, 'some avg10=0.00', starting), /无法读取/);
  }
});

test('WSL respects ancestor high limits and a bounded cgroup namespace root', () => {
  const root = '/sys/fs/cgroup';
  const files = new Map([
    [root + '/memory.max', String(7 * gib)], [root + '/memory.high', 'max'], [root + '/memory.current', String(2 * gib)],
    [root + '/task/memory.max', 'max'], [root + '/task/memory.high', String(4 * gib)], [root + '/task/memory.current', String(2 * gib)]
  ]);
  const read = (file: string) => {
    const value = files.get(file);
    if (!value) { throw Object.assign(new Error('missing controller file'), { code: 'ENOENT' }); }
    return value;
  };
  assert.equal(effectiveAvailable([root], 12 * gib, read), 5 * gib);
  assert.equal(effectiveAvailable([root + '/task'], 12 * gib, read), 2 * gib);
  files.delete(root + '/memory.max');
  assert.equal(effectiveAvailable([root], 12 * gib, read), 12 * gib);
  files.delete(root + '/task/memory.max');
  assert.throws(() => effectiveAvailable([root + '/task'], 12 * gib, read));
});
