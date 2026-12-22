import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { budgetFor, groupCapacity, linuxCapacity, monitorMemory } from '../src/memory';

const mib = 1024 ** 2;
const ram = (total: number, available: number, pressure?: string) => ({ total: total * mib, available: available * mib, pressure });

test('memory reserve scales with the host and rejects unknown RAM or swap-only capacity', () => {
  const tiny = linuxCapacity('MemTotal: 1048576 kB\nMemAvailable: 450560 kB\nSwapFree: 8192000 kB');
  assert.ok(budgetFor(tiny).bytes > 0);
  assert.equal(budgetFor(ram(8192, 1024)).critical, true);
  assert.ok(budgetFor(ram(8192, 5000)).bytes > budgetFor(ram(8192, 2000)).bytes);
  for (const data of ['MemFree: 8192000 kB\nSwapFree: 8192000 kB', 'MemTotal: 4096 kB', 'MemAvailable: 1 kB']) {
    assert.equal(budgetFor(linuxCapacity(data)).bytes, 0);
  }
  assert.equal(budgetFor(ram(8192, NaN)).bytes, 0);
  assert.equal(budgetFor(ram(8192, 9000)).bytes, 0);
});

test('tightest ancestor, memory.high, file cache and physical RAM each constrain a preview', () => {
  const host = ram(8192, 5400), group = ram(512, 200);
  assert.equal(groupCapacity('max', 'max', '0', ''), undefined);
  const constrained = groupCapacity(String(800 * mib), String(group.total), String(350 * mib), 'inactive_file ' + (38 * mib));
  assert.deepEqual(constrained, group);
  assert.ok(budgetFor(host, [group]).bytes < budgetFor(host).bytes);
  assert.equal(budgetFor(host, [group, ram(4096, 300)]).critical, true);
  assert.equal(budgetFor(ram(8192, 400), [group]).bytes, 0);
  assert.equal(budgetFor(host, [groupCapacity('max', '100', undefined, '')!]).bytes, 0);
  assert.equal(budgetFor(host, [groupCapacity('max', '100', '102', '')!]).bytes, 0);
});

test('pressure monitor ignores one transient stall, releases on persistent pressure and cancels pending samples', async t => {
  const normal = budgetFor(ram(8192, 4100));
  const pressure = budgetFor(ram(8192, 4100, 'some avg10=0.5 avg60=0.1\nfull avg10=2.00 avg60=0.5'));
  const critical = budgetFor(ram(8192, 100));
  assert.equal(pressure.bytes, 0);
  assert.equal(pressure.critical, false);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const samples = [pressure, normal, pressure, pressure];
  const stop = t.mock.fn(), update = t.mock.fn();
  const cancel = monitorMemory(stop, update, async () => samples.shift()!, 10);
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(10);
    await Promise.resolve();
    assert.equal(stop.mock.callCount(), Number(i === 3));
  }
  assert.equal(update.mock.callCount(), 1);
  cancel();
  const release = monitorMemory(stop, update, async () => critical, 10);
  t.mock.timers.tick(10); await Promise.resolve();
  assert.equal(stop.mock.callCount(), 2);
  release();
  const stale = monitorMemory(stop, update, async () => critical, 10);
  t.mock.timers.tick(10); stale(); await Promise.resolve();
  assert.equal(stop.mock.callCount(), 2);
});
