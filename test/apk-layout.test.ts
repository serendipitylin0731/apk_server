import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { buildApkLayout } from '../src/apk-layout';
import { parseApkResources } from '../src/apk-resources';

const render = (xml: string) => buildApkLayout(Buffer.from(xml), parseApkResources(), 'test-nonce');

test('layout preview translates Android values and uses local browser controls', () => {
  const html = render('<LinearLayout android:orientation="horizontal" xmlns:android="http://schemas.android.com/apk/res/android" android:background="#80775533" android:layout_width="-1"><TextView android:text="你好" android:textSize="15sp"/><EditText android:hint="请输入"/><CheckBox android:checked="true" android:text="选项"/><ScrollView><Button android:text="确定"/></ScrollView><View android:visibility="gone" android:contentDescription="hidden-widget"/></LinearLayout>');
  assert.match(html, /flex-direction:row/);
  assert.match(html, /background-color:#77553380/);
  assert.match(html, /width:100%/);
  assert.match(html, /font-size:15px/);
  assert.match(html, />你好<\/span>/);
  assert.match(html, /placeholder="请输入"/);
  assert.match(html, /<input type="checkbox" checked>选项/);
  assert.match(html, /<button [^>]*>确定<\/button>/);
  assert.ok(!html.includes('hidden-widget'));
});

test('APK attributes and resource values cannot create HTML tags, CSS declarations or executable URLs', () => {
  const xml = Buffer.from('<FrameLayout><TextView text="@string/title" textColor="red;background:url(https://invalid)" textSize="4px;display:none" onClick="arbitrary()"/><WebView src="https://invalid"/><EditText hint="&quot; autofocus=foo" /></FrameLayout>');
  const table = { resolve: (value: string) => value === '@string/title' ? '</style><script>bad()</script>' : value, layouts: () => [] };
  const html = buildApkLayout(xml, table, 'abc123');
  assert.ok(html.includes('style-src \'nonce-abc123\''));
  assert.ok(html.includes('&lt;script&gt;bad()&lt;/script&gt;'));
  assert.ok(html.includes('placeholder="&quot; autofocus=foo"'));
  for (const value of ['<script', 'https://invalid', 'arbitrary()', 'display:none']) assert.ok(!html.includes(value), value);
  assert.throws(() => buildApkLayout(xml, table, '" onload=foo'));
});
