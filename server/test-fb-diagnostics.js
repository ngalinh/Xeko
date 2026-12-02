'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const { diagnosePostSurface } = require('./src/playwright/fb-composer');

function fixture(label) {
  const button = {
    tagName: 'BUTTON', textContent: 'Đăng', getClientRects: () => [1],
    getAttribute: name => name === 'aria-label' ? label : null,
    closest: () => dialog,
  };
  const dialog = {
    getClientRects: () => [1], getAttribute: () => 'Cài đặt bài viết',
    querySelectorAll: () => [button],
  };
  const document = {
    body: { querySelectorAll: () => [button] },
    querySelectorAll: selector => selector.includes('h1,') ? [] : [dialog],
  };
  // Array custom properties disappear at a serialization boundary. The
  // diagnostic result must be an object with explicit serializable fields.
  const result = vm.runInNewContext('(' + diagnosePostSurface.toString() + ')()', {
    document, getComputedStyle: () => ({ visibility: 'visible' }),
  });
  return JSON.parse(JSON.stringify(result));
}

test('diagnostics preserve global buttons across serialization, even without headings', async () => {
  const result = fixture('Đăng');
  assert.deepEqual(result.headings, []);
  assert.equal(result.globalButtons.length, 1);
  const source = fs.readFileSync(require.resolve('./src/playwright/post'), 'utf8');
  const start = source.indexOf('async function _diagPostSurfaceWalk(');
  const end = source.indexOf('\n}\n', start) + 2;
  const logs = [];
  const context = vm.createContext({ diagnosePostSurface, logger: { warn: s => logs.push(s) } });
  vm.runInContext(source.slice(start, end), context);
  await context._diagPostSurfaceWalk({ evaluate: async () => result });
  assert.ok(logs.some(s => s.includes('1 nút khớp regex')));
  assert.ok(!logs.some(s => s.includes('Không tìm thấy nút nào')));
});

test('diagnostics preserve raw dialog button labels across serialization', () => {
  const result = fixture('Đăng bài viết');
  assert.deepEqual(result.globalButtons, []);
  assert.equal(result.rawButtonsInDialogs[0].buttons[0].ariaLabel, 'Đăng bài viết');
  assert.equal(result.rawButtonsInDialogs[0].buttons[0].text, 'Đăng');
});
