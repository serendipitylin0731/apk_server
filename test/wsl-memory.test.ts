import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { availableBytes, checkHeadroom } from '../src/wsl-memory';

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
  for (const starting of [true, false]) {
    assert.throws(() => checkHeadroom(8 * gib, 'full avg10=2.00 avg60=1.00', starting), /内存持续阻塞/);
    assert.throws(() => checkHeadroom(8 * gib, 'some avg10=0.00', starting), /无法读取/);
  }
});
