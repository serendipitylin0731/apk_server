import * as fs from 'node:fs/promises';
import https from 'node:https';
import * as path from 'node:path';
import { atomicJson, locked } from './io';

const stationUrl = 'https://kyfw.12306.cn/otn/resources/js/framework/station_name.js';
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

async function download(signal: AbortSignal): Promise<string> {
  // This request has a fixed destination and no user-supplied headers, URLs
  // or cookies. Use the extension host's proxy settings for this agent alone.
  const options = { keepAlive: false, proxyEnv: process.env };
  const agent = process.env.https_proxy || process.env.HTTPS_PROXY ? new https.Agent(options) : undefined;
  try {
    const response = await new Promise<import('node:http').IncomingMessage>((resolve, reject) => {
      https.get(new URL(stationUrl), { agent, signal, headers: { 'Accept-Encoding': 'identity' } }, resolve).on('error', reject);
    });
    if (response.statusCode !== 200) {
      response.destroy();
      throw new Error('车站目录请求失败。');
    }
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > maxBytes) { throw new Error('车站目录过大。'); }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks).toString('utf8');
  } finally {
    agent?.destroy();
  }
}

async function readCached(file: string) {
  try {
    const stat = await fs.lstat(file);
    if (!stat.isFile() || stat.size > 2 * maxBytes) { return; }
    const source: unknown = JSON.parse(await fs.readFile(file, 'utf8'));
    if (typeof source === 'string') { return parseStationCatalog(source); }
  } catch { /* Missing or malformed cache entries are replaced on success. */ }
}

export async function loadStationCatalog(root: string, refresh: boolean, signal: AbortSignal) {
  const file = path.join(root, '.apk_server', 'rail-stations.json');
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
  return locked(file + '.lock', deadline, async () => {
    const cached = await readCached(file);
    deadline.throwIfAborted();
    if (cached && !refresh) { return { catalog: cached, notice: '' }; }
    try {
      const source = await download(deadline);
      const catalog = parseStationCatalog(source);
      deadline.throwIfAborted();
      await atomicJson(file, source).catch(() => undefined);
      return { catalog, notice: '' };
    } catch (error) {
      signal.throwIfAborted();
      if (cached) { return { catalog: cached, notice: '车站目录更新失败，正在使用上次缓存。' }; }
      throw error;
    }
  });
}

// Serialized into this application's sandbox before its own scripts run.
// The host only pushes public station data, with no privileged request channel.
export function installStationCatalog(): void {
  const fetchFromPage = window.fetch.bind(window);
  const stations = new Promise<{ catalog?: unknown; error?: string }>(resolve => {
    const receive = (event: MessageEvent) => {
      if (event.source !== window.parent || event.data?.type !== 'apkPreview.stations') { return; }
      window.removeEventListener('message', receive);
      resolve(event.data);
    };
    window.addEventListener('message', receive);
  });
  window.fetch = async (input, init) => {
    if (typeof input !== 'string' || !input.startsWith('/api/')) { return fetchFromPage(input, init); }
    const route = input.split(/[?#]/, 1)[0];
    if (route === '/api/live/catalog' && (init?.method ?? 'GET').toUpperCase() === 'GET') {
      const result = await stations;
      if (result.catalog) { return Response.json(result.catalog); }
      return Response.json({ error: result.error }, { status: 503 });
    }
    return Response.json({ error: '行程规划需要应用内的 Python 服务，本地预览支持选择车站。' }, { status: 503 });
  };
}
