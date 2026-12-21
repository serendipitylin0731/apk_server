import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import https from 'node:https';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { openLocalApk } from '../src/local-apk';
import { installRailBridge, RailBridge, type RailRequest } from '../src/rail-bridge';
import { checkServiceMemory } from '../src/python-service';
import { downloadRail, downloadTimetable, timetableUrl } from '../src/rail-network';
import { mockHttp, type HttpFixture, zip } from './helpers';

test('compatible API, version and service entry work across package IDs without sending the payload to the frame', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-rail-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'fixture.apk');
  const requirements = zip({ 'fixture.pyc': 'private dependency' });
  const read = async (pkg: string, version: string, runtime: boolean, api = true) => {
    const modules: Record<string, string> = {
      'web/index.html': '<script src="/app.js"></script>',
      'web/app.js': api ? 'fetch("/api/live/catalog"); const routes = ["/api/live/jobs","/api/live/estimate","X-Ticket-Plan"];' : 'fetch("/other")',
      'web/train-prefix-guide.html': '<main>guide</main><script>guideOnly()</script>',
      'regional/example/bootstrap/output_gtfs.zip': 'timetable'
    };
    if (runtime) { modules['regional/example/runtime.pyc'] = 'start private application'; }
    await fs.writeFile(file, zip({
      'AndroidManifest.xml': `<manifest package="${pkg}"><application/></manifest>`,
      'assets/chaquopy/build.json': JSON.stringify({ python_version: version }),
      'assets/chaquopy/app.imy': zip(modules),
      'assets/chaquopy/requirements-common.imy': requirements
    }));
    const parsed = await openLocalApk(file, 'test', () => {});
    assert.equal(parsed.render('web:train-prefix-guide.html', 'help').rail, undefined);
    const home = parsed.render(parsed.initial, 'home');
    assert.doesNotMatch(home.page, /private application|private dependency/);
    assert.equal(home.page.match(/<script\b/g)?.length, home.rail ? 2 : 1);
    return home.rail;
  };
  assert.equal(await read('org.demo.regional', '3.13', true, false), undefined);
  const pkg = 'org.demo.regional';
  for (const result of [await read(pkg, '3.12', true), await read(pkg, '3.13', false)]) {
    assert.ok(result && 'unavailable' in result);
  }
  const app = await read(pkg, '3.13', true);
  if (['linux', 'win32'].includes(process.platform) && process.arch === 'x64') {
    assert.ok(app && 'requirements' in app);
    assert.deepEqual(app.requirements, requirements);
    assert.ok(app.timetable);
  } else { assert.ok(app && 'unavailable' in app); }
});

test('startup checks available memory and never treats free swap as available RAM', () => {
  assert.throws(() => checkServiceMemory('MemFree: 8192000 kB\nSwapFree: 8192000 kB'), /512 MiB/);
  assert.throws(() => checkServiceMemory('MemAvailable: 524287 kB\nSwapFree: 8192000 kB'), /512 MiB/);
  assert.doesNotThrow(() => checkServiceMemory('MemAvailable:    524288 kB\nSwapFree: 0 kB'));
  assert.throws(() => checkServiceMemory(NaN), /512 MiB/);
  assert.throws(() => checkServiceMemory(512 * 1024 ** 2 - 1), /512 MiB/);
  assert.doesNotThrow(() => checkServiceMemory(512 * 1024 ** 2));
});

test('the port forwards the real estimate, job and stop requests, preserving headers, errors and ordering', async t => {
  const parent = {};
  const target = new EventTarget();
  const direct = t.mock.fn(async () => Response.json({ direct: true }));
  const frame = Object.assign(target, { parent, fetch: direct as typeof fetch, navigator: { userAgent: 'Test' } });
  Object.defineProperty(globalThis, 'window', { configurable: true, value: frame });
  t.after(() => { Reflect.deleteProperty(globalThis, 'window'); });
  installRailBridge('1.0.7');
  assert.match(window.navigator.userAgent, /TicketPlan-HyperOS\/1\.0\.7/);
  window.localStorage.setItem('background-search', 'true');
  assert.equal(window.localStorage.getItem('background-search'), 'true');
  const pending = frame.fetch('/api/live/catalog');
  const calls: (RailRequest & { id: number })[] = [];
  const port = {
    onmessage: (_message: unknown) => {},
    postMessage: (data: typeof calls[number]) => calls.push(data)
  };
  const send = (source: object) => target.dispatchEvent(Object.assign(new Event('message'), {
    source, data: { type: 'apkPreview.service' }, ports: [port]
  }));
  send({});
  await Promise.resolve();
  assert.equal(calls.length, 0);
  send(parent);
  await Promise.resolve();
  const respond = (id: number, status: number, result: object) => port.onmessage({ data: { id, status, body: JSON.stringify(result) } });
  assert.equal(calls[0].path, '/api/live/catalog');
  respond(1, 200, { station_count: 1 });
  assert.deepEqual(await (await pending).json(), { station_count: 1 });
  const body = JSON.stringify({ origins: ['北京西'], destinations: ['拉萨'] });
  const post = { method: 'POST', headers: { 'X-Ticket-Plan': 'local-ui' }, body };
  const estimate = frame.fetch('/api/live/estimate', post);
  const start = frame.fetch('/api/live/jobs', post);
  await Promise.resolve();
  assert.deepEqual(calls[1], { id: 2, method: 'POST', path: '/api/live/estimate', body, localUI: true });
  const job = 'a'.repeat(32);
  respond(3, 200, { job_id: job });
  respond(2, 200, { estimated_minutes: 4 });
  assert.deepEqual(await (await start).json(), { job_id: job });
  assert.deepEqual(await (await estimate).json(), { estimated_minutes: 4 });
  const stop = frame.fetch('/api/live/jobs/' + job + '/stop', { ...post, body: '{}' });
  await Promise.resolve();
  assert.equal(calls[3].path, '/api/live/jobs/' + job + '/stop');
  respond(4, 400, { error: '请求错误' });
  const failure = await stop;
  assert.equal(failure.status, 400);
  assert.deepEqual(await failure.json(), { error: '请求错误' });
  const abort = new AbortController();
  const cancelled = frame.fetch('/health', { signal: abort.signal });
  abort.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.equal(calls.length, 4);
  assert.equal(direct.mock.callCount(), 0);
  const external = await frame.fetch('https://example.test/api/live/catalog');
  assert.deepEqual(await external.json(), { direct: true });
  assert.equal(direct.mock.callCount(), 1);
});

test('the service rejects unexpected routes, header injection and oversized payloads before starting Python', async () => {
  const bridge = new RailBridge({ module: 'sample.runtime', mode: 'http', app: Buffer.alloc(0), requirements: Buffer.alloc(0) }, 'no-runtime', 'no-workspace', false);
  const valid = { method: 'GET', path: '/health', body: '', localUI: false };
  try {
    for (const invalid of [{ method: 'DELETE' }, { path: '/api/live/jobs/not-an-id' }, { path: '/api/live/estimate' },
      { path: 'file:///etc/passwd' }, { path: '/api/stations?dataset=../../data' }, { path: '/health\r\nHost: secret' },
      { path: '/health\n' }, { path: '/api/live/catalog', body: 'invalid' }, { method: 'POST', path: '/api/live/jobs', body: '文'.repeat(22000) }]) {
      assert.equal((await bridge.request({ ...valid, ...invalid })).status, 400);
    }
  } finally { await bridge.close(); }
  assert.equal((await bridge.request(valid)).status, 503);
});

test('only public 12306 routes and bounded headers can reach the network transport', async t => {
  const host = 'https://kyfw.12306.cn';
  const address = host + '/otn/leftTicket/queryG?leftTicketDTO.from_station=BXP';
  const routes = [address, host + '/otn/leftTicket/init', host + '/otn/lcQuery/init', host + '/lcquery/queryG',
    host + '/otn/czxx/queryByTrainNo?train_no=123'];
  const records: Record<string, HttpFixture> = Object.fromEntries(routes.map(url => [url, {
    body: '{}', headers: { 'content-type': 'application/json', 'set-cookie': 'session=example', 'x-debug': 'hidden' }
  }]));
  const calls: string[] = [];
  const mock = mockHttp(https, records, calls);
  t.after(() => mock.mock.restore());
  const signal = new AbortController().signal;
  for (const value of ['file:///data', 'http://localhost/', 'https://other.test/otn/leftTicket/init',
    'https://username@kyfw.12306.cn/otn/leftTicket/init', host + ':8443/otn/leftTicket/init',
    host + '/otn/login/init', address + '#bad', address + '\n', timetableUrl]) {
    await assert.rejects(downloadRail(value, {}, signal));
  }
  for (const url of routes) {
    const result = await downloadRail(url, { Cookie: 'session=ok', Host: 'bad', Referer: 'https://bad.test',
      Authorization: 'not allowed', 'X-Requested-With': 'XMLHttpRequest', 'User-Agent': 'bad\r\n' }, signal);
    assert.deepEqual(result.headers, [['content-type', 'application/json'], ['set-cookie', 'session=example']]);
    assert.equal(result.body.toString(), '{}');
  }
  assert.deepEqual(calls, routes);
  const options = mock.mock.calls[0].arguments[1] as { headers: Record<string, string> };
  assert.deepEqual(options.headers, { 'accept-encoding': 'identity', cookie: 'session=ok', 'x-requested-with': 'XMLHttpRequest' });
  records[address] = { body: Buffer.alloc(2 * 1024 ** 2 + 1) };
  await assert.rejects(downloadRail(address, {}, signal), /过大/);
});

test('older timetable redirects stay inside the named release, with no signed link returned to the app', async t => {
  const version = timetableUrl.replace('/latest/download/', '/download/gtfs-20261221/');
  const asset = 'https://release-assets.githubusercontent.com/github-production-release-asset/1308629133/abc123?sig=private';
  const records: Record<string, HttpFixture> = {
    [timetableUrl]: { status: 302, headers: { location: version } },
    [version]: { status: 302, headers: { location: asset } },
    [asset]: { body: zip({ 'stops.txt': 'station' }) }
  };
  const calls: string[] = [];
  const mock = mockHttp(https, records, calls);
  t.after(() => mock.mock.restore());
  const signal = new AbortController().signal;
  const data = await downloadTimetable(signal);
  assert.equal(data.url, version);
  assert.deepEqual(data.body, records[asset].body);
  for (const value of ['http://example.test/', version.replace('gtfs/releases', 'other/releases'), asset.replace('1308629133', 'wrong')]) {
    records[version].headers = { location: value };
    await assert.rejects(downloadTimetable(signal));
    assert.equal(calls.includes(value), false);
  }
});
