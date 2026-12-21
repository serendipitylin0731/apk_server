import https from 'node:https';
import { IncomingMessage } from 'node:http';

export const stationUrl = 'https://kyfw.12306.cn/otn/resources/js/framework/station_name.js';
export const timetableUrl = 'https://github.com/wensimehrp/chinese-railway-gtfs/releases/latest/download/output_gtfs.zip';
const endpoints = /^\/(?:otn\/(?:leftTicket\/(?:init|query[A-Za-z]*)|lcQuery\/init|czxx\/queryByTrainNo)|lcquery\/query[A-Za-z]+)$/;
const allowedHeaders = new Set(['user-agent', 'accept', 'accept-language', 'x-requested-with', 'referer', 'cookie']);

export interface RailDownload {
  status: number;
  headers: [string, string][];
  body: Buffer;
  url?: string;
}

// The child never receives a socket, proxy URL or the host's credentials.
// Each GET, including redirects reissued by urllib, must match a public route.
export async function downloadRail(url: string, input: unknown, signal: AbortSignal): Promise<RailDownload> {
  signal.throwIfAborted();
  if (typeof url !== 'string' || url.length > 2048 || /[^\x21-\x7e]|[\\#]/.test(url)) { throw new Error('查询地址无效。'); }
  const target = new URL(url);
  if (target.origin !== 'https://kyfw.12306.cn' || target.username || target.password ||
      (url !== stationUrl && !endpoints.test(target.pathname))) { throw new Error('不支持此查询地址。'); }
  const headers: Record<string, string> = { 'accept-encoding': 'identity' };
  if (input && typeof input === 'object') {
    for (const [key, value] of Object.entries(input)) {
      const name = key.toLowerCase();
      if (!allowedHeaders.has(name) || typeof value !== 'string' || value.length > 4096 || /[^\x20-\x7e]/.test(value)) { continue; }
      if (name === 'referer' && !/^https:\/\/kyfw\.12306\.cn\/otn\/(?:leftTicket|lcQuery)\/init$/.test(value)) { continue; }
      headers[name] = value;
    }
  }
  return get(target, headers, signal, url === stationUrl ? 1024 ** 2 : 2 * 1024 ** 2);
}

// Older packages update a bundled timetable. Follow only the fixed upstream's
// version and asset redirects, without returning signed URLs to the child.
export async function downloadTimetable(signal: AbortSignal): Promise<RailDownload> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
  const headers = { 'user-agent': 'APK-Preview', 'accept-encoding': 'identity' };
  let target = new URL(timetableUrl);
  let release = timetableUrl;
  for (let hop = 0; hop <= 2; hop++) {
    const result = await get(target, headers, deadline, 3 * 1024 ** 2);
    if (result.status === 200 && result.body.readUInt32LE(0) === 0x04034b50) {
      return { status: 200, headers: [['content-type', 'application/zip']], url: release, body: result.body };
    }
    const location = result.headers.find(([name]) => name === 'location')?.[1];
    if (![301, 302, 303, 307, 308].includes(result.status) || !location) { break; }
    const next = new URL(location, target);
    if (next.username || next.password || next.hash || target.origin !== 'https://github.com') { break; }
    if (next.origin === 'https://github.com' && !next.search &&
        /^\/wensimehrp\/chinese-railway-gtfs\/releases\/download\/[\w.-]+\/output_gtfs\.zip$/.test(next.pathname)) {
      release = next.href;
    } else if (next.origin !== 'https://release-assets.githubusercontent.com' ||
        !/^\/github-production-release-asset\/1308629133\/[a-f0-9-]+$/.test(next.pathname)) { break; }
    target = next;
  }
  throw new Error('时刻表更新地址或内容无效。');
}

async function get(target: URL, headers: Record<string, string>, signal: AbortSignal, limit: number): Promise<RailDownload> {
  signal.throwIfAborted();
  const options = { keepAlive: false, proxyEnv: process.env };
  const agent = process.env.https_proxy || process.env.HTTPS_PROXY ? new https.Agent(options) : undefined;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
  try {
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      https.get(target, { agent, signal: deadline, headers }, resolve).on('error', reject);
    });
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > limit) { throw new Error('铁路数据响应过大。'); }
      chunks.push(chunk);
    }
    const forwarded: [string, string][] = [];
    for (const name of ['content-type', 'set-cookie', 'location']) {
      const values = response.headers[name];
      if (values) { for (const value of [values].flat()) { forwarded.push([name, value]); } }
    }
    return { status: response.statusCode ?? 502, headers: forwarded, body: Buffer.concat(chunks) };
  } finally { agent?.destroy(); }
}
