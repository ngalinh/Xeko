const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const read = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
for (const file of ['index.html', 'get-deal-test.html']) {
  test(file + ': extracts images, saves selected images and opens the draft', async () => {
    const dom = new JSDOM(read(file), { url: 'https://example.com/b/member/' + file, runScripts: 'outside-only' });
    const w = dom.window;
    const root = w.document.querySelector('[data-deal-app]');
    const get = id => root.querySelector('[data-deal-id="' + id + '"]');
    const calls = [];
    const historyCalls = [];
    const images = ['https://example.com/1.jpg', 'https://example.com/2.jpg'];
    w.fetch = async (url, opts) => {
      if (url.includes('/api/deal-history')) { historyCalls.push(url); return { ok: true, json: async () => [] }; }
      if (url.includes('/api/deal-job/')) {
        return { ok: true, json: async () => ({ status: 'done', ok: true, result: { price: '$99', images, debug: { pageTitle: 'Product' }, screenshotFile: 'shot.png' } }) };
      }
      calls.push({ url, body: JSON.parse(opts.body) });
      return { ok: true, json: async () => url.endsWith('/api/get-deal')
        ? { jobId: 'job1' }
        : { item: { id: 42, body: 'Nội dung nháp', images: [images[0]] } } };
    };
    const opened = [];
    w.switchPage = async page => opened.push(page);
    w.openContentModal = async id => opened.push(id);
    w.eval(read('product-deal.js'));
    get('url').value = 'https://www.macys.com/shop/product/test';
    get('go').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls[0].url, 'https://example.com/b/member/api/get-deal'.replace('https://example.com', ''));
    assert.equal(root.querySelectorAll('.draft-image').length, 2);
    assert.equal(get('draft-panel').hidden, false);

    // Lịch sử lấy deal: tải lúc khởi tạo trang và tải lại sau khi lấy deal thành công.
    assert.ok(historyCalls.length >= 2, 'phải gọi /api/deal-history lúc khởi tạo và sau khi lấy deal xong');
    assert.match(get('history-body').textContent, /Chưa có lịch sử lấy deal/);

    // Giá sản phẩm là 1 mục riêng, hiện sau khi lấy deal.
    assert.equal(get('price-section').hidden, false);
    assert.equal(get('price-section').classList.contains('no-price'), false);
    assert.equal(get('price').textContent, '$99');

    // Hình ảnh sản phẩm là 1 mục riêng, có thanh công cụ Chọn tất cả / Bỏ chọn tất cả / Tải tất cả ảnh + đếm số đã chọn.
    assert.equal(get('images-section').hidden, false);
    assert.equal(get('images-toolbar').hidden, false);
    assert.equal(get('images-selected-count').textContent, 'Đã chọn 2/2 ảnh');
    get('images-select-all').click();
    assert.deepEqual([...root.querySelectorAll('.draft-image')].map(cb => cb.checked), [false, false]);
    assert.equal(get('images-selected-count').textContent, 'Đã chọn 0/2 ảnh');
    get('images-select-all').click();
    assert.deepEqual([...root.querySelectorAll('.draft-image')].map(cb => cb.checked), [true, true]);
    assert.equal(get('images-selected-count').textContent, 'Đã chọn 2/2 ảnh');

    // Link ảnh N (không phải "Mở ảnh lớn N") và nút tải chỉ còn icon.
    const firstLink = root.querySelectorAll('.deal-image a')[0];
    assert.equal(firstLink.textContent, '');
    assert.equal(firstLink.target, '_blank');
    assert.equal(firstLink.href, images[0]);
    assert.ok(firstLink.querySelector('img'));
    assert.doesNotMatch(root.querySelector('.deal-image').textContent, /Dùng ảnh|Link ảnh/);
    assert.equal(get('images-select-all').type, 'checkbox');
    assert.equal(get('images-select-none'), null);
    assert.equal(get('images-download-all').textContent.trim(), 'Tải ảnh');
    assert.ok(get('images-download-all').querySelector('svg'));
    const secondChoice = root.querySelectorAll('.draft-image')[1];
    secondChoice.click();
    assert.equal(get('images-select-all').indeterminate, true);
    assert.equal(get('images-select-all').checked, false);
    get('images-select-all').click();
    assert.equal(get('images-select-all').indeterminate, false);
    assert.equal(secondChoice.checked, true);
    const firstDownloadBtn = root.querySelectorAll('.deal-image .dl-icon-btn')[0];
    assert.equal(firstDownloadBtn.textContent.trim(), '');
    assert.ok(firstDownloadBtn.querySelector('svg'));

    root.querySelectorAll('.draft-image')[1].checked = false;
    get('draft-description').value = 'Nội dung nháp';
    get('create-draft').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(calls[1].body.images, [images[0]]);
    assert.equal(calls[1].body.description, 'Nội dung nháp');
    assert.equal(get('draft-library').hidden, false);
    assert.equal(get('use-for-post').hidden, false);
    get('draft-library').click();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(opened, ['drafts', 42]);
    assert.equal(calls.length, 2, 'does not request posting or scheduling');
    dom.window.close();
  });
}
test('"Đăng bài" lưu bản nháp rồi mở ngay popup chọn kênh (contentModal) như ở Bản nháp, không cần qua nút "Dùng để đăng bài"', async () => {
  const dom = new JSDOM(read('index.html'), { url: 'https://example.com/b/member/index.html', runScripts: 'outside-only' });
  const w = dom.window;
  const root = w.document.querySelector('[data-deal-app]');
  const get = id => root.querySelector('[data-deal-id="' + id + '"]');
  const images = ['https://example.com/1.jpg'];
  const calls = [];
  w.fetch = async (url, opts) => {
    if (url.includes('/api/deal-history')) return { ok: true, json: async () => [] };
    if (url.includes('/api/deal-job/')) {
      return { ok: true, json: async () => ({ status: 'done', ok: true, result: { price: '$99', images, debug: { pageTitle: 'Product' } } }) };
    }
    calls.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, json: async () => url.endsWith('/api/get-deal')
      ? { jobId: 'job1' }
      : { item: { id: 7, body: 'Nội dung nháp', images } } };
  };
  const opened = [];
  w.openContentModal = async (id, forPosting) => opened.push([id, forPosting]);
  w.eval(read('product-deal.js'));
  get('url').value = 'https://www.macys.com/shop/product/test';
  get('go').click();
  await new Promise(resolve => setImmediate(resolve));
  get('draft-description').value = 'Nội dung nháp';
  get('post-now').click();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.match(calls[1].url, /\/api\/product-drafts$/);
  assert.equal(get('draft-library').hidden, true, 'không hiện thao tác nháp khi mở popup đăng');
  assert.equal(get('use-for-post').hidden, true);
  assert.match(get('draft-status').textContent, /Chọn nơi đăng/);
  assert.deepEqual(opened, [[7, true]], 'mở đúng contentModal cho item vừa lưu, forPosting=true');
  // Lỡ đóng popup: bấm lại "Đăng bài" khi nội dung chưa đổi thì mở lại đúng bản nháp, không lưu trùng.
  assert.equal(get('post-now').disabled, false);
  get('post-now').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2, 'không gọi lại /api/product-drafts');
  assert.deepEqual(opened, [[7, true], [7, true]]);
  // Đổi nội dung rồi bấm lại thì lưu bản mới.
  get('draft-description').value = 'Nội dung đã sửa';
  get('post-now').click();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 3);
  assert.equal(calls[2].body.description, 'Nội dung đã sửa');
  dom.window.close();
});

test('failed extraction shows feedback and re-enables retry', async () => {
  const dom = new JSDOM(read('get-deal-test.html'), { url:'https://example.com/get-deal-test.html', runScripts:'outside-only' });
  const w = dom.window;
  w.fetch = async () => ({ ok:false, json:async () => ({ error:'Không lấy được sản phẩm' }) });
  w.eval(read('product-deal.js'));
  w.document.querySelector('[data-deal-id=url]').value = 'https://example.com/item';
  const button = w.document.querySelector('[data-deal-id=go]');
  button.click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(button.disabled, false);
  assert.match(w.document.querySelector('[data-deal-id=error]').textContent, /Không lấy được/);
  assert.equal(w.document.querySelector('[data-deal-id=draft-panel]').hidden, true);
  dom.window.close();
});

for (const file of ['index.html', 'get-deal-test.html']) {
  test(file + ': groups exact color URLs and selects only one group', async () => {
    const dom = new JSDOM(read(file), { url: 'https://example.com/', runScripts: 'outside-only' });
    const w = dom.window;
    const root = w.document.querySelector('[data-deal-app]');
    const get = id => root.querySelector('[data-deal-id="' + id + '"]');
    const images = ['https://example.com/navy.jpg', 'https://example.com/red.jpg', 'https://example.com/back.jpg'];
    const colorResult = { images, debug: { colors: [
      { label: null, images: [images[0], images[2]] },
      { label: 'Color: Red <b>test</b>', images: [images[1], images[0], 'javascript:alert(1)'] },
    ] } };
    w.fetch = async url => {
      if (url.includes('deal-history')) return { ok: true, json: async () => [] };
      if (url.includes('/api/deal-job/')) return { ok: true, json: async () => ({ status: 'done', ok: true, result: colorResult }) };
      return { ok: true, json: async () => ({ jobId: 'job1' }) };
    };
    w.eval(read('product-deal.js'));
    get('url').value = 'https://www.macys.com/shop/product/test?swatchColor=Dark+Night+Navy';
    get('go').click();
    await new Promise(resolve => setImmediate(resolve));
    const groups = root.querySelectorAll('.deal-color-group');
    assert.equal(groups.length, 2);
    assert.equal(groups[0].querySelector('h3').textContent, 'Dark Night Navy · 2 ảnh');
    assert.equal(groups[1].querySelector('h3').textContent, 'Red <b>test</b> · 1 ảnh');
    assert.equal(groups[1].querySelector('h3 b'), null);
    assert.deepEqual([...groups[0].querySelectorAll('.draft-image')].map(cb => cb.value), [images[0], images[2]]);
    assert.equal(root.querySelectorAll('.draft-image').length, 3);
    get('images-select-all').click();
    groups[1].querySelector('button').click();
    assert.deepEqual([...root.querySelectorAll('.draft-image:checked')].map(cb => cb.value), [images[1]]);
    assert.equal(get('images-selected-count').textContent, 'Đã chọn 1/3 ảnh');
    groups[1].querySelectorAll('button')[1].click();
    assert.equal(root.querySelectorAll('.draft-image:checked').length, 0);
    dom.window.close();
  });
}

test('product summary separates prices; exchange rate stays out of post content', async () => {
  const dom = new JSDOM(read('get-deal-test.html'), { url: 'https://example.com/', runScripts: 'outside-only' });
  const w = dom.window;
  const get = id => w.document.querySelector('[data-deal-id="' + id + '"]');
  let submitted;
  w.fetch = async (url, opts) => ({ ok:true, json:async () => {
    if (url.includes('deal-history')) return [];
    if (url.includes('product-drafts')) {
      submitted = JSON.parse(opts.body);
      return { item: { id:1, body:'Content', images:submitted.images } };
    }
    if (url.includes('/api/deal-job/')) {
      return { status:'done', ok:true, result: { price:'Sale $39.75 Orig. $79.50 50% off', images:['https://example.com/1.jpg'], debug:{ pageTitle:'Page', jsonLdProducts:[{ name:'Sweater' }] } } };
    }
    return { jobId: 'job1' };
  } });
  w.eval(read('product-deal.js'));
  get('url').value = 'https://example.com/product';
  get('go').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(get('draft-title').value, 'Sweater');
  assert.equal(get('price').textContent, '$39.75');
  assert.equal(get('original-price').textContent, '$79.50');
  assert.equal(get('discount').textContent, '50%');
  assert.equal(get('product-info').hidden, false);
  get('exchange-rate').value = '1 USD = 25.500 VND';
  get('exchange-rate').dispatchEvent(new w.Event('input'));
  assert.equal(get('price-vnd').textContent, '1.013.625 VNĐ');
  get('draft-description').value = 'Viết bằng tiếng Việt';
  get('create-draft').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(submitted.description, 'Viết bằng tiếng Việt');
  dom.window.close();
});

test('switching to tab "Lấy deal" after fetching a deal shows the result again instead of the empty state', async () => {
  const dom = new JSDOM(read('index.html'), { url: 'https://example.com/', runScripts: 'outside-only' });
  const w = dom.window;
  const root = w.document.querySelector('[data-deal-app]');
  const get = id => root.querySelector('[data-deal-id="' + id + '"]');
  w.fetch = async url => {
    if (url.includes('deal-history')) return { ok: true, json: async () => [] };
    if (url.includes('/api/deal-job/')) {
      return { ok: true, json: async () => ({ status: 'done', ok: true, result: { price: '$99', images: ['https://example.com/1.jpg'], debug: {} } }) };
    }
    return { ok: true, json: async () => ({ jobId: 'job1' }) };
  };
  w.eval(read('product-deal.js'));
  get('url').value = 'https://example.com/product';
  get('go').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(get('product-info').hidden, false, 'kết quả hiện ra sau khi lấy deal');

  w.document.querySelector('[data-deal-tab="history"]').click();
  assert.equal(get('product-info').closest('[data-deal-panel]').hidden, true, 'chuyển sang tab Lịch sử lấy deal thì ẩn panel kết quả');

  w.document.querySelector('[data-deal-tab="auto"]').click();
  assert.equal(get('product-info').closest('[data-deal-panel]').hidden, false, 'bấm lại tab Lấy deal phải quay về đúng kết quả, không về màn hình trống');
  assert.equal(get('product-info').hidden, false);
  assert.equal(get('price').textContent, '$99');
  assert.equal(w.document.querySelector('[data-deal-tab="product"]').getAttribute('aria-current'), 'page');
  dom.window.close();
});

test('result modes preserve the shared toolbar and Enter detects each new link', () => {
  const dom = new JSDOM(read('index.html'), { url: 'https://example.com/', runScripts: 'outside-only' });
  const w = dom.window;
  w.fetch = async () => ({ ok: true, json: async () => [] });
  try {
    w.eval(read('product-deal.js'));
    const root = w.document.querySelector('[data-deal-app]');
    const auto = root.querySelector('[data-auto-go]');
    let clicks = 0;
    auto.addEventListener('click', () => clicks++);
    for (const mode of ['product', 'category', 'auto']) {
      w.document.querySelector(`[data-deal-tab="${mode}"]`).click();
      assert.equal(auto.closest('[data-deal-panel]').hidden, false);
      assert.equal(root.querySelector('[data-deal-id="dest"]').closest('[data-deal-panel]').hidden, false);
      assert.ok(root.querySelector('[data-deal-id="go"]').closest('[hidden]'));
      assert.equal(root.querySelector('[data-category="go"]').hidden, true);
      root.querySelector('[data-deal-id="url"]').dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    }
    assert.equal(clicks, 3);
    w.document.querySelector('[data-deal-tab="history"]').click();
    assert.equal(root.querySelector('[data-deal-url-bar]').hidden, true);
  } finally { dom.window.close(); }
});

test('index.html: gợi ý dưới ô link đổi theo site đang dán', async () => {
  const dom = new JSDOM(read('index.html'), { url: 'https://example.com/b/member/', runScripts: 'outside-only' });
  const w = dom.window;
  w.fetch = async () => ({ ok: true, json: async () => [] });
  w.eval(read('product-deal.js'));
  const input = w.document.querySelector('#deal-shared-url');
  const hint = w.document.querySelector('[data-deal-sites-hint]');
  const ok = w.document.querySelector('[data-deal-site-ok]');
  const initial = hint.textContent;
  const paste = value => { input.value = value; input.dispatchEvent(new w.Event('input', { bubbles: true })); };
  for (const [url, name] of [
    ['https://www.macys.com/shop/sale', "Macy's"], ['https://usa.tommy.com/en/sale', 'Tommy Hilfiger'],
    ['https://www.belk.com/beauty/', 'Belk'], ['https://www.calvinklein.us/en/sale', 'Calvin Klein'],
    ['https://www.sephora.com/sale', 'Sephora'], ['https://www.amazon.com/dp/B0', 'Amazon'],
    ['https://www.stanley1913.com/collections/sale', 'Stanley 1913'],
  ]) {
    paste(url);
    assert.equal(ok.hidden, false);
    assert.equal(ok.textContent, '✓ Checked');
    assert.equal(hint.hidden, true);
    assert.ok(initial.includes(name), 'câu mặc định phải có ' + name);
  }
  for (const url of ['https://www.example.com/sale', 'https://notmacys.com/', 'https://www.macys.com.example.com/']) {
    paste(url);
    assert.match(hint.textContent, /chưa được kiểm chứng/);
    assert.equal(hint.className, 'deal-sites-hint is-unverified');
    assert.deepEqual([ok.hidden, hint.hidden], [true, false]);
  }
  for (const value of ['', 'https://', 'macys']) {
    paste(value);
    assert.equal(hint.textContent, initial);
    assert.equal(hint.className, 'deal-sites-hint');
    assert.deepEqual([ok.hidden, hint.hidden], [true, false]);
  }
  // Chờ các fetch lúc khởi tạo trang xong rồi mới đóng DOM.
  await new Promise(resolve => setTimeout(resolve, 20));
  w.close();
});

test('index.html: 3 nút gợi ý giọng văn (Ngắn gọn/Chi tiết/Tùy chỉnh) điền đúng mẫu vào ô, Tùy chỉnh xoá trắng để tự viết', async () => {
  const dom = new JSDOM(read('index.html'), { url: 'https://example.com/b/member/', runScripts: 'outside-only' });
  const w = dom.window;
  w.fetch = async () => ({ ok: true, json: async () => [] });
  w.eval(read('product-deal.js'));
  const root = w.document.querySelector('[data-deal-app]');
  const get = id => root.querySelector('[data-deal-id="' + id + '"]');
  const presetButton = name => root.querySelector('[data-voice-preset="' + name + '"]');
  assert.deepEqual([...root.querySelectorAll('[data-voice-preset]')].map(b => b.textContent), ['Ngắn gọn', 'Chi tiết', 'Tùy chỉnh']);
  get('ai-voice').value = 'nội dung cũ';
  presetButton('minimal').click();
  assert.match(get('ai-voice').value, /Thật ngắn gọn/);
  presetButton('detailed').click();
  assert.match(get('ai-voice').value, /2-3 lợi ích chính/);
  presetButton('custom').click();
  assert.equal(get('ai-voice').value, '');
  await new Promise(resolve => setTimeout(resolve, 20));
  w.close();
});

test('thanh "Giá trong bài": Giá về tay tự nhập, Giá cụ thể + kg và Giá xxx cần giá VNĐ, gửi đúng chuỗi giá cho AI viết', async () => {
  const dom = new JSDOM(read('index.html'), { url: 'https://example.com/b/member/', runScripts: 'outside-only' });
  const w = dom.window;
  const root = w.document.querySelector('[data-deal-app]');
  const get = id => root.querySelector('[data-deal-id="' + id + '"]');
  const priceSelect = root.querySelector('[data-deal-id="price-mode"]');
  const pick = value => { priceSelect.value = value; priceSelect.dispatchEvent(new w.Event('change')); };
  const disabled = () => ['final', 'kg', 'masked'].map(m => priceSelect.querySelector('[value="' + m + '"]').disabled);
  assert.equal(get('rate-menu').hidden, false, 'Brand, Loại khách luôn hiện');
  let suggestBody = null;
  w.fetch = async (url, opts) => {
    if (url.includes('/api/deal-job/')) {
      return { ok: true, json: async () => ({ status: 'done', ok: true, result: { price: '$170.00', images: ['https://example.com/1.jpg'], debug: { pageTitle: 'Bag' } } }) };
    }
    if (url.endsWith('/api/get-deal')) return { ok: true, json: async () => ({ jobId: 'job1' }) };
    if (url.includes('/api/ai/suggest')) { suggestBody = opts.body; return { ok: true, json: async () => ({ suggestions: ['Nội dung AI'] }) }; }
    return { ok: true, json: async () => [] };
  };
  w.eval(read('product-deal.js'));
  get('url').value = 'https://www.macys.com/shop/product/test';
  get('go').click();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(disabled(), [false, false, false]);
  root.querySelectorAll('.draft-image')[0].checked = true;
  // Chưa có tỷ giá vẫn chọn được giá VNĐ: nhập ở ô Tỷ giá, chưa nhập thì không viết.
  // Bấm nút trên hàng nút liền cũng như chọn trong <select>.
  const seg = priceSelect.nextElementSibling, on = () => seg.querySelector('.is-on').dataset.value;
  assert.equal(priceSelect.hidden, true);
  assert.equal(on(), '');
  seg.querySelector('[data-value=kg]').click();
  assert.deepEqual([priceSelect.value, on()], ['kg', 'kg']);
  assert.equal(get('price-preview').textContent, 'Chưa có tỷ giá');
  get('ai-retry').disabled = false; get('ai-retry').click();
  assert.equal(suggestBody, null);
  assert.match(get('ai-status').textContent, /Chưa có tỷ giá/);
  get('rate-menu-rate').value = '25.500';
  get('rate-menu-rate').dispatchEvent(new w.Event('input'));
  // 170 * 25500 = 4,335,000 — nhập ở ô nào cũng dùng chung một tỷ giá.
  assert.equal(get('price-preview').textContent, '4.335K + kg');
  assert.equal(get('rate-menu-group').querySelector('.is-on').dataset.group, 'ctv');
  pick('');
  assert.equal(on(), '', 'đổi bằng code thì hàng nút theo');
  assert.equal(get('price-vnd').textContent, '4.335.000 VNĐ');

  // Chưa chọn chế độ giá nào: AI suggest không có priceText.
  get('ai-retry').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(suggestBody.has('priceText'), false);

  // Giá về tay: chưa nhập số thì không viết; nhập rồi thì chuẩn hoá về dạng K.
  suggestBody = null;
  pick('final');
  assert.equal(get('final-price').hidden, false);
  get('ai-retry').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(suggestBody, null);
  assert.match(get('ai-status').textContent, /Nhập giá về tay/);
  for (const [typed, shown] of [['4560000', '4.560K'], ['4.560.000đ', '4.560K'], ['4560', '4.560K'], ['850k', '850K'], ['4.565.500', '4.565.500đ'], ['4tr5', '4tr5'], ['4.5tr', '4.5tr']]) {
    get('final-price').value = typed;
    get('final-price').dispatchEvent(new w.Event('input'));
    assert.equal(get('price-preview').textContent, shown + ' về tay');
  }
  get('ai-retry').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(suggestBody.get('priceText'), '4.5tr về tay');

  // Giá cụ thể + kg: giá VNĐ đã tính, ghi theo nghìn.
  pick('kg');
  assert.equal(priceSelect.value, 'kg');
  get('ai-retry').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(suggestBody.get('priceText'), '4.335K + kg');
  assert.equal(get('final-price').hidden, true);

  // Bấm "Giá xxx": gửi giá che số giữa, giữ nhóm đầu + nhóm cuối.
  pick('masked');
  assert.equal(priceSelect.value, 'masked');
  get('ai-retry').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(suggestBody.get('priceText'), '4.xxx');

  // Chọn lại Không kèm: về trạng thái không nhắc giá.
  pick('');
  get('ai-retry').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(suggestBody.has('priceText'), false);

  // Chọn giá là vào bài ngay, không gọi lại AI: thêm dòng trên hashtag, đổi tại chỗ, bỏ chọn thì xoá.
  const box = get('draft-description');
  suggestBody = null;
  box.value = 'Bộ 4 món.\nInbox nhé.\n#A #B';
  pick('kg');
  assert.equal(box.value, 'Bộ 4 món.\nInbox nhé.\n💰 Giá: 4.335K + kg\n#A #B');
  pick('masked');
  assert.equal(box.value, 'Bộ 4 món.\nInbox nhé.\n💰 Giá: 4.xxx\n#A #B');
  get('final-price').value = '';
  pick('final');
  assert.equal(box.value, 'Bộ 4 món.\nInbox nhé.\n#A #B');
  for (const typed of ['4', '45', '4560']) {
    get('final-price').value = typed;
    get('final-price').dispatchEvent(new w.Event('input'));
  }
  assert.equal(box.value, 'Bộ 4 món.\nInbox nhé.\n💰 Giá: 4.560K về tay\n#A #B');
  pick('');
  assert.equal(box.value, 'Bộ 4 món.\nInbox nhé.\n#A #B');
  // Giá nằm trong câu: đổi loại giá thì thay tại chỗ; bỏ chọn thì giữ câu và nhắc.
  box.value = 'Chỉ 4.335K + kg thôi nhé.';
  pick('kg');
  pick('masked');
  assert.equal(box.value, 'Chỉ 4.xxx thôi nhé.');
  pick('');
  assert.equal(box.value, 'Chỉ 4.xxx thôi nhé.');
  assert.match(get('ai-status').textContent, /Viết bài để bỏ/);
  pick('kg');
  assert.equal(box.value, 'Chỉ 4.335K + kg thôi nhé.');
  // Đổi tỷ giá: giá trong bài đổi theo.
  get('exchange-rate').value = '1 USD = 26.000 VND';
  get('exchange-rate').dispatchEvent(new w.Event('input'));
  assert.equal(box.value, 'Chỉ 4.420K + kg thôi nhé.');
  assert.equal(suggestBody, null);

  // AI bỏ sót giá thì tự thêm; không hỏi ghi đè khi chỉ có giá thay đổi.
  w.confirm = () => { throw new Error('không được hỏi ghi đè'); };
  box.value = '';
  get('ai-retry').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(box.value, 'Nội dung AI\n💰 Giá: 4.420K + kg');
  pick('masked');
  get('ai-retry').click();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(box.value, 'Nội dung AI\n💰 Giá: 4.xxx');

  await new Promise(resolve => setTimeout(resolve, 20));
  w.close();
});

test('index.html: thanh AI ở tab Nội dung (sản phẩm lẫn danh mục) chỉ có Ngắn gọn/Chi tiết/Tùy chỉnh, bấm Tùy chỉnh gửi style=custom', async () => {
  const dom = new JSDOM(read('index.html'), { url: 'https://example.com/b/member/', runScripts: 'outside-only' });
  const w = dom.window;
  const root = w.document.querySelector('[data-deal-app]');
  const get = id => root.querySelector('[data-deal-id="' + id + '"]');
  let suggestBody = null;
  w.fetch = async (url, opts) => {
    if (url.includes('/api/ai/suggest')) { suggestBody = opts.body; return { ok: true, json: async () => ({ suggestions: ['Nội dung AI'] }) }; }
    return { ok: true, json: async () => [] };
  };
  w.eval(read('product-deal.js'));
  const labels = ['Ngắn gọn', 'Chi tiết', 'Tùy chỉnh'];
  assert.deepEqual([...get('ai-style').options].map(o => o.textContent), labels);
  assert.deepEqual([...w.document.querySelector('[data-category="editor-style"]').options].map(o => o.textContent), labels);
  // Đổi phong cách không tự gọi AI, bấm Viết bài mới viết.
  get('ai-style').value = 'custom'; get('ai-style').dispatchEvent(new w.Event('change'));
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(suggestBody, null);
  get('ai-retry').click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(suggestBody.get('style'), 'custom');
  assert.equal(get('ai-status').textContent, 'AI vừa viết · Tùy chỉnh');
  w.close();
});

test('"Đăng bài" mang theo tài khoản và nơi đăng đã chọn ở dòng Đăng nhanh tới', async () => {
  const dom = new JSDOM(read('index.html'), { url: 'https://example.com/b/member/index.html', runScripts: 'outside-only' });
  const w = dom.window;
  const root = w.document.querySelector('[data-deal-app]');
  const get = id => root.querySelector('[data-deal-id="' + id + '"]');
  const tick = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)); };
  w.localStorage.setItem('xeko-deal-quick-dest', JSON.stringify({ profile: 'linh', channels: ['personal', 'group:Mỹ'] }));
  w.fetch = async url => ({ ok: true, json: async () => url.includes('/api/accounts') ? { facebook: [{ key: 'linh', name: 'Linh' }] }
    : url.includes('/api/channels') ? { fbGroups: [{ key: 'g1', name: 'A', category: 'Mỹ' }, { key: 'g2', name: 'B', category: 'Mỹ' }, { key: 'g3', name: 'C', category: 'Nhật' }], profileChannels: { linh: { fbGroups: ['g1', 'g2', 'g3'] } } }
    : url.includes('/api/deal-job/') ? { status: 'done', ok: true, result: { price: '$9', images: ['https://example.com/1.jpg'], debug: { pageTitle: 'P' } } }
    : url.includes('/api/get-deal') ? { jobId: 'j' }
    : url.includes('/api/product-drafts') ? { item: { id: 7, body: 'x', images: ['https://example.com/1.jpg'] } } : [] });
  const opened = [];
  w.openContentModal = async (...args) => opened.push(args);
  w.eval(read('product-deal.js'));
  await tick();
  get('url').value = 'https://www.macys.com/p';
  get('go').click(); await tick();
  get('draft-description').value = 'x';
  get('post-now').click(); await tick();
  assert.equal(JSON.stringify(opened), JSON.stringify([[7, true, { account: 'linh', keys: ['linh', 'g1', 'g2'] }]]));
  w.close();
});

test('Đăng nhanh: soạn và lưu yêu cầu viết cho link danh mục mà không đè giọng văn khác', async () => {
  const dom = new JSDOM(read('index.html'), { url: 'https://example.com/b/member/', runScripts: 'outside-only' });
  const w = dom.window, get = id => w.document.querySelector('[data-deal-app] [data-deal-id="' + id + '"]');
  let guides = { '': 'Giọng chung' };
  w.fetch = async (url, opts) => {
    if (url.endsWith('/api/ai/guide')) {
      if (opts.method === 'PUT') guides = JSON.parse(opts.body).guides;
      return { ok: true, json: async () => ({ guides }) };
    }
    return { ok: true, json: async () => [] };
  };
  w.eval(read('product-deal.js'));
  const wait = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)); };
  await wait();
  assert.equal(get('category-voice-save').disabled, true);
  assert.match(get('quick-voice').textContent, /Theo giọng văn chung/);
  get('account-chip').click();
  get('quick-voice').click(); await wait();
  assert.equal(get('voice-pop').hidden, false);
  assert.equal(get('quick-main').hidden, true);
  get('category-voice').value = 'Luôn kèm #HangMy';
  get('category-voice').dispatchEvent(new w.Event('input'));
  // Quay lại khi chưa lưu: giữ chữ đã gõ và báo ở hàng ngoài, không ghi gì.
  get('voice-pop').querySelector('[data-quick-back]').click();
  assert.match(get('quick-voice').textContent, /chưa lưu/);
  assert.deepEqual(guides, { '': 'Giọng chung' });
  // Mở lại từ hàng ngoài: chữ đang gõ vẫn còn. Khung soạn bài danh mục không có lối tắt.
  assert.equal(w.document.querySelector('[data-open-category-voice]'), null);
  get('quick-voice').click(); await wait();
  assert.equal(get('voice-pop').hidden, false);
  assert.equal(get('category-voice').value, 'Luôn kèm #HangMy');
  get('category-voice-save').click(); await wait();
  assert.deepEqual(guides, { '': 'Giọng chung', 'type:category': 'Luôn kèm #HangMy' });
  assert.equal(get('quick-main').hidden, false);
  assert.match(get('quick-voice').textContent, /Theo yêu cầu riêng/);
  dom.window.close();
});
