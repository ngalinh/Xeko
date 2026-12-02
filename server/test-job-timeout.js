const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function extractWithJobTimeout() {
  const code = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
  const start = code.indexOf('function withJobTimeout(');
  const end = code.indexOf('function createJob()');
  if (start === -1 || end === -1 || end <= start) throw new Error('markers not found in index.js');
  const snippet = code.slice(start, end);
  const context = vm.createContext({ setTimeout, clearTimeout, Promise, module: {} });
  vm.runInContext(snippet + '\nmodule.exports = { withJobTimeout, SINGLE_POST_TIMEOUT_MS, MULTI_POST_TIMEOUT_MS };', context);
  return context.module.exports;
}

test('withJobTimeout: promise thắng cuộc đua trước timeout, trả về kết quả bình thường', async () => {
  const { withJobTimeout } = extractWithJobTimeout();
  const result = await withJobTimeout(Promise.resolve('ok'), 1000, 'test');
  assert.equal(result, 'ok');
});

test('withJobTimeout: lỗi thật của promise vẫn ném ra bình thường, không đợi timeout', async () => {
  const { withJobTimeout } = extractWithJobTimeout();
  await assert.rejects(
    withJobTimeout(Promise.reject(new Error('lỗi thật')), 10000, 'test'),
    /lỗi thật/,
  );
});

test('withJobTimeout: promise treo vĩnh viễn (giống browser bị đóng giữa chừng) vẫn phải settle sau ms, không đợi mãi', async () => {
  const { withJobTimeout } = extractWithJobTimeout();
  const neverSettles = new Promise(() => {}); // mô phỏng Playwright await treo mãi
  await assert.rejects(
    withJobTimeout(neverSettles, 50, 'single target'),
    /Timeout.*không có phản hồi.*single target/,
  );
});

test('SINGLE_POST_TIMEOUT_MS ngắn hơn MULTI_POST_TIMEOUT_MS (1 kênh phải chờ ít hơn nhiều kênh)', () => {
  const { SINGLE_POST_TIMEOUT_MS, MULTI_POST_TIMEOUT_MS } = extractWithJobTimeout();
  assert.ok(SINGLE_POST_TIMEOUT_MS > 0);
  assert.ok(MULTI_POST_TIMEOUT_MS > SINGLE_POST_TIMEOUT_MS);
});
