'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { findPostSurface } = require('./src/playwright/fb-composer');
function resolve(html, requireEditor = false) {
  const dom = new JSDOM(html, { runScripts: 'outside-only' });
  dom.window.HTMLElement.prototype.getClientRects = function () {
    return this.closest('[hidden]') ? [] : [1];
  };
  dom.window.eval('window.find = ' + findPostSurface.toString());
  const result = dom.window.find({ token: 'test', requireEditor });
  const ids = [...dom.window.document.querySelectorAll('[data-xeko-post-surface]')].map(el => el.id);
  dom.window.close();
  return { result, ids };
}
const heading = '<div role="dialog" aria-label="Cài đặt bài viết"><h2>Cài đặt bài viết</h2></div>';
const post = '<div role="button" aria-label="Đăng">Đăng</div>';
const legacy = '<div role="dialog" id="outer">' + heading + '<footer>' + post + '</footer></div>';
test('legacy nested settings resolves enclosing modal with Post footer', () => {
  assert.deepEqual(resolve(legacy), { result: true, ids: ['outer'] });
});
test('settings fallback cannot be used for caption entry', () => {
  assert.equal(resolve(legacy, true).result, false);
});
test('sibling dialog or background Post is not selected', () => {
  assert.equal(resolve(heading + '<div role="dialog">' + post + '</div>').result, false);
  assert.equal(resolve(heading + post).result, false);
});
test('multiple actions, multiple modals, hidden action fail closed', () => {
  assert.equal(resolve('<div role="dialog">' + heading + post + post + '</div>').result, false);
  assert.equal(resolve(legacy + legacy).result, false);
  assert.equal(resolve('<div role="dialog">' + heading + '<footer hidden>' + post + '</footer></div>').result, false);
});
test('existing direct and settings layouts still resolve', () => {
  assert.equal(resolve('<div role="dialog" id="direct"><h2>Tạo bài viết</h2><div contenteditable="true" role="textbox"></div>' + post + '</div>', true).result, true);
  assert.equal(resolve('<div role="dialog"><h2>Cài đặt bài viết</h2>' + post + '</div>').result, true);
});
