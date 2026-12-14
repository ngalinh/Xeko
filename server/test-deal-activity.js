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
