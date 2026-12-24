const test = require('node:test');
const assert = require('node:assert/strict');
const { buildProxyAttempts } = require('./src/playwright/get-deal');

test('no primary proxy, empty pool -> just [undefined] (đi thẳng, không proxy)', () => {
  assert.deepEqual(buildProxyAttempts('', []), [undefined]);
  assert.deepEqual(buildProxyAttempts(undefined, undefined), [undefined]);
});

test('primary proxy only, empty pool -> chỉ thử đúng proxy đó', () => {
  assert.deepEqual(buildProxyAttempts('1.2.3.4:8080', []), ['1.2.3.4:8080']);
});

test('thêm tối đa 2 proxy dự phòng từ pool, theo đúng thứ tự, cắt bớt nếu pool nhiều hơn', () => {
  const pool = [
    { host: '1.1.1.1', port: '1000' },
    { host: '2.2.2.2', port: '2000', user: 'u2' },
    { host: '3.3.3.3', port: '3000', user: 'u3', pass: 'p3' },
  ];
  assert.deepEqual(buildProxyAttempts('0.0.0.0:9000', pool), [
    '0.0.0.0:9000', '1.1.1.1:1000', '2.2.2.2:2000:u2',
  ]);
});

test('bỏ proxy đã hết hạn trong pool', () => {
  const pool = [
    { host: '1.1.1.1', port: '1000', expirationDate: '2000-01-01' },
    { host: '2.2.2.2', port: '2000', expirationDate: '2999-01-01' },
  ];
  assert.deepEqual(buildProxyAttempts('', pool), [undefined, '2.2.2.2:2000']);
});

test('bỏ proxy trong pool thiếu host/port', () => {
  const pool = [{ host: '', port: '1000' }, { host: '1.1.1.1', port: '' }, { host: '1.1.1.1', port: '1000' }];
  assert.deepEqual(buildProxyAttempts('', pool), [undefined, '1.1.1.1:1000']);
});

test('bỏ qua proxy trong pool trùng với proxy chính đang dùng', () => {
  const pool = [{ host: '1.1.1.1', port: '1000' }, { host: '2.2.2.2', port: '2000' }];
  assert.deepEqual(buildProxyAttempts('1.1.1.1:1000', pool), ['1.1.1.1:1000', '2.2.2.2:2000']);
});

const { ABORTED_NAV_ERROR } = require('./src/playwright/get-deal');

test('ABORTED_NAV_ERROR nhận diện lỗi điều hướng bị huỷ ngang (bot-management cắt kết nối) để coi như 1 lần bị chặn, không phải lỗi khác', () => {
  for (const message of [
    'page.goto: NS_BINDING_ABORTED',
    'net::ERR_ABORTED at https://www.macys.com/shop/product/x',
    'net::ERR_CONNECTION_RESET',
    'net::ERR_CONNECTION_CLOSED',
    'net::ERR_EMPTY_RESPONSE',
  ]) assert.equal(ABORTED_NAV_ERROR.test(message), true, message);
  for (const message of [
    'page.goto: Timeout 45000ms exceeded.',
    'net::ERR_NAME_NOT_RESOLVED',
    'Protocol error (Page.navigate): Cannot navigate to invalid URL',
  ]) assert.equal(ABORTED_NAV_ERROR.test(message), false, message);
});
