// Exercise the packaged editor logic and Webview against an isolated real Android
// device. Only the VS Code host API and its message transport are substituted.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const path = require('node:path');
const os = require('node:os');
const Module = require('node:module');
const { performance } = require('node:perf_hooks');
const { chromium } = require('playwright-core');
const project = path.resolve(process.env.PREVIEW_PROJECT || path.join(__dirname, '../..'));
const version = require(path.join(project, 'package.json')).version;
const apk = path.resolve(process.argv[2]);
const baseline = version === '0.4.1';
const noOp = { dispose() {} };
const file = (fsPath) => ({ scheme: 'file', fsPath, path: fsPath, toString: () => 'file://' + fsPath });
async function main() {
  const work = await fs.mkdtemp(path.join(os.tmpdir(), 'apk-gesture-device-'));
  const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || '/usr/bin/google-chrome',
    headless: true
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 960 } });
  const messages = [];
  let editor, receive, html, extension, origin;
  const server = http.createServer(async (req, res) => {
    if (req.url === '/') {
      res.setHeader('content-type', 'text/html');
      return res.end(html);
    }
    if (!['/media/preview.js', '/media/preview.css'].includes(req.url)) {
      res.statusCode = 404;
      return res.end();
    }
    res.setHeader('content-type', req.url.endsWith('.js') ? 'application/javascript' : 'text/css');
    res.end(await fs.readFile(path.join(project, req.url.slice(1))));
  });
  const result = { baseline, version, interactionFrames: 0 };
  const folders = ['first', 'second'].map((name) => path.join(work, name));
  const sources = folders.map((dir) => path.join(dir, 'probe.apk'));
  for (const [i, dir] of folders.entries()) {
    await fs.mkdir(dir);
    await fs.copyFile(apk, sources[i]);
  }
  const vscode = {
    Uri: { file, joinPath: (base, ...parts) => file(path.join(base.fsPath, ...parts)) },
    ProgressLocation: { Notification: 15 },
    commands: { registerCommand: () => noOp },
    workspace: {
      isTrusted: true,
      workspaceFolders: folders.map((dir) => ({ uri: file(dir) })),
      getWorkspaceFolder: (uri) => ({ uri: file(path.dirname(uri.fsPath)) }),
      onDidChangeConfiguration: () => noOp,
      getConfiguration: () => ({ get: (k, d) => (k === 'acceleration' ? 'hardware' : d) })
    },
    window: {
      state: { focused: true },
      registerCustomEditorProvider: (_v, provider) => {
        editor = provider;
        return noOp;
      },
      createOutputChannel: () => ({
        ...noOp,
        appendLine: (v) => {
          if (/启动 Android|Boot completed in|ERROR|Android 命令|画面刷新|crash|disk space|截图|Failed|快照|signal|terminated|offline|无法获取/i.test(v))
            console.log(v.slice(0, 220));
        }
      }),
      showInformationMessage: async () => {},
      showErrorMessage: async (v) => {
        console.error(v);
      },
      withProgress: (_opts, run) =>
        run(
          {
            report: (e) => {
              if (e.message) messages.push(e.message);
            }
          },
          { onCancellationRequested: () => noOp }
        )
    }
  };
  const loader = Module._load;
  try {
    Module._load = function (id, ...args) {
      return id === 'vscode' ? vscode : loader.call(this, id, ...args);
    };
    extension = require(path.join(project, 'dist/extension'));
  } finally {
    Module._load = loader;
  }

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    origin = 'http://127.0.0.1:' + server.address().port;
    await page.exposeFunction('toHost', (msg) => receive?.(msg));
    await page.addInitScript(() => {
      window.acquireVsCodeApi = () => ({ postMessage: (msg) => window.toHost(msg) });
    });
    const activate = () => extension.activate({
      subscriptions: [],
      extensionUri: file(project),
      globalStorageUri: file(path.join(work, 'settings')),
      globalState: { get: () => undefined, update: async () => {} }
    });
    activate();
    const open = async (source) => {
      let disposePanel;
      const panel = {
        visible: true,
        onDidDispose: (fn) => {
          disposePanel = fn;
          return noOp;
        },
        onDidChangeViewState: () => noOp,
        dispose() {
          disposePanel?.();
        },
        webview: {
          get html() {
            return html;
          },
          set html(value) {
            html = value;
          },
          cspSource: origin,
          asWebviewUri: (u) => origin + '/' + path.relative(project, u.fsPath),
          onDidReceiveMessage: (fn) => {
            receive = fn;
            return noOp;
          },
          postMessage: async (msg) => {
            if (page.url() !== origin + '/') return false;
            // Playwright's JSON bridge stands in for VS Code's ArrayBuffer transfer.
            if (msg.bytes instanceof ArrayBuffer) {
              const bytes = Buffer.from(msg.bytes);
              if (bytes.readUInt32BE(16) !== msg.width) result.interactionFrames++;
              msg = { ...msg, bytes: undefined, fixtureBytes: bytes.toString('base64') };
            }
            await page.evaluate((m) => {
              if (m.fixtureBytes) {
                m.bytes = Uint8Array.from(atob(m.fixtureBytes), (c) => c.charCodeAt(0)).buffer;
                delete m.fixtureBytes;
              }
              window.postMessage(m, '*');
            }, msg);
            return true;
          }
        }
      };
      await page.goto('about:blank');
      await editor.resolveCustomEditor({ uri: file(source) }, panel);
      await page.goto(origin);
      await page.waitForFunction(value => document.querySelector('#source')?.textContent === value, source);
    };
    const color = async (expected, timeout = 10000) => {
      await page.waitForFunction(
        (value) => {
          const failure = document.querySelector('#error');
          if (failure && !failure.hidden && failure.textContent) throw new Error(failure.textContent);
          const img = document.querySelector('#screen');
          if (!img || img.closest('[hidden]')) return false;
          const w = img instanceof HTMLCanvasElement ? img.width : img.naturalWidth;
          const h = img instanceof HTMLCanvasElement ? img.height : img.naturalHeight;
          if (!w || !h) return false;
          const canvas = document.createElement('canvas');
          canvas.width = canvas.height = 1;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, Math.floor(w / 2), Math.floor(h / 4), 1, 1, 0, 0, 1, 1);
          const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
          return value.some(rgb => [r, g, b].every((v, i) => Math.abs(v - rgb[i]) < 10));
        },
        Array.isArray(expected[0]) ? expected : [expected],
        { timeout, polling: 20 }
      );
    };
    const blue = [18, 52, 86],
      green = [0, 204, 34],
      pink = [255, 0, 102],
      orange = [255, 170, 0];
    await open(sources[0]);
    const start = performance.now();
    await page.locator('#load').click();
    await color(blue, 240000);
    result.firstAppFrameMs = Math.round(performance.now() - start);
    console.log('Cold start', result.firstAppFrameMs);
    const target = page.locator('#screen');
    await target.scrollIntoViewIfNeeded();
    const box = await target.boundingBox(),
      x = box.x + box.width / 2,
      y = box.y + box.height / 4;
    result.tapToVisibleMs = [];
    for (let i = 0; i < 6; i++) {
      const t = performance.now();
      await page.mouse.click(x, y);
      try {
        await color(i % 2 === 0 ? green : blue, 4000);
      } catch (error) {
        if (!baseline) throw error;
        result.tapTimedOut = true;
        break;
      }
      result.tapToVisibleMs.push(Math.round(performance.now() - t));
    }
    const switchStart = performance.now();
    await open(sources[1]);
    await page.locator('#load').click();
    await color([blue, green], 120000);
    result.workspaceSwitchToFrameMs = Math.round(performance.now() - switchStart);
    if (!baseline) {
      for (const mode of ['phone', 'tablet']) {
        if (mode === 'tablet') {
          await page.locator('#tablet').click();
          await page.waitForFunction(() => {
            const screen = document.querySelector('#screen');
            return screen.width > screen.height && !document.querySelector('#tablet').disabled;
          });
        }
        await target.scrollIntoViewIfNeeded();
        const rect = await target.boundingBox();
        const center = rect.x + rect.width / 2;
        await page.mouse.move(center, rect.y + rect.height * 0.25);
        await page.mouse.down();
        const downAt = performance.now();
        try {
          await color(pink, 4000);
        } finally {
          await page.mouse.up();
        }
        const longPressMs = Math.round(performance.now() - downAt);
        await page.mouse.move(center, rect.y + rect.height * 0.88);
        await page.mouse.down();
        try {
          for (let i = 1; i <= 10; i++) {
            await page.mouse.move(center, rect.y + rect.height * (0.88 - i * 0.028));
            await new Promise((resolve) => setTimeout(resolve, 30));
          }
          await color(orange, 4000);
        } finally {
          await page.mouse.up();
        }
        result[mode] = { longPressBeforeReleaseMs: longPressMs, scrolledBeforeRelease: true };
      }
      assert.ok(result.interactionFrames > 0, 'the Android 15 device delivered streamed interaction frames');
      // Save the same portrait profile for both versions before comparing restart.
      await page.locator('#phone').click();
      await page.waitForFunction(() => {
        const screen = document.querySelector('#screen');
        return screen.width < screen.height && !document.querySelector('#phone').disabled;
      });
      await color([orange, blue, green, pink]);
    }
    await extension.deactivate();
    await page.goto('about:blank');
    messages.length = 0;
    activate();
    await open(sources[0]);
    const reopenAt = performance.now();
    await page.locator('#load').click();
    await color([blue, green, pink, orange], 120000);
    result.reopenToFrameMs = Math.round(performance.now() - reopenAt);
    result.requestedQuickBoot = messages.includes('正在恢复 Android 设备快照');
    console.log('DEVICE_RESULT', JSON.stringify(result));
    if (process.env.GITHUB_STEP_SUMMARY)
      await fs.appendFile(
        process.env.GITHUB_STEP_SUMMARY,
        '\n```json\n' + JSON.stringify(result, null, 2) + '\n```\n'
      );
  } catch (error) {
    console.error('Partial measurements:', JSON.stringify(result));
    console.error('Recent progress:', messages.slice(-6));
    console.error(
      'Webview error:',
      await page
        .locator('#error')
        .textContent({ timeout: 1000 })
        .catch(() => null)
    );
    throw error;
  } finally {
    await extension.deactivate();
    await browser.close();
    server.close();
    await fs.rm(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
