import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import https from 'node:https';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadStationCatalog, parseStationCatalog } from '../src/rail-catalog';
import { mockHttp, type HttpFixture } from './helpers';

const url = 'https://kyfw.12306.cn/otn/resources/js/framework/station_name.js';
const feed = "\ufeffvar station_names = '@bjn|北京南|VNP|beijingnan|bjn|1|0357|北京|||" +
  "@bj|北京|BJP|beijing|bj|2|0357|北京|||@shhq|上海虹桥|AOH|shanghaihongqiao|shhq|3|021|上海|||';";

test('station feed is parsed as bounded data and grouped for station, city and pinyin search', () => {
  const result = parseStationCatalog(feed);
  assert.equal(result.station_count, 3);
  assert.equal(result.city_count, 2);
  const beijing = result.cities.find(city => city.name === '北京')!;
  assert.equal(beijing.pinyin, 'beijing');
  assert.equal(beijing.initials, 'bj');
  assert.deepEqual(beijing.stations.map(station => station.name), ['北京', '北京南']);
  assert.deepEqual(beijing.stations[1], { name: '北京南', code: 'VNP', pinyin: 'beijingnan', initials: 'bjn' });
  for (const bad of [feed + 'alert(1)', 'var station_names = "@short|row";', '<html>blocked</html>', 'x'.repeat(1024 ** 2 + 1)]) {
    assert.throws(() => parseStationCatalog(bad), /车站/);
  }
});

test('station requests share a cache, reject redirection, and retain the last good data after failed refresh', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-stations-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const replies: Record<string, HttpFixture> = { [url]: { body: feed } };
  const calls: string[] = [];
  const mock = mockHttp(https, replies, calls);
  t.after(() => mock.mock.restore());
  const controller = new AbortController();
  const read = (refresh = false) => loadStationCatalog(root, refresh, controller.signal);
  const [a, b] = await Promise.all([read(), read()]);
  assert.deepEqual(a, b);
  assert.deepEqual(calls, [url]);
  replies[url] = { status: 302, headers: { location: 'http://example.invalid/' } };
  const stale = await read(true);
  assert.deepEqual(stale.catalog, a.catalog);
  assert.match(stale.notice, /缓存/);
  assert.deepEqual(await read(), a);
  assert.deepEqual(calls, [url, url]);
  const file = path.join(root, '.apk_server', 'rail-stations.json');
  await fs.writeFile(file, 'corrupt');
  replies[url] = { body: Buffer.alloc(1024 ** 2 + 1) };
  await assert.rejects(read(), /过大/);
  replies[url] = { body: feed };
  assert.deepEqual(await read(), a);
  controller.abort();
  await assert.rejects(read(true), { name: 'AbortError' });
  assert.deepEqual(calls, [url, url, url, url]);
});
