const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createQuickPostScanRunner, describeCategoryUrl, validProduct } = require('./src/quick-post-scan-job');

// suggestContent is always mocked in these tests (no real Gemini call), so a
// dummy key is enough to get past the orchestrator's own GEMINI_API_KEY check.
process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || 'test-key';

function makeStore() {
  const jobs = new Map();
  jobs.set('job-1', { id: 'job-1', status: 'running', stage: '' });
  return {
    jobs,
    update(id, fields) {
      const current = jobs.get(id) || {};
      jobs.set(id, { ...current, ...fields });
      return jobs.get(id);
    },
  };
}

function tempImageDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xeko-quick-post-test-'));
  return dir;
}

function baseDeps(overrides = {}) {
  const store = overrides.store || makeStore();
  const tempDir = overrides.tempDir || tempImageDir();
  const calls = [];
  const localJobs = overrides.localJobs || {};
  const fetchImpl = overrides.fetchImpl || (async (url, opts = {}) => {
    calls.push({ url, opts });
    if (url.endsWith('/api/get-category')) return { ok: true, json: async () => ({ jobId: 'cat-job' }) };
    if (url.endsWith('/api/get-deal')) return { ok: true, json: async () => ({ jobId: 'deal-job' }) };
    if (url.includes('/api/deal-job/')) {
      const id = url.split('/api/deal-job/')[1];
      const job = localJobs[id];
      if (!job) throw new Error('unexpected job poll ' + id);
      return { ok: true, json: async () => job };
    }
    if (url.startsWith('https://img.test/')) {
      return { ok: true, headers: { get: () => 'image/jpeg' }, arrayBuffer: async () => new TextEncoder().encode('fake-image-bytes').buffer };
    }
    throw new Error('Unexpected fetch ' + url);
  });
  const deps = {
    store,
    getFetch: async () => fetchImpl,
    getLocalUrl: () => 'https://local.test',
    localApiKey: 'key',
    tempDir,
    fs,
    path,
    settingsStore: overrides.settingsStore || { get: (key, def) => def },
    suggestContent: overrides.suggestContent || (async () => ['Caption tự động']),
    localUrlToPath: overrides.localUrlToPath || (() => null),
    getExchangeRate: overrides.getExchangeRate || (async () => ({ rate: 26000 })),
    persistImages: overrides.persistImages || (async paths => paths.map((p, i) => '/api/image/test/' + i + '.jpg')),
  };
  return { deps, store, calls, tempDir };
}

test('describeCategoryUrl builds a readable label from the URL path, skipping noise segments', () => {
  const info = describeCategoryUrl('https://www.macys.com/shop/sale/by-category/womens/handbags-wallets?id=28273');
  assert.equal(info.website, 'Macys');
  assert.equal(info.category, 'Womens Handbags Wallets');
  assert.equal(info.label, 'Womens Handbags Wallets trên Macys');
});

test('validProduct requires an id, https product+image URLs and a non-empty price', () => {
  assert.equal(validProduct({ id: '1', url: 'https://x/p', thumbnail: 'https://x/i.jpg', price: '$20' }), true);
  assert.equal(validProduct({ id: '1', url: 'https://x/p', thumbnail: 'https://x/i.jpg', price: '' }), false);
  assert.equal(validProduct({ id: '', url: 'https://x/p', thumbnail: 'https://x/i.jpg', price: '$20' }), false);
  assert.equal(validProduct({ id: '1', url: 'not a url', thumbnail: 'https://x/i.jpg', price: '$20' }), false);
});

test('runs a product scan end to end: detects product, downloads images, writes a successful job result', async () => {
  const product = id => ({ id, url: 'https://www.macys.com/shop/product/dress?ID=' + id, thumbnail: 'https://img.test/' + id + '.jpg', title: 'Dress', price: '$20' });
  const localJobs = {
    'cat-job': { status: 'done', ok: true, result: { products: [] } },
    'deal-job': { status: 'done', ok: true, result: { images: ['https://img.test/1.jpg', 'https://img.test/2.jpg'], debug: { pageTitle: 'Nice Dress' } } },
  };
  const { deps, store, calls, tempDir } = baseDeps({ localJobs });
  const run = createQuickPostScanRunner(deps);
  await run('job-1', { url: 'https://shop.example/product', engine: 'firefox', allColors: false, style: 'short' });
  const job = store.jobs.get('job-1');
  assert.equal(job.status, 'success');
  assert.equal(job.stage, 'hoàn tất — sẵn sàng đăng');
  assert.equal(job.results.title, 'Nice Dress');
  assert.equal(job.results.message, 'Caption tự động');
  assert.deepEqual(job.results.images, [
    { url: '/api/image/test/0.jpg', source: 'https://img.test/1.jpg' },
    { url: '/api/image/test/1.jpg', source: 'https://img.test/2.jpg' },
  ]);
  assert.equal(job.results.category, null);
  // Temp image files got cleaned up after the job finished.
  assert.equal(fs.readdirSync(tempDir).length, 0);
  assert.ok(calls.some(c => c.url.endsWith('/api/get-category')));
  assert.ok(calls.some(c => c.url.endsWith('/api/get-deal')));
  void product;
});

test('excludes images AI flagged as irrelevant (e.g. "related products" widget) — Đăng nhanh has no review screen to catch them', async () => {
  const localJobs = {
    'cat-job': { status: 'done', ok: true, result: { products: [] } },
    'deal-job': { status: 'done', ok: true, result: {
      images: ['https://img.test/1.jpg', 'https://img.test/2.jpg', 'https://img.test/3.jpg'],
      debug: { pageTitle: 'Nice Dress', irrelevantImages: [1] },
    } },
  };
  const { deps, store } = baseDeps({ localJobs });
  const run = createQuickPostScanRunner(deps);
  await run('job-1', { url: 'https://shop.example/product', engine: 'firefox', allColors: false, style: 'short' });
  const job = store.jobs.get('job-1');
  assert.equal(job.status, 'success');
  assert.deepEqual(job.results.images, [
    { url: '/api/image/test/0.jpg', source: 'https://img.test/1.jpg' },
    { url: '/api/image/test/1.jpg', source: 'https://img.test/3.jpg' },
  ]);
});

test('Tommy product URL (/<slug>/<SKU>.html) skips category detection even if its "Complete the Look" widget looks like 2+ priced products', async () => {
  const localJobs = {
    // If the Tommy-URL guard were missing, this category scan (2 priced
    // "products" from the PDP's recommendation widget) would be accepted as
    // a real category and the job would post a grid of unrelated items
    // instead of the one sweater the user actually linked.
    'cat-job': { status: 'done', ok: true, result: { products: [
      { id: 'a', url: 'https://usa.tommy.com/en/women/clothing/tops/other-sweater/XW99999-AA1.html', thumbnail: 'https://img.test/a.jpg', price: '$50' },
      { id: 'b', url: 'https://usa.tommy.com/en/women/clothing/bottoms/plaid-pants/XW88888-BB2.html', thumbnail: 'https://img.test/b.jpg', price: '$70' },
    ] } },
    'deal-job': { status: 'done', ok: true, result: {
      images: ['https://img.test/1.jpg'],
      debug: { pageTitle: 'Fair Isle Mockneck Sweater' },
    } },
  };
  const { deps, store, calls } = baseDeps({ localJobs });
  const run = createQuickPostScanRunner(deps);
  await run('job-1', {
    url: 'https://usa.tommy.com/en/women/clothing/tops/fair-isle-mockneck-sweater/XW10403-YA6.html?journey=women-clothing-tops-sweaters',
    engine: 'firefox', allColors: false, style: 'short',
  });
  const job = store.jobs.get('job-1');
  assert.equal(job.status, 'success');
  assert.equal(job.results.title, 'Fair Isle Mockneck Sweater');
  assert.deepEqual(job.results.images, [{ url: '/api/image/test/0.jpg', source: 'https://img.test/1.jpg' }]);
  // Never even asked the local server to scan this as a category.
  assert.ok(!calls.some(c => c.url.endsWith('/api/get-category')));
  assert.ok(calls.some(c => c.url.endsWith('/api/get-deal')));
});

test('runs a category scan: skips product detection, caps at 30 images, tags captionContext', async () => {
  const products = Array.from({ length: 35 }, (_, i) => ({
    id: String(i), url: 'https://www.macys.com/shop/product/bag?ID=' + i,
    thumbnail: 'https://img.test/bag' + i + '.jpg', price: '$' + (20 + i),
  }));
  const localJobs = { 'cat-job': { status: 'done', ok: true, result: { products } } };
  let capturedCaptionArgs = null;
  const suggestContent = async (...args) => { capturedCaptionArgs = args; return ['Mua ngay danh mục này']; };
  const { deps, store } = baseDeps({ localJobs, suggestContent });
  const run = createQuickPostScanRunner(deps);
  await run('job-1', { url: 'https://www.macys.com/shop/sale/by-category/womens/handbags-wallets?id=28273', engine: 'firefox', style: 'short' });
  const job = store.jobs.get('job-1');
  assert.equal(job.status, 'success');
  assert.equal(job.results.images.length, 30, 'category caps at 30 images instead of failing');
  assert.equal(job.results.category.categoryName, 'Womens Handbags Wallets');
  assert.equal(job.results.category.website, 'Macys');
  const captionContext = capturedCaptionArgs[6];
  assert.equal(captionContext.type, 'category');
  assert.equal(captionContext.categoryName, 'Womens Handbags Wallets');
});

test('product scan with more than 30 images fails with a clear error and no stray temp files', async () => {
  const images = Array.from({ length: 31 }, (_, i) => 'https://img.test/' + i + '.jpg');
  const localJobs = {
    'cat-job': { status: 'done', ok: true, result: { products: [] } },
    'deal-job': { status: 'done', ok: true, result: { images, debug: { pageTitle: 'Too Many' } } },
  };
  const { deps, store, tempDir } = baseDeps({ localJobs });
  const run = createQuickPostScanRunner(deps);
  await run('job-1', { url: 'https://shop.example/product' });
  const job = store.jobs.get('job-1');
  assert.equal(job.status, 'error');
  assert.match(job.error, /Tìm thấy 31 ảnh/);
  assert.equal(fs.readdirSync(tempDir).length, 0);
});

test('a failing image download marks the job as error at the right stage and cleans up partial downloads', async () => {
  const localJobs = {
    'cat-job': { status: 'done', ok: true, result: { products: [] } },
    'deal-job': { status: 'done', ok: true, result: { images: ['https://img.test/1.jpg', 'https://broken.test/2.jpg'], debug: { pageTitle: 'Dress' } } },
  };
  const fetchImpl = async (url, opts = {}) => {
    if (url.endsWith('/api/get-deal')) return { ok: true, json: async () => ({ jobId: 'deal-job' }) };
    if (url.endsWith('/api/get-category')) return { ok: true, json: async () => ({ jobId: 'cat-job' }) };
    if (url.includes('/api/deal-job/')) {
      const id = url.split('/api/deal-job/')[1];
      return { ok: true, json: async () => localJobs[id] };
    }
    if (url.startsWith('https://img.test/')) return { ok: true, headers: { get: () => 'image/jpeg' }, arrayBuffer: async () => new TextEncoder().encode('x').buffer };
    if (url.startsWith('https://broken.test/')) return { ok: false, status: 403, headers: { get: () => '' } };
    throw new Error('unexpected ' + url);
  };
  const { deps, store, tempDir } = baseDeps({ localJobs, fetchImpl });
  const run = createQuickPostScanRunner(deps);
  await run('job-1', { url: 'https://shop.example/product' });
  const job = store.jobs.get('job-1');
  assert.equal(job.status, 'error');
  assert.match(job.stage, /tải ảnh 2\/2/);
  assert.match(job.error, /HTTP 403/);
  assert.equal(fs.readdirSync(tempDir).length, 0, 'the first successfully-downloaded image is cleaned up too');
});

test('missing GEMINI_API_KEY fails the job at the AI stage with a clear message', async () => {
  const localJobs = {
    'cat-job': { status: 'done', ok: true, result: { products: [] } },
    'deal-job': { status: 'done', ok: true, result: { images: ['https://img.test/1.jpg'], debug: { pageTitle: 'Dress' } } },
  };
  const { deps, store } = baseDeps({ localJobs });
  const originalKey = process.env.GEMINI_API_KEY;
  delete process.env.GEMINI_API_KEY;
  try {
    const run = createQuickPostScanRunner(deps);
    await run('job-1', { url: 'https://shop.example/product' });
  } finally {
    if (originalKey !== undefined) process.env.GEMINI_API_KEY = originalKey;
  }
  const job = store.jobs.get('job-1');
  assert.equal(job.status, 'error');
  assert.equal(job.stage, 'tạo caption bằng AI');
  assert.match(job.error, /GEMINI_API_KEY/);
});

test('AI returning an empty caption fails the job at the AI stage', async () => {
  const localJobs = {
    'cat-job': { status: 'done', ok: true, result: { products: [] } },
    'deal-job': { status: 'done', ok: true, result: { images: ['https://img.test/1.jpg'], debug: { pageTitle: 'Dress' } } },
  };
  const { deps, store } = baseDeps({ localJobs, suggestContent: async () => [] });
  const run = createQuickPostScanRunner(deps);
  await run('job-1', { url: 'https://shop.example/product' });
  const job = store.jobs.get('job-1');
  assert.equal(job.status, 'error');
  assert.equal(job.stage, 'tạo caption bằng AI');
  assert.match(job.error, /caption trống/);
});

for (const failedScan of [false, true]) {
  test(`background category scan records history before AI, scan failure=${failedScan}`, async () => {
    const products = [{ id: '1', title: 'Bag', price: '$20', url: 'https://www.macys.com/shop/product/bag?ID=1', thumbnail: 'https://img.test/1.jpg' }];
    const records = [];
    const url = 'https://www.macys.com/shop/womens/bags';
    const { deps, store, tempDir } = baseDeps({
      localJobs: { 'cat-job': failedScan
        ? { status: 'done', ok: false, error: 'Scan failed', diag: { count: 0 } }
        : { status: 'done', ok: true, result: { products, nextUrl: url + '?page=2' } } },
      suggestContent: async () => { assert.equal(records.length, 1); throw new Error('AI failed'); },
    });
    deps.dealHistoryStore = { create: row => records.push(row) };
    try {
      await createQuickPostScanRunner(deps)('job-1', { url, engine: 'firefox' });
      assert.equal(records.length, 1);
      assert.equal(records[0].url, url);
      assert.equal(records[0].website, 'www.macys.com');
      assert.equal(records[0].log.action, 'category');
      assert.equal(records[0].log.quickPostJobId, 'job-1');
      assert.equal(records[0].log.engine, 'firefox');
      assert.equal(records[0].log.status, failedScan ? 'error' : 'success');
      if (failedScan) {
        assert.equal(records[0].log.error, 'Scan failed');
        assert.deepEqual(records[0].log.diag, { count: 0 });
      } else {
        assert.deepEqual(records[0].log.products, products);
        assert.equal(records[0].log.productCount, 1);
        assert.equal(records[0].log.nextUrl, url + '?page=2');
      }
      assert.equal(store.jobs.get('job-1').status, 'error');
    } finally { fs.rmSync(tempDir, { recursive: true, force: true }); }
  });
}

test('đăng kèm giá: tính VNĐ, đưa cho AI, tự bổ sung khi AI bỏ sót, dừng khi thiếu giá/tỷ giá', async () => {
  const scan = async ({ price = 'Sale $165.50 Orig. $200.00', priceMode, caption, rate = 26000, products = [] }) => {
    const contexts = [], rateArgs = [];
    const { deps, store } = baseDeps({
      localJobs: {
        'cat-job': { status: 'done', ok: true, result: { products } },
        'deal-job': { status: 'done', ok: true, result: { price, images: ['https://img.test/1.jpg'], debug: { pageTitle: 'Dress' } } },
      },
      getExchangeRate: async (...args) => { rateArgs.push(args); return rate ? { rate } : null; },
      suggestContent: async (...args) => { contexts.push(args[6]); return [caption || 'Caption']; },
    });
    await createQuickPostScanRunner(deps)('job-1', { url: 'https://shop.example/product', engine: 'firefox', priceMode, rateGroup: 'retail', rateBrand: 'checkout' });
    return { job: store.jobs.get('job-1'), context: contexts[0], rateArgs };
  };
  let r = await scan({});
  assert.deepEqual(r.context, { type: 'product', noPrice: true });
  assert.equal(r.job.results.message, 'Caption');

  r = await scan({ priceMode: 'exact', caption: 'Chỉ 4.303.000đ thôi' });
  assert.deepEqual(r.context, { type: 'product', priceText: '4.303.000đ' });
  assert.deepEqual(r.rateArgs, [['shop.example', 'retail', 'checkout']]);
  assert.equal(r.job.results.message, 'Chỉ 4.303.000đ thôi');

  r = await scan({ priceMode: 'masked' });
  assert.equal(r.job.results.message, 'Caption\n\n💰 Giá: 4.xxx');

  r = await scan({ priceMode: 'exact', price: null });
  assert.equal(r.job.status, 'error');
  assert.match(r.job.error, /Không đọc được giá/);
  assert.equal(r.context, undefined, 'dừng trước khi gọi AI');

  r = await scan({ priceMode: 'exact', rate: null });
  assert.match(r.job.error, /Không tra được tỷ giá/);

  const item = id => ({ id, url: 'https://shop.example/' + id, thumbnail: 'https://img.test/' + id + '.jpg', price: '$20' });
  r = await scan({ priceMode: 'exact', price: null, products: [item('1'), item('2')] });
  assert.equal(r.job.status, 'success', 'link danh mục không áp dụng kiểu giá');
});

test('parseSaleUsd / formatVnd', () => {
  const { parseSaleUsd, formatVnd } = require('./src/quick-post-price');
  assert.deepEqual(['$1,299.00', 'Sale $39.75 Orig. $79.50 50% off', 'US $20', '50% off', '£20', null].map(parseSaleUsd), [1299, 39.75, 20, null, null, null]);
  // masked bỏ hẳn nhóm cuối, không ghi "đ"; dưới 1 triệu chỉ có 2 nhóm (không nhóm giữa) — che bớt số trong nhóm đầu thay, xem quick-post-price.js.
  assert.deepEqual([850000, 4150000, 12345678].map(n => [formatVnd(n), formatVnd(n, true)]), [['850.000đ', '8xx'], ['4.150.000đ', '4.xxx'], ['12.345.678đ', '12.xxx']]);
});

test('Đăng nhanh link danh mục dùng yêu cầu viết riêng; link sản phẩm vẫn dùng giọng văn chung', async () => {
  const item = id => ({ id, url: 'https://shop.example/p/' + id, thumbnail: 'https://img.test/' + id + '.jpg', title: 'Dress', price: '$20' });
  const guides = { '': 'Giọng chung', 'short|': 'Guide ngắn', 'type:category': 'Luôn kèm #HangMy' };
  for (const [products, guide, own] of [[[item('1'), item('2')], 'Luôn kèm #HangMy', true], [[], 'Guide ngắn', undefined]]) {
    let args;
    const { deps, store } = baseDeps({
      localJobs: {
        'cat-job': { status: 'done', ok: true, result: { products } },
        'deal-job': { status: 'done', ok: true, result: { images: ['https://img.test/1.jpg'], debug: { pageTitle: 'Dress' } } },
      },
      settingsStore: { get: (key, def) => (key === 'ai_content_guides' ? JSON.stringify(guides) : def) },
      suggestContent: async (...values) => { args = values; return ['Caption']; },
    });
    await createQuickPostScanRunner(deps)('job-1', { url: 'https://shop.example/womens/dresses', engine: 'firefox', style: 'short' });
    assert.equal(store.jobs.get('job-1').status, 'success');
    assert.equal(args[1], guide);
    assert.equal(args[6]?.ownGuide, own);
  }
});
