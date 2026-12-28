// Run after npm --prefix server ci: node scripts/test-post-remember-channels.cjs
// Đăng bài: nhớ kênh lần trước, phải xác nhận mới gửi, bỏ kênh đã gỡ. API giả lập hoàn toàn.
const { createRequire } = require('node:module');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { chromium } = createRequire(path.resolve(__dirname, '../server/package.json'))('playwright');
const html = readFileSync(path.resolve(__dirname, '../index.html'), 'utf8');
const shotDir = process.env.POST_SCREENSHOT_DIR;

async function run(browser, name, viewport) {
  const context = await browser.newContext({ viewport, serviceWorkers: 'block', deviceScaleFactor: shotDir ? 2 : 1 });
  const lt = { fbGroups: ['g1', 'g2'], fbPages: [], zaloGroups: ['z1'], zaloAccount: 'za', instagram: ['ig1'] };
  const posts = [], errors = [];
  await context.route('**/*', async route => {
    const req = route.request(), url = new URL(req.url()), json = body => route.fulfill({ json: body });
    if (url.hostname !== 'xeko.test') return route.abort();
    if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html });
    if (!url.pathname.startsWith('/api/')) return route.fulfill({ status: 404, body: '' });
    if (req.method() === 'POST' && ['/api/post', '/api/zalo/post', '/api/schedule'].includes(url.pathname)) {
      posts.push(url.pathname);
      return json({ success: true, processing: true, jobId: 'j' + posts.length });
    }
    if (url.pathname.startsWith('/api/job/')) return json({ status: 'done', result: { success: true } });
    if (url.pathname.startsWith('/api/zalo/status')) return json({ status: 'done', success: true });
    if (url.pathname === '/api/me') return json({ success: true, email: 'a@b.c', isXekoAdmin: true });
    if (url.pathname === '/api/accounts') return json({ facebook: [{ key: 'lt', name: 'Linh Thảo US' }, { key: 'p2', name: 'Profile 2' }], instagram: [{ key: 'ig1', name: 'tram10230129' }] });
    if (url.pathname === '/api/channels') return json({ fbGroups: [{ key: 'g1', id: '1', name: 'G1', category: 'Test' }, { key: 'g2', id: '2', name: 'G2', category: 'Test' }], fbPages: [], zaloGroups: [{ key: 'z1', name: 'Test đăng bài' }], profileChannels: { lt } });
    return json({ success: true, profiles: [], accounts: [], channels: [], data: [], rows: [], history: [], stats: {}, total: 0 });
  });
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(e.message));
  const button = text => page.locator('#chatArea button:not([disabled])', { hasText: text }).last();
  const chip = text => page.locator('#chatArea .channel-panel:not(.locked) .channel-item', { hasText: text });
  const shot = async k => { if (shotDir) { await page.waitForTimeout(500); await page.screenshot({ path: path.join(shotDir, `${name}-${k}.png`) }); } };
  const dest = () => page.locator('#composerDest .dest-chip').allTextContents();
  const waitPosts = async n => { for (let i = 0; i < 50 && posts.length < n; i++) await page.waitForTimeout(100); assert.equal(posts.length, n); };
  // Mở mới hoàn toàn (như quá 24h): mất lịch sử chat, còn kênh đã nhớ.
  const reopen = async () => { await page.locator('#pageDangBai button[title="Làm mới trang"]').click(); await page.waitForTimeout(300); await page.waitForLoadState('load'); await page.evaluate(() => switchPage('post')); };

  await page.goto('https://xeko.test/');
  await page.evaluate(() => switchPage('post'));
  await button('Chọn Profile').click();
  await button('Linh Thảo US').click();
  await button('Đăng ngay').click();
  await chip('FB Profile').click();
  await chip('Test đăng bài').click();
  await button('Tiếp tục').click();
  await page.fill('#msgInput', 'Bài 1');
  await shot('1-compose');
  await page.click('#sendBtn');
  await waitPosts(2);
  // Chờ câu chốt hiện sau bong bóng "Đã nhận bài" rồi mới kiểm tra nội dung.
  await page.locator('#chatArea .msg-row:has(.status-success) + .msg-row.bot').waitFor({ timeout: 15000 });
  assert.equal(await page.locator('#chatArea .chat-link-btn').count(), 1, 'chỉ 1 link kết quả mỗi bài');
  assert.doesNotMatch(await page.locator('#chatArea').textContent(), /\b2 bài/, '1 bài lên 2 nơi không được báo là 2 bài');
  await shot('2-sent');

  await reopen();
  await button('Đúng kênh này').waitFor();
  assert.equal(await page.locator('#sendBtn').isDisabled(), true, 'chưa xác nhận thì chưa gửi được');
  await page.fill('#msgInput', 'Bài 2');
  await page.press('#msgInput', 'Control+Enter');
  await page.waitForTimeout(300);
  assert.equal(posts.length, 2, 'Ctrl+Enter trước khi xác nhận không gửi bài');
  await page.fill('#msgInput', '');
  await reopen();
  await button('Đúng kênh này').waitFor();
  await shot('3-reopen');
  await button('Đúng kênh này').click();
  assert.deepEqual(await dest(), ['FB Profile', 'Test đăng bài']);
  await page.fill('#msgInput', 'Bài 2');
  await page.click('#sendBtn');
  await waitPosts(4);
  assert.deepEqual(posts.slice(2).sort(), ['/api/post', '/api/zalo/post']);

  // Zalo bị gỡ khỏi profile → không còn trong gợi ý, và có báo.
  lt.zaloGroups = [];
  await reopen();
  await button('Đúng kênh này').waitFor();
  assert.equal(await page.locator('#chatArea .sent-note', { hasText: 'Xeko đã bỏ ra' }).count(), 1);
  await button('Đổi kênh').click();
  await chip('FB Profile').waitFor();
  assert.equal(await page.locator('.channel-panel:not(.locked) input:checked').count(), 1);
  await button('Tiếp tục').click();
  assert.deepEqual(await dest(), ['FB Profile']);

  // Profile chưa đăng lần nào → vẫn hỏi kiểu đăng như cũ.
  await page.click('#btnChangeProfile');
  await button('Profile 2').click();
  await button('Đăng ngay').waitFor();
  assert.equal(await page.locator('#sendBtn').isDisabled(), true);

  // Lên lịch bằng kênh đã nhớ không được đăng ngay.
  await reopen();
  await button('Lên lịch').click();
  await page.fill('#msgInput', 'Bài hẹn giờ');
  await page.click('#sendBtn');
  await button('Đặt lịch').click();
  await waitPosts(5);
  assert.equal(posts[4], '/api/schedule');
  assert.deepEqual(errors, []);
  await context.close();
}

(async () => {
  const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
  try {
    await Promise.all([run(browser, 'desktop', { width: 1440, height: 900 }), run(browser, 'mobile', { width: 390, height: 844 })]);
    console.log('PASS: nhớ kênh lần trước, xác nhận trước khi gửi, bỏ kênh đã gỡ, đổi profile, lên lịch.');
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
