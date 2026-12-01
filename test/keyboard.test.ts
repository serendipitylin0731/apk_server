import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { androidKey, canUseInputText, GuestKeyboard, keyboardPackage, keyboardSha256 } from '../src/keyboard';

const original = 'com.android.inputmethod.latin/.LatinIME';
const helper = keyboardPackage + '/.PreviewKeyboard';
const signal = new AbortController().signal;

function keyboardFixture(results: Array<string | Error>, installed = true, defaultIme = original) {
  const commands: string[][] = [];
  let checks = 0;
  const keyboard = new GuestKeyboard(async args => {
    commands.push(args);
    if (args.includes('install')) { return Buffer.from('Success\n'); }
    if (args.includes('settings')) { return Buffer.from(defaultIme); }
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
  assert.deepEqual(fixture.commands.slice(-2), [['shell', 'ime', 'set', "'" + original + "'"], ['shell', 'ime', 'disable', helper]]);
});

test('ambiguous broadcast failure redacts user text, restores the IME and never repeats a possible commit', async () => {
  const fixture = keyboardFixture([new Error('secret input from device')]);
  await assert.rejects(fixture.keyboard.commit('敏感内容', signal), { message: 'Android 文字输入失败。' });
  assert.equal(fixture.commands.filter(args => args.includes('broadcast')).length, 1);
  assert.equal(fixture.commands.some(args => args.includes('install')), false);
  assert.deepEqual(fixture.commands.at(-1), ['shell', 'ime', 'disable', helper]);

  const selected = keyboardFixture(['1'], true, helper);
  await selected.keyboard.commit('文本', signal);
  assert.equal(selected.commands.some(args => args.includes('ime')), false);
});
