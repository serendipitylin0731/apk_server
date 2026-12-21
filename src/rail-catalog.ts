import * as fs from 'node:fs/promises';
import { downloadRail, stationUrl } from './rail-network';
import * as path from 'node:path';
import { atomicJson, locked } from './io';

const maxBytes = 1024 * 1024;

interface Station { name: string; code: string; pinyin: string; initials: string }
interface City { name: string; pinyin: string; initials: string; initial: string; stations: Station[] }

// The official feed is a JavaScript assignment. Read its delimited records
// as data only, without evaluating the downloaded file or injecting its text.
export function parseStationCatalog(source: string) {
  if (Buffer.byteLength(source) > maxBytes) { throw new Error('车站目录过大。'); }
  const match = /^\s*var\s+station_names\s*=\s*(['"])(@[^'"]+)\1\s*;?\s*$/.exec(source);
  if (!match) { throw new Error('车站目录格式不正确。'); }
  const records = match[2].slice(1).split('@', 10001);
  if (records.length > 10000) { throw new Error('车站目录条目过多。'); }
  const groups = new Map<string, City>();
  for (const record of records) {
    if (record.length > 512) { throw new Error('车站记录过长。'); }
    const [, name, code, pinyin, initials, , , cityName] = record.split('|');
    if (!name || !cityName || !code || !/^[a-z]{3}$/i.test(code) || !pinyin || !initials ||
        /[<>\u0000-\u001f]/.test(record)) { throw new Error('车站记录不完整。'); }
    let city = groups.get(cityName);
    if (!city) {
      city = { name: cityName, pinyin: '', initials: '', initial: '#', stations: [] };
      groups.set(cityName, city);
    }
    city.stations.push({ name, code: code.toUpperCase(), pinyin, initials });
    if (name === cityName) {
      city.pinyin = pinyin;
      city.initials = initials;
      city.initial = pinyin[0].toUpperCase();
    }
  }
  const byName = new Intl.Collator('zh-CN');
  const cities = [...groups.values()].sort((a, b) => byName.compare(a.name, b.name));
  for (const city of cities) {
    city.stations.sort((a, b) => byName.compare(a.pinyin, b.pinyin) || byName.compare(a.name, b.name));
  }
  return { cities, city_count: cities.length, station_count: records.length };
}

async function readCached(file: string) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 2 * maxBytes) { return; }
    const source: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
    if (typeof source === 'string') { return { catalog: parseStationCatalog(source), source }; }
  } catch { /* Missing or malformed cache entries are replaced on success. */ }
}

export async function loadStationCatalog(root: string, refresh: boolean, signal: AbortSignal) {
  const file = path.join(root, '.apk_server', 'rail-stations.json');
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  return locked(file + '.lock', deadline, async () => {
    const cached = await readCached(file);
    deadline.throwIfAborted();
    if (cached && !refresh) { return { ...cached, notice: '' }; }
    try {
      const download = await downloadRail(stationUrl, undefined, deadline);
      if (download.status !== 200) { throw new Error('车站目录请求失败。'); }
      const source = download.body.toString('utf8');
      const catalog = parseStationCatalog(source);
      deadline.throwIfAborted();
      await atomicJson(file, source).catch(() => undefined);
      return { source, catalog, notice: '' };
    } catch (error) {
      signal.throwIfAborted();
      if (cached) { return { ...cached, notice: '车站目录更新失败，正在使用上次缓存。' }; }
      throw error;
    }
  });
}
