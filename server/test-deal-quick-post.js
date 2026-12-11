const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');
const path = require('node:path');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));
async function fixture(options = {}) {
  const dom = new JSDOM(read('index.html'), { url: 'https://example.com/', runScripts: 'outside-only' });
  const w = dom.window;
  w.AbortSignal = AbortSignal;
  const calls = [];
  const images = Array.from({ length: options.count || 3 }, (_, i) => (options.cors ? 'https://slimages.macysassets.com/is/image/MCY/products/' : 'https://cdn.example/') + i + '.jpg');
  const reply = data => ({ ok: true, json: async () => data });
  w.fetch = async (url, opts = {}) => {
    calls.push({ url, body: opts.body });
    if (url.endsWith('/api/accounts')) return reply({ facebook: [{ key: 'chosen', name: 'Chosen' }] });
    if (url.endsWith('/api/channels')) return reply({ profileChannels: { chosen: { fbGroups: ['g'], fbPages: ['p'], zaloGroups: ['z'], zaloAccount: 'Zalo A', instagram: [] } }, fbGroups: [{ key: 'g', id: '123', name: 'Group', category: 'Deals' }], fbPages: [{ key: 'p', id: '456', name: 'Page' }], zaloGroups: [{ key: 'z', name: 'Zalo group' }] });
    if (url.includes('/api/deal-history')) return reply([]);
    if (url.endsWith('/api/quick-post-log')) return reply({ ok: true });
    if (url.endsWith('/api/get-category')) {
      if (options.categoryError) throw new TypeError('Failed to fetch');
      return reply({ jobId: 'category' });
    }
    if (url.endsWith('/api/deal-job/category')) return reply({ status: 'done', ok: true, result: { products: options.category ? images.map((thumbnail, i) => ({ id: String(i), url: 'https://www.macys.com/shop/product/bag?id=' + i, thumbnail, price: '$20', title: 'Bag' })) : [] } });
    if (url.endsWith('/api/get-deal')) return reply({ jobId: 'extract' });
    if (url.includes('/api/deal-job/')) return reply({ status: 'done', ok: true, result: { images, debug: { pageTitle: 'Product' } } });
    if (url.startsWith('https://slimages.macysassets.com/')) throw new TypeError('Failed to fetch');
    if (url.includes('/api/product-image?')) {
      if (options.fallbackHttpError) return { ok: false, status: 400, json: async () => ({ error: 'CDN từ chối tải ảnh' }) };
      if (options.fallbackError) throw new TypeError('Failed to fetch');
      return { ok: true, blob: async () => new w.Blob(['image'], { type: 'image/jpeg' }) };
    }
    if (url.endsWith('/api/ai/suggest') && options.aiNetworkError) throw new TypeError('Failed to fetch');
    if (url.startsWith('https://cdn.example/') && options.directNetworkError) throw new TypeError('Failed to fetch');
    if (url.startsWith('https://cdn.example/')) return { ok: !options.badImage, status: 403, blob: async () => new w.Blob(['image'], { type: 'image/jpeg' }) };
    if (url.endsWith('/api/ai/suggest')) return reply({ suggestions: options.emptyAi ? [] : ['Caption sản phẩm'] });
    if (url.endsWith('/api/post') || url.endsWith('/api/zalo/post')) {
      if (options.networkError) throw new Error('Network lost');
      return reply({ jobId: 'post-job' });
    }
    throw new Error('Unexpected ' + url);
  };
  w.eval(read('product-deal.js'));
  w.eval(read('category-deal.js'));
  await tick();
  const get = id => w.document.querySelector('[data-deal-id="' + id + '"]');
  get('url').value = options.category ? 'https://www.macys.com/shop/sale/by-category/womens/handbags-wallets?id=28273' : 'https://shop.example/product';
  get('post-profile').value = 'chosen';
  get('post-profile').dispatchEvent(new w.Event('change'));
  const boxes = get('post-target-list').querySelectorAll('input');
  for (const box of options.allTargets ? boxes : [boxes[0]]) box.click();
  return { dom, w, calls, get };
}
for (const [name, options] of [['success', { allTargets: true }], ['missing image', { badImage: true }], ['empty AI', { emptyAi: true }], ['too many images', { count: 31 }], ['uncertain delivery', { networkError: true, allTargets: true }]]) {
  test('quick post: ' + name, async () => {
    const { dom, calls, get } = await fixture(options);
    const icon = get('quick-post').querySelector('svg');
    assert.ok(icon);
    get('quick-post').click();
    get('quick-post').click();
    await tick(); await tick();
    assert.equal(get('quick-post').querySelector('svg'), icon);
    const posts = calls.filter(c => c.url.endsWith('/api/post') || c.url.endsWith('/api/zalo/post'));
    assert.equal(calls.filter(c => c.url.endsWith('/api/get-deal')).length, 1);
    if (options.badImage || options.emptyAi || options.count) {
      assert.equal(posts.length, 0);
      assert.equal(get('quick-post').disabled, false);
      assert.ok(get('error').textContent);
    } else {
      assert.equal(posts.length, options.networkError ? 1 : 4);
      assert.equal(posts[0].body.get('profile'), 'chosen');
      assert.equal(posts[0].body.get('message'), 'Caption sản phẩm');
      assert.equal(posts[0].body.getAll('images').length, 3);
      assert.equal(get('quick-post').disabled, true);
      if (options.networkError) assert.match(get('status').textContent, /chưa xác nhận/);
      else {
        assert.equal(posts[1].body.get('groupId'), '123');
        assert.equal(posts[2].body.get('groupId'), '456');
        assert.equal(posts[3].body.get('zaloAccountName'), 'Zalo A');
        assert.match(get('status').textContent, /đang xử lý/);
        assert.equal(new Set(posts.map(p => p.body.get('batchId'))).size, 1);
      }
    }
    dom.window.close();
  });
}
test('quick post logs the outcome with stage, for both success and a pre-image failure', async () => {
  const ok = await fixture({ allTargets: true });
  ok.get('quick-post').click();
  await tick(); await tick();
  const okLog = JSON.parse(ok.calls.find(c => c.url.endsWith('/api/quick-post-log')).body);
  assert.equal(okLog.status, 'success');
  assert.equal(okLog.title, 'Product');
  assert.equal(okLog.website, 'shop.example');
  ok.dom.window.close();

  const failed = await fixture({ count: 31 });
  failed.get('quick-post').click();
  await tick(); await tick();
  const failedLog = JSON.parse(failed.calls.find(c => c.url.endsWith('/api/quick-post-log')).body);
  assert.equal(failedLog.status, 'error');
  assert.equal(failedLog.stage, 'nhận diện danh mục');
  assert.match(failedLog.error, /Tìm thấy 31 ảnh/);
  failed.dom.window.close();
});

test('quick post requires an explicit destination before extraction', async () => {
  const { dom, calls, get } = await fixture();
  get('post-profile').value = '';
  get('quick-post').click(); await tick();
  assert.equal(calls.filter(c => c.url.endsWith('/api/get-deal')).length, 0);
  assert.match(get('error').textContent, /chọn profile/);
  dom.window.close();
});

test('quick post keeps its icon when the URL is entered or cleared', async () => {
  const { dom, w, get } = await fixture();
  const button = get('quick-post');
  const icon = button.querySelector('svg');
  assert.ok(icon);
  for (const url of ['https://shop.example/new', '']) {
    get('url').value = url;
    get('url').dispatchEvent(new w.Event('input'));
    assert.equal(button.querySelector('svg'), icon);
    assert.equal(button.textContent.trim(), 'Lấy và đăng bài');
  }
  dom.window.close();
});

for (const options of [{ cors: true }, { cors: true, fallbackError: true }, { aiNetworkError: true }]) {
  test('quick post network handling: ' + JSON.stringify(options), async () => {
    const { dom, calls, get } = await fixture(options);
    get('quick-post').click();
    await tick(); await tick();
    const posts = calls.filter(c => c.url.endsWith('/api/post'));
    if (options.fallbackError || options.aiNetworkError) {
      assert.equal(posts.length, 0);
      assert.match(get('error').textContent, options.fallbackError ? /tải ảnh 1\/3/ : /tạo caption bằng AI/);
      assert.match(get('status').textContent, /Chưa gửi bài/);
      assert.equal(get('quick-post').disabled, false);
    } else {
      assert.equal(posts.length, 1);
      assert.equal(calls.filter(c => c.url.includes('/api/product-image?')).length, 3);
      assert.equal(posts[0].body.getAll('images').length, 3);
    }
    dom.window.close();
  });
}

for (const [options, message] of [
  [{ cors: true, fallbackError: true }, /API tải ảnh của Xeko/],
  [{ cors: true, fallbackHttpError: true }, /HTTP 400.*CDN từ chối tải ảnh/],
  [{ directNetworkError: true }, /cdn\.example.*chưa có đường tải dự phòng/],
]) {
  test('image download diagnosis: ' + JSON.stringify(options), async () => {
    const { dom, calls, get } = await fixture(options);
    get('quick-post').click();
    await tick(); await tick();
    assert.match(get('error').textContent, message);
    assert.equal(calls.filter(c => c.url.endsWith('/api/post') || c.url.endsWith('/api/ai/suggest')).length, 0);
    assert.equal(get('quick-post').disabled, false);
    assert.equal(get('quick-post').closest('[data-deal-app]').inert, false);
    if (options.cors) assert.equal(calls.filter(c => c.url.startsWith('https://slimages.macysassets.com/')).length, 0);
    dom.window.close();
  });
}

for (const options of [{ category: true, cors: true }, { category: true, cors: true, count: 1 }, { category: true, count: 31 }, { category: true, categoryError: true }, { category: true, badImage: true }]) {
  test('category quick post: ' + JSON.stringify(options), async () => {
    const { dom, calls, get } = await fixture(options);
    get('all-colors').checked = true;
    get('quick-post').click();
    await tick(); await tick(); await tick();
    assert.equal(calls.filter(c => c.url.endsWith('/api/get-deal')).length, 0);
    const scan = calls.find(c => c.url.endsWith('/api/get-category'));
    assert.equal(JSON.parse(scan.body).allColors, undefined);
    const posts = calls.filter(c => c.url.endsWith('/api/post'));
    if (options.categoryError || options.badImage) {
      assert.equal(posts.length, 0);
      assert.ok(get('error').textContent);
      assert.equal(get('quick-post').disabled, false);
    } else {
      const expectedImages = Math.min(options.count || 3, 30);
      const ai = calls.find(c => c.url.endsWith('/api/ai/suggest'));
      assert.equal(ai.body.get('contentType'), 'category');
      assert.equal(ai.body.get('categoryName'), 'Womens Handbags Wallets');
      assert.equal(ai.body.get('website'), 'Macys');
      assert.equal(posts.length, 1);
      assert.equal(posts[0].body.get('profile'), 'chosen');
      assert.equal(posts[0].body.getAll('images').length, expectedImages);
      assert.equal(calls.filter(c => c.url.includes('/api/product-image?')).length, options.cors ? expectedImages : 0);
    }
    dom.window.close();
  });
}

test('explicit Macy’s product skips category recommendations and retains color choice', async () => {
  const { dom, calls, get } = await fixture();
  get('url').value = 'https://www.macys.com/shop/product/bag?id=123';
  get('all-colors').checked = true;
  get('quick-post').click();
  await tick(); await tick();
  assert.equal(calls.filter(c => c.url.endsWith('/api/get-category')).length, 0);
  assert.equal(JSON.parse(calls.find(c => c.url.endsWith('/api/get-deal')).body).allColors, true);
  assert.equal(calls.find(c => c.url.endsWith('/api/ai/suggest')).body.get('contentType'), null);
  assert.equal(calls.filter(c => c.url.endsWith('/api/post')).length, 1);
  dom.window.close();
});
