const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');
const path = require('node:path');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

// Luồng "Đăng nhanh" giờ chỉ xin server mở job nền (quét/tải ảnh/AI — xem
// test-quick-post-scan-job.js) rồi tự đăng khi job báo xong; các test ở đây
// chỉ còn kiểm chứng phần CÒN LẠI trong trình duyệt: gọi đúng API bắt đầu
// job, không khoá form trong lúc chờ, theo dõi đúng job rồi giành quyền đăng
// (claim) và gửi đúng dữ liệu tới từng kênh, và tab "Lịch sử lấy deal".
function successJob(overrides = {}) {
  return {
    id: 'job-1', url: 'https://shop.example/product', title: 'Áo khoác', status: 'success', stage: 'hoàn tất — sẵn sàng đăng',
    results: { title: 'Áo khoác', message: 'Caption do AI viết', images: [{ url: '/api/image/2026-01-01/a.jpg', source: 'https://cdn.example/original-a.jpg' }], category: null },
    targets: { profileName: 'Chosen', list: [{ label: 'Profile', path: '/api/post', fields: { target: 'personal', profile: 'chosen' } }] },
    createdAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

async function fixture(options = {}) {
  const dom = new JSDOM(read('index.html'), { url: 'https://example.com/', runScripts: 'outside-only' });
  const w = dom.window;
  // watchQuickPostJob chờ 1.5s rồi mới poll lần đầu — rút ngắn test mà vẫn
  // chạy qua đúng setTimeout thật (không giả lập), để bắt được lỗi logic thời gian.
  const calls = [];
  const reply = data => ({ ok: true, json: async () => data });
  // Mock có TRẠNG THÁI thật (giống server), không phải trả tĩnh mãi mãi — vì
  // tab "Lịch sử lấy deal" tự claim+post bất kỳ job 'success' nào nó thấy, nếu mock
  // không chuyển trạng thái sau khi claim/finish thì vòng tự-tải-lại sẽ lặp
  // vô hạn (không có gì báo "đã xong, đừng đăng lại nữa").
  const jobState = { ...(options.job || successJob()) };
  w.fetch = async (url, opts = {}) => {
    calls.push({ url, opts, body: opts.body });
    if (url.endsWith('/api/accounts')) return reply({ facebook: [{ key: 'chosen', name: 'Chosen' }] });
    if (url.endsWith('/api/channels')) return reply({ profileChannels: { chosen: { fbGroups: [], fbPages: [], zaloGroups: [], instagram: [] } }, fbGroups: [], fbPages: [], zaloGroups: [] });
    if (url.includes('/api/deal-history')) return reply({ page: 1, pages: 1, rows: (options.jobsList !== undefined ? options.jobsList : [{ ...jobState }]).map(j => ({ ...j, source: 'job', activityId: 'job-' + j.id })) });
    if (url.includes('/api/exchange-rate-brands') && options.brands) return reply({ brands: options.brands, defaultBrand: 'shipus' });
    if (url.includes('/api/exchange-rate?') && options.rate) return reply(options.rate(new URL(url, 'https://example.com').searchParams));
    if (url.endsWith('/api/quick-post-start')) {
      if (options.startError) return { ok: false, json: async () => ({ error: options.startError }) };
      return reply({ jobId: options.jobId || 'job-1' });
    }
    if (url.includes('/api/quick-post-jobs/') && url.endsWith('/claim')) {
      if (options.claimResult !== undefined) return reply(options.claimResult);
      if (jobState.status !== 'success') return reply({ ok: false, error: 'Job đã được đăng.' });
      jobState.status = 'posting';
      return reply({ ok: true, job: { ...jobState } });
    }
    if (url.includes('/api/quick-post-jobs/') && url.endsWith('/finish')) {
      const body = JSON.parse(opts.body);
      jobState.status = body.ok ? 'posted' : 'post-error';
      jobState.results = { ...jobState.results, postOutcome: body.outcome || null };
      jobState.error = body.ok ? null : body.error;
      return reply({ ok: true });
    }
    if (url.includes('/api/quick-post-jobs/')) {
      return reply(options.pollResult !== undefined ? options.pollResult : { ...jobState });
    }
    if (url.endsWith('/api/quick-post-jobs?limit=30')) {
      return reply(options.jobsList !== undefined ? options.jobsList : [{ ...jobState }]);
    }
    if (url.endsWith('/api/image/2026-01-01/a.jpg')) {
      if (options.imageFetchFails) return { ok: false, status: 404 };
      return { ok: true, blob: async () => new w.Blob(['x'], { type: 'image/jpeg' }) };
    }
    if (url.endsWith('/original-a.jpg')) {
      if (options.sourceFetchAlsoFails) return { ok: false, status: 404 };
      return { ok: true, blob: async () => new w.Blob(['y'], { type: 'image/jpeg' }) };
    }
    if (url.endsWith('/api/post') || url.endsWith('/api/zalo/post')) {
      if (options.postError) throw new Error(options.postError);
      return reply({ jobId: 'post-job' });
    }
    if (url.endsWith('/api/job/post-job')) return reply(options.postResult || { status: 'pending' });
    throw new Error('Unexpected ' + url);
  };
  w.eval(read('product-deal.js'));
  w.eval(read('category-deal.js'));
  await tick();
  const get = id => w.document.querySelector('[data-deal-id="' + id + '"]');
  get('url').value = options.url || 'https://shop.example/product';
  get('post-profile').value = 'chosen';
  get('post-profile').dispatchEvent(new w.Event('change'));
  // Chọn nơi đăng qua bảng cài đặt Đăng nhanh: mũi tên → Nơi đăng → bấm từng mục.
  get('quick-toggle').click();
  get('quick-places').click();
  const count = get('add-list').querySelectorAll('[data-channel]').length;
  for (let i = 0; i < (options.allTargets ? count : 1); i++) {
    get('add-list').querySelector('[data-channel]:not(.is-on)').click();
  }
  return { dom, w, calls, get };
}

test('quick post requires link, profile and a destination before calling the start API', async () => {
  const { dom, calls, get } = await fixture();
  get('post-profile').value = '';
  get('quick-post').click();
  await tick();
  assert.equal(calls.filter(c => c.url.endsWith('/api/quick-post-start')).length, 0);
  assert.match(get('error').textContent, /chọn tài khoản/);
  dom.window.close();
});

test('quick post starts a job, sends the resolved targets + profileName, and never blocks the button', async () => {
  const { dom, calls, get } = await fixture();
  get('quick-post').click();
  await tick();
  const starts = calls.filter(c => c.url.endsWith('/api/quick-post-start'));
  assert.equal(starts.length, 1);
  const body = JSON.parse(starts[0].body);
  assert.equal(body.url, 'https://shop.example/product');
  assert.equal(body.profileName, 'Chosen');
  assert.equal(body.targets.length, 1);
  assert.equal(body.targets[0].fields.profile, 'chosen');
  // The button is never disabled waiting for the job — a second click right
  // after fires a second, independent job immediately.
  assert.equal(get('quick-post').disabled, false);
  get('quick-post').click();
  await tick();
  assert.equal(calls.filter(c => c.url.endsWith('/api/quick-post-start')).length, 2);
  dom.window.close();
});

test('quick post surfaces a clear error and still leaves the button usable when the start API rejects', async () => {
  const { dom, get } = await fixture({ startError: 'Thiếu link sản phẩm/danh mục.' });
  get('quick-post').click();
  await tick();
  assert.match(get('error').textContent, /Thiếu link/);
  assert.equal(get('quick-post').disabled, false);
  dom.window.close();
});

test('once the watched job reports success, the browser claims it and posts the saved caption/images to every target', async () => {
  const job = successJob();
  const { dom, calls, get } = await fixture({ job, jobId: 'job-1' });
  get('quick-post').click();
  await tick();
  // watchQuickPostJob's first poll fires after a real 1.5s delay.
  await new Promise(resolve => setTimeout(resolve, 1700));
  const claims = calls.filter(c => c.url.endsWith('/api/quick-post-jobs/job-1/claim'));
  assert.equal(claims.length, 1);
  const posts = calls.filter(c => c.url.endsWith('/api/post'));
  assert.equal(posts.length, 1);
  assert.equal(posts[0].body.get('profile'), 'chosen');
  assert.equal(posts[0].body.get('message'), 'Caption do AI viết');
  assert.equal(posts[0].body.get('profileDisplayName'), 'Chosen');
  assert.equal(posts[0].body.get('website'), job.url);
  assert.equal(posts[0].body.getAll('images').length, 1);
  assert.match(get('quick-jobs').textContent, /Đang đăng lên Profile/, 'server mới nhận yêu cầu thì chưa báo xong');
  dom.window.close();
});

for (const [name, result, row, toastText, finished] of [
  ['đăng xong', { success: true }, /^✓Đã đăng xong lên Profile/, '✓ Đã đăng xong lên Profile', true],
  ['đăng lỗi', { success: false, error: 'Facebook chặn' }, /Không đăng được.*Facebook chặn/, 'Không đăng được', false],
]) test('Đăng nhanh báo kết quả thật sau khi server ' + name, async () => {
  const { dom, w, calls, get } = await fixture({ postResult: { status: 'done', result } });
  const toasts = [];
  w.showXekoToast = (...args) => toasts.push(args);
  get('quick-post').click();
  await new Promise(resolve => setTimeout(resolve, 5000));
  assert.match(get('quick-jobs').textContent, row);
  assert.equal(toasts.length, 1);
  assert.ok(toasts[0][0].startsWith(toastText));
  const finishes = calls.filter(c => c.url.endsWith('/finish')).map(c => JSON.parse(c.body));
  assert.equal(finishes.at(-1).ok, finished);
  get('quick-post').click();
  await tick();
  assert.equal(/Đã đăng xong/.test(get('quick-jobs').textContent), false, 'lượt mới thì dọn dòng đã xong');
  dom.window.close();
});

test('falls back to the original website image when the saved copy on server is gone (HTTP 404)', async () => {
  const { dom, calls } = await fixture({ job: successJob(), imageFetchFails: true });
  dom.window.document.querySelector('[data-deal-tab="history"]').click();
  await tick(); await tick();
  assert.ok(calls.some(c => c.url.endsWith('/api/image/2026-01-01/a.jpg')), 'tried the saved copy first');
  assert.ok(calls.some(c => c.url.endsWith('/original-a.jpg')), 'fell back to the original source');
  assert.equal(calls.filter(c => c.url.endsWith('/api/post')).length, 1, 'post still goes through using the fallback image');
  dom.window.close();
});

test('reports both failures when neither the saved copy nor the original source can be fetched', async () => {
  const { dom, get } = await fixture({ job: successJob(), imageFetchFails: true, sourceFetchAlsoFails: true });
  dom.window.document.querySelector('[data-deal-tab="history"]').click();
  await tick(); await tick();
  assert.match(get('quick-jobs').textContent, /Không đăng được.*Không tải lại được ảnh đã lưu.*cũng không tải lại được từ nguồn gốc/);
  dom.window.close();
});

test('a job the browser lost the claim race for (already posting elsewhere) is not posted again', async () => {
  const { dom, calls, get } = await fixture({ job: successJob(), claimResult: { ok: false } });
  get('quick-post').click();
  await tick();
  await new Promise(resolve => setTimeout(resolve, 1700));
  assert.ok(calls.some(c => c.url.endsWith('/api/quick-post-jobs/job-1/claim')));
  assert.equal(calls.filter(c => c.url.endsWith('/api/post')).length, 0);
  assert.equal(get('quick-jobs').children.length, 0, 'nơi khác đã nhận đăng thì bỏ dòng tiến trình');
  dom.window.close();
});

test('the "Lịch sử lấy deal" tab lists jobs with a readable status label for each state', async () => {
  const running = successJob({ id: 'job-2', status: 'running', stage: 'tải ảnh 1/3' });
  const posted = successJob({ id: 'job-3', status: 'posted', results: { ...successJob().results, postOutcome: ['Profile: server báo thành công'] } });
  const { dom, get } = await fixture({ jobsList: [running, posted] });
  dom.window.document.querySelector('[data-deal-tab="history"]').click();
  await tick();
  const rows = get('history-body').querySelectorAll('tr');
  assert.equal(rows.length, 2);
  assert.match(rows[0].textContent, /tải ảnh 1\/3/);
  assert.match(rows[1].textContent, /Đã đăng.*server báo thành công/);
  dom.window.close();
});

test('the "Lịch sử lấy deal" tab shows which account and where each job posts to', async () => {
  const multiTarget = successJob({
    id: 'job-4',
    targets: { profileName: 'Chosen', list: [
      { label: 'Nhóm A', path: '/api/post', fields: { target: 'group', groupId: '1', profile: 'chosen' } },
      { label: 'Nhóm B', path: '/api/post', fields: { target: 'group', groupId: '2', profile: 'chosen' } },
    ] },
  });
  const noTargets = successJob({ id: 'job-5', status: 'running', stage: 'đang quét', targets: null });
  const { dom, get } = await fixture({ jobsList: [multiTarget, noTargets] });
  dom.window.document.querySelector('[data-deal-tab="history"]').click();
  await tick();
  const rows = get('history-body').querySelectorAll('tr');
  assert.match(rows[0].textContent, /Chosen/);
  assert.match(rows[0].textContent, /Nhóm A, Nhóm B/);
  assert.match(rows[1].textContent, /—/, 'job chưa chọn nơi đăng (targets=null) hiện gạch ngang thay vì lỗi');
  dom.window.close();
});

test('the "Lịch sử lấy deal" tab shows the posting time only once a job has actually posted (success/error), not while still running or waiting to post', async () => {
  const posted = successJob({ id: 'job-6', status: 'posted', updatedAt: '2026-01-01T01:30:00.000Z', results: { ...successJob().results, postOutcome: ['Profile: server báo thành công'] } });
  const stillRunning = successJob({ id: 'job-7', status: 'success', updatedAt: '2026-01-01T00:05:00.000Z' });
  const { dom, get } = await fixture({ jobsList: [posted, stillRunning] });
  dom.window.document.querySelector('[data-deal-tab="history"]').click();
  await tick();
  const rows = get('history-body').querySelectorAll('tr');
  assert.equal(rows[0].querySelector('[data-posted-at]').textContent, new Date('2026-01-01T01:30:00.000Z').toLocaleString('vi-VN'));
  assert.equal(rows[1].querySelector('[data-posted-at]').textContent, '—', 'job chưa đăng xong (status=success) chưa có thời gian đăng');
  dom.window.close();
});

test('opening the "Lịch sử lấy deal" tab auto-claims and posts any job already scanned successfully, without any click', async () => {
  const { dom, calls, get } = await fixture({ job: successJob() });
  dom.window.document.querySelector('[data-deal-tab="history"]').click();
  await tick(); await tick();
  assert.equal(calls.filter(c => c.url.endsWith('/api/quick-post-jobs/job-1/claim')).length, 1);
  assert.equal(calls.filter(c => c.url.endsWith('/api/post')).length, 1);
  assert.ok(calls.some(c => c.url.endsWith('/api/quick-post-jobs/job-1/finish')));
  assert.equal(get('history-body').querySelector('button'), null, 'no manual action button is needed anymore');
  dom.window.close();
});

test('khung chọn nơi đăng: chia tab, giữ vị trí khi chọn, nhóm lẻ, tìm kiếm và bỏ chọn hết', async () => {
  const dom = new JSDOM(read('index.html'), { url: 'https://example.com/', runScripts: 'outside-only' });
  const w = dom.window;
  w.CSS = { escape: s => s.replace(/[^\w-]/g, '\\$&') };
  const reply = data => ({ ok: true, json: async () => data });
  const zalo = Array.from({ length: 6 }, (_, i) => ({ key: 'z' + i, name: 'Zalo ' + i }));
  const profile = { fbGroups: ['g1', 'g2'], fbPages: [], zaloGroups: ['z0'], instagram: ['ig1'] };
  w.fetch = async url => {
    if (url.endsWith('/api/accounts')) return reply({ facebook: [{ key: 'a', name: 'A' }, { key: 'many', name: 'Many' }, { key: 'fb', name: 'FB' }], instagram: [{ key: 'ig1', name: 'insta' }] });
    if (url.endsWith('/api/channels')) return reply({
      profileChannels: { a: profile, many: { ...profile, zaloGroups: zalo.map(z => z.key) }, fb: {} },
      fbGroups: [{ key: 'g1', id: '1', name: 'Hội A', category: 'Test' }, { key: 'g2', id: '2', name: 'Hội B', category: 'Test' }], fbPages: [], zaloGroups: zalo,
    });
    return reply([]);
  };
  w.eval(read('product-deal.js'));
  await tick();
  const get = id => w.document.querySelector('[data-deal-id="' + id + '"]');
  const useProfile = key => { get('post-profile').value = key; get('post-profile').dispatchEvent(new w.Event('change')); };
  const labels = () => [...get('add-list').querySelectorAll('.deal-pop-label')].map(x => x.textContent);
  const channel = key => get('add-list').querySelector('[data-channel="' + key + '"]');
  const tab = id => get('add-tabs').querySelector('[data-platform-tab="' + id + '"]');
  const saved = () => JSON.parse(w.localStorage.getItem('xeko-deal-quick-dest')).channels;

  useProfile('a');
  get('account-chip').click();
  get('quick-places').click();
  assert.equal(get('add-search-box').hidden, true);
  assert.deepEqual(labels(), ['Profile', 'Test', 'Zalo 0', 'insta']);
  channel('zalo:z0').click();
  assert.deepEqual(labels(), ['Profile', 'Test', 'Zalo 0', 'insta'], 'chọn xong không nhảy chỗ');
  assert.equal(get('account-chip').querySelector('.deal-chip-places').textContent, 'Zalo 0');

  tab('fb').click();
  assert.deepEqual(labels(), ['Profile', 'Test']);
  assert.match(tab('zalo').textContent, /Zalo 1/);
  get('add-list').querySelector('[data-cat-expand]').click();
  channel('fbgroup:g1').click();
  assert.ok(channel('group:Test').classList.contains('is-part'));
  assert.match(channel('group:Test').textContent, /1\/2 nhóm/);
  channel('fbgroup:g2').click();
  assert.deepEqual(saved(), ['zalo:z0', 'group:Test'], 'đủ nhóm lẻ thì gộp thành phân loại');
  channel('fbgroup:g1').click();
  assert.deepEqual(saved(), ['zalo:z0', 'fbgroup:g2']);
  assert.equal(get('account-chip').querySelector('.deal-chip-places').textContent, '2 nơi đăng');
  assert.equal(get('account-chip').title, 'Zalo 0, Hội B');

  get('add-clear').click();
  assert.deepEqual(saved(), []);
  assert.equal(get('add-clear').hidden, true);
  assert.equal(get('account-chip').querySelector('.deal-chip-places').textContent, 'Chọn nơi đăng');
  assert.equal(get('add-pop').hidden, false);

  useProfile('many');
  assert.equal(get('add-search-box').hidden, false);
  get('add-search').value = 'zalo 3';
  get('add-search').dispatchEvent(new w.Event('input'));
  assert.deepEqual(labels(), ['Zalo 3'], 'đang ở tab Facebook vẫn tìm ra Zalo');
  assert.equal(tab('all').getAttribute('aria-pressed'), 'true');
  tab('ig').click();
  assert.equal(get('add-search').value, '');
  assert.deepEqual(labels(), ['insta']);

  get('add-pop').querySelector('[data-quick-back]').click();
  assert.equal(get('quick-main').hidden, false);
  get('quick-account').click();
  assert.deepEqual([get('add-pop').hidden, get('account-pop').hidden], [true, false]);
  get('account-list').querySelector('[data-profile=fb]').click();
  assert.deepEqual([get('add-pop').hidden, get('account-pop').hidden], [false, true], 'đổi tài khoản xong quay lại chọn nơi đăng');
  assert.equal(get('add-tabs').hidden, true, 'chỉ có 1 nền tảng thì không cần tab');
  assert.deepEqual(labels(), ['Profile']);
  await tick();
  dom.window.close();
});

test('kiểu giá Đăng nhanh: mặc định không kèm, chọn xong được gửi đi và nhớ lại', async () => {
  const { dom, w, calls, get } = await fixture();
  const start = async () => {
    get('quick-post').click();
    await tick();
    return JSON.parse(calls.filter(c => c.url.endsWith('/api/quick-post-start')).at(-1).body);
  };
  assert.equal(get('quick-price-label').textContent, 'Không kèm giá');
  assert.equal((await start()).priceMode, undefined);
  get('quick-toggle').click();
  assert.deepEqual([get('quick-pop').hidden, get('quick-main').hidden, get('add-pop').hidden], [false, false, true]);
  get('quick-price').value = 'masked'; get('quick-price').dispatchEvent(new w.Event('change'));
  assert.equal(get('quick-pop').hidden, false, 'đổi xong bảng vẫn mở để chỉnh tiếp');
  assert.equal(get('quick-price-label').textContent, 'Giá xxx');
  assert.equal((await start()).priceMode, 'masked');
  assert.equal(w.localStorage.getItem('xeko-deal-quick-price'), 'masked');
  dom.window.close();
});

test('kiểu nội dung Đăng nhanh: mặc định ngắn gọn, chọn xong được gửi đi, nhớ lại và là kiểu mặc định khi Viết bài', async () => {
  const { dom, w, calls, get } = await fixture();
  const start = async () => {
    get('quick-post').click();
    await tick();
    return JSON.parse(calls.filter(c => c.url.endsWith('/api/quick-post-start')).at(-1).body);
  };
  assert.equal(get('quick-style-label').textContent, 'Ngắn gọn');
  assert.equal((await start()).style, 'short');
  get('quick-toggle').click();
  get('quick-style').value = 'detailed'; get('quick-style').dispatchEvent(new w.Event('change'));
  assert.equal(get('quick-style-label').textContent, 'Chi tiết');
  assert.equal((await start()).style, 'detailed');
  assert.equal(w.localStorage.getItem('xeko-deal-quick-style'), 'detailed');
  assert.equal(get('ai-style').value, 'detailed');
  assert.equal(w.dealDefaultStyle(), 'detailed');
  dom.window.close();
});

test('bảng Đăng nhanh: nút trong bảng đăng luôn, bấm ra ngoài thì đóng, Esc lùi từng bước', async () => {
  const { dom, w, calls, get } = await fixture();
  const starts = () => calls.filter(c => c.url.endsWith('/api/quick-post-start')).length;
  assert.equal(get('quick-go-label').textContent, 'Đăng nhanh lên 1 nơi');
  w.document.body.click();
  assert.equal(get('quick-pop').hidden, true);
  get('quick-toggle').click();
  assert.equal(starts(), 0, 'mở bảng thì chưa đăng');
  get('quick-places').click();
  const esc = () => get('dest').dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape' }));
  esc();
  assert.deepEqual([get('quick-pop').hidden, get('quick-main').hidden], [false, false]);
  esc();
  assert.equal(get('quick-pop').hidden, true);
  get('quick-toggle').click();
  get('quick-go').click();
  await tick();
  assert.equal(starts(), 1);
  assert.equal(get('quick-pop').hidden, true);
  dom.window.close();
});

test('dòng tiến trình Đăng nhanh: hiện ngay khi bấm, cập nhật bước, báo lỗi quét và ẩn được', async () => {
  const pollResult = successJob({ status: 'running', stage: 'tải ảnh 2/5', url: 'https://www.macys.com/shop/product/versace-3-piece-set?ID=1' });
  const { dom, get } = await fixture({ pollResult });
  const jobs = get('quick-jobs');
  get('quick-post').click();
  await tick();
  assert.equal(jobs.children.length, 1);
  assert.match(jobs.textContent, /Đang đăng nhanh/);
  assert.equal(get('status').textContent, '');
  await new Promise(resolve => setTimeout(resolve, 1700));
  assert.match(jobs.textContent, /Đang tải ảnh 2\/5versace 3 piece set/);
  jobs.querySelector('.deal-quick-job-close').click();
  assert.equal(jobs.children[0].hidden, true);
  Object.assign(pollResult, { status: 'error', error: 'Trang chặn truy cập' });
  await new Promise(resolve => setTimeout(resolve, 3100));
  assert.equal(jobs.children[0].hidden, false, 'có lỗi thì hiện lại dù đã ẩn');
  assert.match(jobs.textContent, /Không đăng được.*Trang chặn truy cập/);
  jobs.querySelector('.deal-quick-job-more').click();
  assert.equal(dom.window.document.querySelector('[data-deal-tab="history"]').getAttribute('aria-current'), 'page');
  dom.window.close();
});

test('Đăng nhanh: chọn Brand + Loại khách khi kèm giá, hiện tỷ giá của link, gửi đi và nhớ lại', async () => {
  const { dom, w, calls, get } = await fixture({
    brands: [{ brand: 'checkout', name: 'Checkout' }, { brand: 'shipus', name: 'ShipUS' }],
    rate: q => q.get('group') === 'retail' ? { rate: null } : { rate: q.get('brand') === 'checkout' ? 27600 : 27000, source: 'country' },
  });
  const start = async () => {
    get('quick-post').click();
    await tick();
    return JSON.parse(calls.filter(c => c.url.endsWith('/api/quick-post-start')).at(-1).body);
  };
  assert.equal(get('quick-rate').hidden, false, 'ô Tỷ giá, loại khách, brand luôn hiện');
  assert.equal((await start()).rateGroup, undefined, 'không kèm giá thì không gửi');
  get('quick-toggle').click();
  get('quick-price').value = 'exact'; get('quick-price').dispatchEvent(new w.Event('change'));
  await tick();
  assert.equal(get('quick-rate-summary').textContent, 'Tỷ giá 27.000 · CTV · ShipUS');
  assert.equal(get('quick-brand').selectedOptions[0].textContent, 'ShipUS', 'mặc định theo brand của server');
  assert.equal(get('quick-group').querySelector('.active').textContent, 'Khách CTV');
  assert.deepEqual([get('quick-rate-value').textContent, get('quick-rate-source').textContent], ['27.000đ', 'theo ShipUS']);
  get('quick-brand').value = 'checkout'; get('quick-brand').dispatchEvent(new w.Event('change'));
  await tick();
  assert.equal(get('quick-rate-value').textContent, '27.600đ');
  get('quick-group').querySelector('[data-quick-group=retail]').click();
  await tick();
  assert.equal(get('quick-rate-value').textContent, 'Chưa có tỷ giá');
  assert.equal(get('quick-group-label').textContent, 'Khách lẻ');
  const body = await start();
  assert.deepEqual([body.priceMode, body.rateGroup, body.rateBrand], ['exact', 'retail', 'checkout']);
  assert.deepEqual([w.localStorage.getItem('xeko-deal-quick-group'), w.localStorage.getItem('xeko-deal-quick-brand')], ['retail', 'checkout']);
  dom.window.close();
});

test('tab Sản phẩm và Nội dung dùng chung một hàng ô chọn; Viết bài ở tab Sản phẩm gọi AI đúng một lần', async () => {
  const { dom, w, get, calls } = await fixture();
  const holder = () => get('ai-style').closest('[data-deal-view-panel]').dataset.dealViewPanel;
  assert.equal(w.document.querySelectorAll('[data-deal-id=ai-style]').length, 1);
  assert.equal(holder(), 'product');
  get('ai-style').value = 'detailed'; get('ai-style').dispatchEvent(new w.Event('change'));
  const aiCalls = () => calls.filter(c => c.url.endsWith('/api/ai/suggest'));
  assert.equal(aiCalls().length, 0, 'đổi phong cách không tự gọi AI');
  get('view-write').disabled = false;
  get('view-write').click();
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(holder(), 'content');
  assert.deepEqual(aiCalls().map(c => c.body.get('style')), ['detailed']);
  w.document.querySelector('[data-deal-view=product]').click();
  assert.deepEqual([holder(), get('ai-style').value], ['product', 'detailed']);
  dom.window.close();
});
