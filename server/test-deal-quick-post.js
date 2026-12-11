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
// (claim) và gửi đúng dữ liệu tới từng kênh, và tab "Đang chạy".
function successJob(overrides = {}) {
  return {
    id: 'job-1', url: 'https://shop.example/product', title: 'Áo khoác', status: 'success', stage: 'hoàn tất — sẵn sàng đăng',
    results: { title: 'Áo khoác', message: 'Caption do AI viết', images: ['/api/image/2026-01-01/a.jpg'], category: null },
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
  w.fetch = async (url, opts = {}) => {
    calls.push({ url, opts, body: opts.body });
    if (url.endsWith('/api/accounts')) return reply({ facebook: [{ key: 'chosen', name: 'Chosen' }] });
    if (url.endsWith('/api/channels')) return reply({ profileChannels: { chosen: { fbGroups: [], fbPages: [], zaloGroups: [], instagram: [] } }, fbGroups: [], fbPages: [], zaloGroups: [] });
    if (url.includes('/api/deal-history')) return reply([]);
    if (url.endsWith('/api/quick-post-start')) {
      if (options.startError) return { ok: false, json: async () => ({ error: options.startError }) };
      return reply({ jobId: options.jobId || 'job-1' });
    }
    if (url.includes('/api/quick-post-jobs/') && url.endsWith('/claim')) {
      return reply(options.claimResult !== undefined ? options.claimResult : { ok: true, job: options.job || successJob() });
    }
    if (url.includes('/api/quick-post-jobs/')) {
      return reply(options.pollResult !== undefined ? options.pollResult : (options.job || successJob()));
    }
    if (url.endsWith('/api/quick-post-jobs?limit=30')) {
      return reply(options.jobsList !== undefined ? options.jobsList : [options.job || successJob()]);
    }
    if (url.endsWith('/api/image/2026-01-01/a.jpg')) {
      if (options.imageFetchFails) return { ok: false, status: 404 };
      return { ok: true, blob: async () => new w.Blob(['x'], { type: 'image/jpeg' }) };
    }
    if (url.endsWith('/api/post') || url.endsWith('/api/zalo/post')) {
      if (options.postError) throw new Error(options.postError);
      return reply({ jobId: 'post-job' });
    }
    throw new Error('Unexpected ' + url);
  };
  w.eval(read('product-deal.js'));
  w.eval(read('category-deal.js'));
  await tick();
  const get = id => w.document.querySelector('[data-deal-id="' + id + '"]');
  get('url').value = options.url || 'https://shop.example/product';
  get('post-profile').value = 'chosen';
  get('post-profile').dispatchEvent(new w.Event('change'));
  const boxes = get('post-target-list').querySelectorAll('input');
  for (const box of options.allTargets ? boxes : [boxes[0]]) box.click();
  return { dom, w, calls, get };
}

test('quick post requires link, profile and a destination before calling the start API', async () => {
  const { dom, calls, get } = await fixture();
  get('post-profile').value = '';
  get('quick-post').click();
  await tick();
  assert.equal(calls.filter(c => c.url.endsWith('/api/quick-post-start')).length, 0);
  assert.match(get('error').textContent, /chọn profile/);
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
  assert.match(get('status').textContent, /đang xử lý/);
  dom.window.close();
});

test('a job the browser lost the claim race for (already posting elsewhere) is not posted again', async () => {
  const { dom, calls, get } = await fixture({ job: successJob(), claimResult: { ok: false } });
  get('quick-post').click();
  await tick();
  await new Promise(resolve => setTimeout(resolve, 1700));
  assert.ok(calls.some(c => c.url.endsWith('/api/quick-post-jobs/job-1/claim')));
  assert.equal(calls.filter(c => c.url.endsWith('/api/post')).length, 0);
  dom.window.close();
});

test('the "Đang chạy" tab lists jobs with a status label and shows "Đăng ngay" only for jobs ready to post', async () => {
  const running = { ...successJob({ id: 'job-2', status: 'running', stage: 'tải ảnh 1/3' }) };
  const { dom, get } = await fixture({ jobsList: [successJob(), running] });
  dom.window.document.querySelector('[data-deal-tab="running"]').click();
  await tick();
  const rows = get('running-body').querySelectorAll('tr');
  assert.equal(rows.length, 2);
  assert.match(rows[0].textContent, /sẵn sàng đăng/);
  assert.ok(rows[0].querySelector('[data-claim-job]'));
  assert.match(rows[1].textContent, /tải ảnh 1\/3/);
  assert.equal(rows[1].querySelector('[data-claim-job]'), null);
  dom.window.close();
});

test('clicking "Đăng ngay" in the running tab claims and posts that job, then refreshes the list', async () => {
  const { dom, calls, get } = await fixture({ jobsList: [successJob()], job: successJob() });
  dom.window.document.querySelector('[data-deal-tab="running"]').click();
  await tick();
  get('running-body').querySelector('[data-claim-job]').click();
  await tick(); await tick();
  assert.equal(calls.filter(c => c.url.endsWith('/api/quick-post-jobs/job-1/claim')).length, 1);
  assert.equal(calls.filter(c => c.url.endsWith('/api/post')).length, 1);
  assert.ok(calls.filter(c => c.url.endsWith('/api/quick-post-jobs?limit=30')).length >= 2, 'list reloads after posting');
  dom.window.close();
});
