const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Database = require('better-sqlite3');
const { JSDOM } = require('jsdom');
const read = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
function fixture() {
  const db = new Database(':memory:');
  const modules = {};
  for (const name of ['deal-history-store', 'quick-post-job-store', 'deal-activity-store']) {
    const module = { exports: {} };
    vm.runInNewContext(read('server/src/database/' + name + '.js'), {
      module, require: key => key === './db' ? db : modules[key.slice(2)],
    });
    modules[name] = module.exports;
  }
  return { db, history: modules['deal-history-store'], jobs: modules['quick-post-job-store'], activity: modules['deal-activity-store'] };
}
test('activity merges by job ID, preserves repeated URLs and legacy history, filters and pages all records', () => {
  const { db, history, jobs, activity } = fixture();
  try {
    jobs.create({ id: 'a', url: 'https://shop.test/category', targets: { profileName: 'Shop' } });
    history.create({ url: 'https://shop.test/category', log: { quickPostJobId: 'a', action: 'category', products: [{ title: 'Shirt', price: '$20' }] } });
    history.create({ url: 'https://shop.test/category', log: { action: 'category' } });
    history.create({ log: { status: 'error', error: 'Timeout' } });
    for (let i = 0; i < 45; i++) history.create({ title: 'Old ' + i });
    let page = activity.page();
    assert.equal(page.total, 48);
    assert.equal(page.rows[0].activityId, 'job-a');
    assert.equal(page.rows[0].kind, 'category');
    assert.equal(page.rows[0].targets.profileName, 'Shop');
    assert.equal(page.rows[0].log.products[0].price, '$20');
    const ids = [1, 2, 3].flatMap(n => activity.page({ page: n }).rows.map(r => r.activityId));
    assert.equal(new Set(ids).size, 48);
    assert.equal(activity.page({ filter: 'processing' }).total, 1);
    assert.equal(activity.page({ filter: 'error' }).rows[0].error, 'Timeout');
    assert.equal(activity.page({ filter: 'done' }).total, 46);
    jobs.update('a', { status: 'posted' });
    page = activity.page({ filter: 'done' });
    assert.equal(page.total, 47);
    assert.equal(activity.page({ filter: 'processing' }).total, 0);
    assert.equal(activity.page({ page: 999 }).page, 3);
    assert.equal(activity.page().total, 48);
  } finally { db.close(); }
});
test('activity filters reset pagination and render safe, readable category details', async () => {
  const dom = new JSDOM(read('index.html'), { url: 'https://example.com/', runScripts: 'outside-only' });
  try {
    const w = dom.window, calls = [];
    w.fetch = async url => {
      calls.push(url);
      return { ok: true, json: async () => url.includes('deal-history') ? { page: 1, pages: 1, total: 1, counts: { all: 1, processing: 0, done: 1, error: 0 }, rows: [{
        activityId: 'history-1', kind: 'category', status: 'scanned', title: '<script>bad</script>',
        log: { products: [{ title: 'Shirt', price: '$20', thumbnail: 'javascript:alert(1)', url: 'javascript:alert(1)' }] },
      }] } : [] };
    };
    w.eval(read('product-deal.js'));
    await new Promise(r => setImmediate(r));
    assert.equal(w.document.querySelector('[data-deal-tab="running"]'), null);
    const filter = w.document.querySelector('[data-activity-filter="done"]');
    filter.click();
    await new Promise(r => setImmediate(r));
    assert.equal(filter.getAttribute('aria-pressed'), 'true');
    assert.ok(calls.some(url => url.includes('page=1&activity=1&filter=done')));
    const body = w.document.querySelector('[data-deal-id="history-body"]');
    assert.match(body.textContent, /Lấy deal xong/);
    assert.match(body.textContent, /Shirt/);
    assert.match(body.textContent, /\$20/);
    assert.equal(body.querySelector('script, img, a[href^="javascript:"]'), null);
  } finally { dom.window.close(); }
});

test('bảng lịch sử có đủ cột giá: lưu tỷ giá cho lượt lấy deal, đọc giá của lượt Đăng nhanh, dữ liệu cũ để trống', async () => {
  const { db, history, jobs, activity } = fixture();
  const old = history.create({ title: 'Cũ', price: 'Sale $39.75 Orig. $79.50 50% off', log: { status: 'success' } });
  const deal = history.create({ title: 'Mới', price: '$10', log: { status: 'success', engine: 'chrome' } });
  assert.equal(history.setPricing(deal.id, { rate: 0, amount: 1 }), null);
  assert.equal(history.setPricing(999, { rate: 1, amount: 1 }), null);
  history.setPricing(deal.id, { rate: 27000, amount: 270000, group: 'ctv', brand: 'shipus', brandName: 'ShipUS' });
  history.setPricing(deal.id, { rate: 29000, amount: 290000, group: 'retail', brand: 'checkout', brandName: '<b>Checkout</b>' });
  assert.equal(history.getById(deal.id).log.engine, 'chrome', 'giữ nguyên log cũ');
  jobs.create({ id: 'q', url: 'https://shop.test/p' });
  jobs.update('q', { status: 'posted', results: { title: 'Nhanh', images: [], price: '$20', pricing: { rate: 28300, amount: 566000, group: 'ctv', brand: 'shipus' } } });
  const rows = JSON.parse(JSON.stringify(activity.page().rows));
  db.close();
  const dom = new JSDOM(read('index.html'), { url: 'https://example.com/', runScripts: 'outside-only' });
  const w = dom.window;
  w.fetch = async url => ({ ok: true, json: async () => url.includes('deal-history') ? { page: 1, pages: 1, total: 3, rows } : url.includes('rate-brands') ? { brands: [{ brand: 'shipus', name: 'ShipUS' }] } : [] });
  w.eval(read('product-deal.js'));
  await new Promise(r => setTimeout(r, 20));
  w.document.querySelector('[data-activity-filter="all"]').click();
  await new Promise(r => setTimeout(r, 20));
  const table = w.document.querySelector('[data-deal-id="history-body"]');
  const heads = [...table.closest('table').querySelectorAll('th')].map(th => th.textContent);
  const cells = id => [...table.querySelector('[data-activity-id="' + id + '"]').cells].slice(4, 11).map(td => td.textContent);
  assert.equal(heads.length, table.rows[0].cells.length);
  assert.deepEqual(heads.slice(4, 11), ['Giá sale', '% Sale off', 'Giá gốc', 'Brand', 'Loại khách', 'Tỷ giá', 'Giá VNĐ']);
  assert.deepEqual(cells('history-' + old.id), ['$39.75', '50%', '$79.50', '—', '—', '—', '—']);
  assert.deepEqual(cells('history-' + deal.id), ['$10', '—', '—', '<b>Checkout</b>', 'Khách lẻ', '29.000đ', '290.000đ']);
  assert.deepEqual(cells('job-q'), ['$20', '—', '—', 'ShipUS', 'Khách CTV', '28.300đ', '566.000đ']);
  dom.window.close();
});

test('lấy deal xong thì ghi tỷ giá + giá VNĐ đang hiện, đổi loại khách thì ghi lại', async () => {
  const dom = new JSDOM(read('index.html'), { url: 'https://example.com/', runScripts: 'outside-only' });
  const w = dom.window, saved = [];
  const get = id => w.document.querySelector('[data-deal-app] [data-deal-id="' + id + '"]');
  w.fetch = async (url, opts) => {
    if (url.endsWith('/pricing')) saved.push([url, JSON.parse(opts.body)]);
    return { ok: true, json: async () => url.includes('rate-brands') ? { brands: [{ brand: 'shipus', name: 'ShipUS' }] }
      : url.includes('exchange-rate') ? { rate: url.includes('group=retail') ? 29000 : 28300 }
      : url.includes('/api/deal-job/') ? { status: 'done', ok: true, result: { historyId: 5, price: '$10', images: [], debug: {} } }
      : url.endsWith('/api/get-deal') ? { jobId: 'j' } : [] };
  };
  w.eval(read('product-deal.js'));
  await new Promise(r => setTimeout(r, 20));
  get('url').value = 'https://a.com/p';
  get('go').click();
  await new Promise(r => setTimeout(r, 1000));
  get('customer-group').value = 'retail';
  get('customer-group').dispatchEvent(new w.Event('change'));
  await new Promise(r => setTimeout(r, 1000));
  assert.deepEqual(saved, [
    ['/api/deal-history/5/pricing', { rate: 28300, amount: 283000, group: 'ctv', brand: 'shipus', brandName: 'ShipUS' }],
    ['/api/deal-history/5/pricing', { rate: 29000, amount: 290000, group: 'retail', brand: 'shipus', brandName: 'ShipUS' }],
  ].map(([u, b]) => [saved[0][0].replace(/\/api.*/, '') + u, b]));
  dom.window.close();
});

test('đang lấy deal: hiện dòng vòng tròn dưới ô link kèm tên sản phẩm, xong thì ẩn', async () => {
  const dom = new JSDOM(read('index.html'), { url: 'https://example.com/', runScripts: 'outside-only' });
  const w = dom.window;
  const get = id => w.document.querySelector('[data-deal-app] [data-deal-id="' + id + '"]');
  let finish;
  const pending = new Promise(resolve => { finish = resolve; });
  w.fetch = async url => {
    if (url.includes('/api/deal-job/')) await pending;
    return { ok: true, json: async () => url.includes('/api/deal-job/') ? { status: 'done', ok: true, result: { price: '$10', images: [], debug: {} } }
      : url.endsWith('/api/get-deal') ? { jobId: 'j' } : [] };
  };
  w.eval(read('product-deal.js'));
  await new Promise(r => setTimeout(r, 20));
  const row = w.document.querySelector('.deal-under [data-auto-checking]');
  assert.equal(row.hidden, true);
  get('url').value = 'https://www.macys.com/shop/product/versace-3-piece-set?ID=1';
  get('go').click();
  await new Promise(r => setTimeout(r, 20));
  assert.equal(row.hidden, false);
  assert.match(row.textContent, /Đang lấy deal.*versace 3 piece set/);
  finish();
  await new Promise(r => setTimeout(r, 50));
  assert.equal(row.hidden, true);
  dom.window.close();
});
