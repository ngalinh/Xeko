const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = name => fs.readFileSync(path.join(__dirname, name), 'utf8');

function extractAfter(source, marker, from) {
  const start = source.indexOf(marker, from) + marker.length;
  const end = source.indexOf('\n});\n', start) + '\n}'.length;
  return { source: source.slice(start, end), end };
}

function extractHandlers(source) {
  const get = extractAfter(source, "app.get('/api/ai/guide', ", 0);
  const put = extractAfter(source, "app.put('/api/ai/guide', express.json(), ", get.end);
  return { getHandler: get.source, putHandler: put.source };
}

function makeStore() {
  const map = new Map();
  return {
    settingsStore: {
      get: (key, def) => (map.has(key) ? map.get(key) : def),
      set: (key, value) => { map.set(key, value); },
    },
    getExamplesStore: () => ({}),
  };
}

function runHandler(handlerSource, context, req) {
  vm.createContext(context);
  const fn = vm.runInContext('(' + handlerSource + ')', context);
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(data) { this.data = data; return this; } };
  fn(req, res);
  return res;
}

test('round trip GET/PUT /api/ai/guide: giọng văn đã lưu phải còn nguyên ở lần GET tiếp theo (mô phỏng reload trang)', () => {
  const source = read('index.js');
  const { getHandler, putHandler } = extractHandlers(source);
  const ctx = makeStore();

  const resPut = runHandler(putHandler, ctx, { body: { guides: { '': 'Giọng văn tuỳ chỉnh của mình' } } });
  assert.equal(resPut.statusCode, 200);

  const resGet1 = runHandler(getHandler, ctx, {});
  assert.equal(resGet1.data.guides[''], 'Giọng văn tuỳ chỉnh của mình');

  // Mô phỏng reload trang: GET lại lần nữa, không có PUT nào xen vào — phải vẫn còn.
  const resGet2 = runHandler(getHandler, ctx, {});
  assert.equal(resGet2.data.guides[''], 'Giọng văn tuỳ chỉnh của mình');
});

test('round trip: merge-before-write (client đọc guides mới nhất trước khi lưu lại key \'\') không làm mất key khác', () => {
  const source = read('index.js');
  const { getHandler, putHandler } = extractHandlers(source);
  const ctx = makeStore();

  runHandler(putHandler, ctx, { body: { guides: { 'short|giay': 'guide riêng cho giày' } } });
  // product-deal.js's saveDealVoice(): đọc lại guides hiện có rồi mới ghi đè key ''.
  const guidesBefore = runHandler(getHandler, ctx, {}).data.guides;
  runHandler(putHandler, ctx, { body: { guides: { ...guidesBefore, '': 'giọng văn mới' } } });

  const after = runHandler(getHandler, ctx, {}).data.guides;
  assert.equal(after[''], 'giọng văn mới');
  assert.equal(after['short|giay'], 'guide riêng cho giày');
});
