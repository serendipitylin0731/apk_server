// Run only on an isolated GitHub-hosted Linux VM. The allocation probe has its
// own fixed 192 MiB ceiling and runs only after verifying a 128 MiB kernel cap.
const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { checkWslAdmission, spawnLimitedEmulator } = require('../../dist/wsl-memory');
const cgroup = () => path.join('/sys/fs/cgroup', /^0::(.+)$/m.exec(fs.readFileSync('/proc/self/cgroup', 'utf8'))[1]);
const unit = 'apk-preview-emulator.service';
const read = name => fs.readFileSync(name, 'utf8').trim();
const limit = 128 * 1024 ** 2;
async function until(check) {
  for (let i = 0; i < 150; i++) {
    if (check()) return;
    await delay(100);
  }
  throw new Error('Timed out verifying kernel containment');
}
async function worker(dir) {
  const group = cgroup();
  assert.equal(path.basename(group), unit);
  const descendant = spawn('/bin/sleep', ['120'], { detached: true, stdio: 'ignore' });
  fs.writeFileSync(path.join(dir, 'ready'), JSON.stringify({ pid: process.pid, descendant: descendant.pid, group }));
  await until(() => fs.existsSync(path.join(dir, 'allocate')));
  assert.equal(read(path.join(group, 'memory.max')), String(limit));
  const held = Buffer.alloc(192 * 1024 ** 2, 7);
  throw Error('Kernel did not enforce the test limit: ' + held.length);
}
async function main() {
  assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
  assert.doesNotMatch(os.release(), /microsoft|wsl/i);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'apk-memory-test-'));
  const start = () => {
    const child = spawnLimitedEmulator(process.execPath, [__filename, dir], process.env);
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const done = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => resolve({ code, output }));
    });
    return { child, done };
  };
  const ready = path.join(dir, 'ready');
  async function launch() {
    const running = start();
    await Promise.race([until(() => fs.existsSync(ready)), running.done.then(result => { throw Error(result.output); })]);
    return { ...running, ...JSON.parse(read(ready)) };
  }
  const sentinel = spawn('/bin/sleep', ['120'], { stdio: 'ignore' });
  try {
    const first = await launch();
    const denied = await start().done;
    assert.notEqual(denied.code, 0);
    assert.match(denied.output, /already (?:exists|loaded)|already has a fragment/i);
    first.child.stdin.end();
    await first.done;
    await until(() => !fs.existsSync('/proc/' + first.descendant) && !fs.existsSync(first.group));
    fs.unlinkSync(ready);
    const second = await launch();
    // Only lower the limit of this fresh transient service on the hosted VM.
    assert.equal(path.basename(second.group), unit);
    assert.equal(read(path.join(second.group, 'memory.max')), String(4 * 1024 ** 3));
    assert.equal(read(path.join(second.group, 'memory.swap.max')), '0');
    assert.equal(read(path.join(second.group, 'memory.oom.group')), '1');
    execFileSync('sudo', ['tee', path.join(second.group, 'memory.max')], { input: String(limit), stdio: ['pipe', 'ignore', 'inherit'] });
    fs.writeFileSync(path.join(dir, 'allocate'), '');
    const result = await second.done;
    assert.notEqual(result.code, 0);
    assert.match(result.output, /oom.kill|out.of.memory|status=9\/KILL|SIGKILL|signal=KILL/i, result.output);
    await until(() => !fs.existsSync('/proc/' + second.descendant) && !fs.existsSync(second.group));
    fs.unlinkSync(path.join(dir, 'allocate'));
    fs.unlinkSync(ready);
    const third = await launch();
    // Restrict the synthetic caller, without exerting pressure on the VM.
    const caller = cgroup();
    assert.equal(path.basename(caller), 'apk-preview-memory-test-client.service');
    execFileSync('sudo', ['tee', path.join(caller, 'memory.max')], { input: String(768 * 1024 ** 2), stdio: ['pipe', 'ignore', 'inherit'] });
    const stopped = await third.done;
    assert.notEqual(stopped.code, 0);
    assert.match(stopped.output, /低于运行保护线/);
    await until(() => !fs.existsSync('/proc/' + third.descendant) && !fs.existsSync(third.group));
    assert.throws(checkWslAdmission, /启动需要至少 6 GiB/);
    process.kill(sentinel.pid, 0);
    console.log('Verified kernel limits, singleton, owner disconnect, cgroup OOM and admission/runtime checks under a constrained caller. The external sentinel survived.');
  } finally {
    sentinel.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
(process.argv[2] ? worker(process.argv[2]) : main()).catch(error => { console.error(error); process.exit(1); });
