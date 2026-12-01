import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { androidKey, canUseInputText, GuestKeyboard, keyboardPackage, keyboardSha256 } from '../src/keyboard';

const original = 'com.android.inputmethod.latin/.LatinIME';
const helper = keyboardPackage + '/.PreviewKeyboard';
const fullHelper = keyboardPackage + '/' + keyboardPackage + '.PreviewKeyboard';
const signal = new AbortController().signal;

function keyboardFixture(results: Array<string | Error>, installed = true, defaultIme = original, reply?: (args: string[]) => string | undefined) {
  const commands: string[][] = [];
  let checks = 0;
  const keyboard = new GuestKeyboard(async args => {
    commands.push(args);
    const override = reply?.(args);
    if (override !== undefined) { return Buffer.from(override); }
    if (args.includes('install')) { return Buffer.from('Success\n'); }
    if (args.includes('settings')) { return Buffer.from(defaultIme); }
    if (args.includes('-a')) { return Buffer.from(helper); }
    if (args.includes('list')) { return Buffer.from(original); }
    if (args.includes('broadcast')) {
      const result = results.shift();
      if (result instanceof Error) { throw result; }
      return Buffer.from('Broadcast completed: result=' + result);
    }
    return Buffer.alloc(0);
  }, async (pkg, hash) => { checks++; assert.equal(pkg, keyboardPackage); assert.equal(hash, keyboardSha256); return installed; });
  return { keyboard, commands, checks: () => checks };
}

test('desktop editing keys, Android navigation buttons and printable text have distinct mappings', () => {
  const mapped = ['Enter', 'Backspace', 'Delete', 'Escape', 'Tab', 'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown', 'back', 'home', 'recent', 'enter', 'delete'].map(androidKey);
  assert.deepEqual(mapped, ['66', '67', '112', '111', '61', '21', '22', '19', '20', '122', '123', '92', '93', '4', '3', '187', '66', '67']);
  assert.throws(() => androidKey('__proto__'));
  assert.equal(canUseInputText("a b!'\"$(id)"), true);
  for (const text of ['车票🎫', '%s', 'a\nb', 'a'.repeat(1000)]) { assert.equal(canUseInputText(text), false); }
});

test('guest IME commits exact Unicode, waits for binding, restores the default and reuses the installed component', async () => {
  const fixture = keyboardFixture(['2', '1', '1'], false);
  const text = "中 文🎫 %s $'\\\n";
  await fixture.keyboard.commit(text, signal);
  await fixture.keyboard.commit('下一次', signal);
  assert.equal(fixture.checks(), 1);
  assert.equal(fixture.commands.filter(args => args.includes('install')).length, 1);
  const broadcasts = fixture.commands.filter(args => args.includes('broadcast'));
  assert.equal(broadcasts.length, 3);
  assert.equal(Buffer.from(broadcasts[0].at(-1)!, 'base64').toString(), text);
  assert.equal(fixture.commands.filter(args => args.includes('enable')).length, 1);
  await fixture.keyboard.release();
  assert.deepEqual(fixture.commands.slice(-2), [['shell', 'ime', 'set', "'" + original + "'"], ['shell', 'ime', 'disable', helper]]);
});

test('ambiguous broadcast failure redacts user text, restores the IME and never repeats a possible commit', async () => {
  const fixture = keyboardFixture([new Error('secret input from device')]);
  await assert.rejects(fixture.keyboard.commit('敏感内容', signal), { message: 'Android 文字输入失败。' });
  assert.equal(fixture.commands.filter(args => args.includes('broadcast')).length, 1);
  assert.equal(fixture.commands.some(args => args.includes('install')), false);
  assert.deepEqual(fixture.commands.at(-1), ['shell', 'ime', 'disable', helper]);

  const selected = keyboardFixture(['1'], true, fullHelper);
  await selected.keyboard.commit('文本', signal);
  assert.deepEqual(selected.commands.filter(args => args.includes('ime')), [['shell', 'ime', 'list', '-a', '-s']]);
});

test('an install succeeds before IME discovery, then both commits use the exact registered ID', async () => {
  let enumerations = 0;
  const fixture = keyboardFixture(['1', '1'], false, original, args => {
    if (args.includes('-a')) { return ++enumerations === 1 ? original : original + '\r\n' + fullHelper + '\r\n'; }
    if (args.includes('enable')) { assert.equal(enumerations, 2, 'wait for registration before enabling'); }
  });
  await fixture.keyboard.commit('北京', signal);
  await fixture.keyboard.commit('上海', signal);
  assert.equal(fixture.checks(), 1);
  assert.equal(fixture.commands.filter(args => args.includes('install')).length, 1);
  assert.equal(enumerations, 2, 'a verified component is reused across commits');
  assert.deepEqual(fixture.commands.filter(args => args.includes('enable')).map(args => args.at(-1)), [fullHelper]);
  assert.equal(fixture.commands.filter(args => args.includes('broadcast')).length, 2);
});

test('unknown IME during setup refreshes the registry and retries before the only broadcast', async () => {
  let enables = 0, selections = 0;
  const unknown = 'Unknown input method ' + helper + ' cannot be enabled for user #0';
  const fixture = keyboardFixture(['1'], true, original, args => {
    if (args.includes('enable') && ++enables === 1) { throw new Error(unknown); }
    if (args.includes('set') && args.at(-1) === helper && ++selections === 1) { return unknown; }
  });
  await fixture.keyboard.commit('车票', signal);
  assert.equal(fixture.commands.filter(args => args.includes('-a')).length, 3);
  assert.equal(enables, 2);
  assert.equal(selections, 2);
  assert.equal(fixture.commands.filter(args => args.includes('broadcast')).length, 1);
});

test('cancelling IME discovery sends no text and a later attempt reuses the installed APK', async () => {
  const controller = new AbortController();
  let available = false;
  const fixture = keyboardFixture(['1'], false, original, args => {
    if (args.includes('-a') && !available) { setImmediate(() => controller.abort()); return original; }
  });
  await assert.rejects(fixture.keyboard.commit('已取消', controller.signal), { name: 'AbortError' });
  assert.equal(fixture.commands.some(args => args.includes('enable') || args.includes('broadcast')), false);
  available = true;
  await fixture.keyboard.commit('重新输入', signal);
  assert.equal(fixture.commands.filter(args => args.includes('install')).length, 1);
  assert.equal(fixture.commands.filter(args => args.includes('broadcast')).length, 1);
});
