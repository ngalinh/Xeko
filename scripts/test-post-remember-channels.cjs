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
  let me = 'a@b.c', aiCalls = 0, aiFail = false;
  const lt = { fbGroups: ['g1', 'g2'], fbPages: ['pg'], zaloGroups: ['z1'], zaloAccount: 'za', instagram: ['ig1'] };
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
    if (url.pathname === '/api/ai/suggest') {
      const style = /name="style"\s+(\w+)/.exec(req.postDataBuffer().toString('latin1'))[1], n = ++aiCalls, fail = aiFail;
      await new Promise(done => setTimeout(done, 200));
      return fail ? route.fulfill({ status: 500, json: { error: 'AI bận' } }) : json({ suggestions: [`Bài AI ${style} ${n}`] });
    }
    if (url.pathname === '/api/me') return json({ success: true, email: me, isXekoAdmin: true });
    if (url.pathname === '/api/accounts') return json({ facebook: [{ key: 'lt', name: 'Linh Thảo US' }, { key: 'p2', name: 'Profile 2' }], instagram: [{ key: 'ig1', name: 'tram10230129' }] });
    if (url.pathname === '/api/channels') return json({ fbGroups: [{ key: 'g1', id: '1', name: 'G1', category: 'Test' }, { key: 'g2', id: '2', name: 'G2', category: 'Test' }], fbPages: [{ key: 'pg', id: '9', name: 'Page Mỹ phẩm' }], zaloGroups: [{ key: 'z1', name: 'Test đăng bài' }], profileChannels: { lt } });
    return json({ success: true, profiles: [], accounts: [], channels: [], data: [], rows: [], history: [], stats: {}, total: 0 });
  });
  const page = await context.newPage();
  page.on('pageerror', e => errors.push(e.message));
  const button = text => page.locator('#chatArea button:not([disabled])', { hasText: text }).last();
  const chip = text => page.locator('#chatArea .channel-panel:not(.locked) .channel-item', { hasText: text });
  const shot = async k => { if (shotDir) { await page.waitForTimeout(500); await page.screenshot({ path: path.join(shotDir, `${name}-${k}.png`) }); } };
  const dest = () => page.locator('#composerDest .dest-chip').allTextContents();
  const waitPosts = async n => { for (let i = 0; i < 50 && posts.length < n; i++) await page.waitForTimeout(100); assert.equal(posts.length, n); };
  // App tự mở Dashboard sau khi /api/me xong → chờ khởi động xong rồi mới sang Đăng bài.
  const openPost = async () => {
    await page.locator('.sidebar-item-enter').first().waitFor({ state: 'attached' });
    await page.evaluate(() => switchPage('post'));
  };
  // Mở mới hoàn toàn (như quá 24h): mất lịch sử chat, còn kênh đã nhớ.
  const reopen = async () => { await page.locator('#pageDangBai button[title="Làm mới trang"]').click(); await page.waitForTimeout(300); await page.waitForLoadState('load'); await openPost(); };

  await page.goto('https://xeko.test/');
  await openPost();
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

  // Chỉ chọn FB Page vẫn lên lịch được; Instagram bị khoá khi hẹn giờ.
  await reopen();
  await button('Đổi kênh').click();
  await button('Đổi chế độ').click();
  await button('Lên lịch').click();
  await chip('Page Mỹ phẩm').click();
  assert.equal(await chip('tram10230129').locator('input').isDisabled(), true);
  await shot('4-schedule');
  await button('Tiếp tục').click();
  await page.fill('#msgInput', 'Set <b>quà</b> giá <500k & freeship');
  await page.click('#sendBtn');
  assert.match(await page.locator('#chatArea .msg.user').last().textContent(), /Set <b>quà<\/b> giá <500k & freeship/);
  await button('Đặt lịch').click();
  await waitPosts(6);

  // Đăng ngay có Instagram → lần sau chọn "Lên lịch" thì Instagram bị bỏ ra và có báo.
  await reopen();
  await button('Đổi kênh').click();
  await chip('tram10230129').click();
  await button('Tiếp tục').click();
  await page.waitForTimeout(200);
  await shot('5-dest');
  await page.click('#btnAiSuggest');
  assert.equal(await page.locator('#aiHint').isVisible(), true);
  // AI viết thẳng vào ô nội dung, hoàn tác được; khoá gửi trong lúc viết.
  const msg = () => page.inputValue('#msgInput');
  const style = k => page.locator(`#aiBar .ai-style-chip[data-style="${k}"]`);
  const idle = () => page.locator('#postComposer:not(.ai-busy)').waitFor();
  const addImage = () => page.setInputFiles('#fileInput', { name: 'a.png', mimeType: 'image/png', buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64') });
  await addImage();
  await page.fill('#msgInput', 'Bài tự gõ');
  await page.click('#btnAiSuggest');
  assert.equal(await msg(), 'Bài tự gõ'); // có chữ sẵn → chưa thay
  await style('short').click();
  assert.equal(await page.locator('#sendBtn').isDisabled(), true);
  await idle();
  assert.equal(await msg(), 'Bài AI short 1');
  await style('viral').click();
  await idle();
  assert.equal(await msg(), 'Bài AI viral 2');
  await style('short').click(); // đã viết rồi → lấy lại ngay, không gọi AI
  assert.equal(await msg(), 'Bài AI short 1');
  assert.equal(aiCalls, 2);
  await shot('8-ai');
  for (const text of ['Bài AI viral 2', 'Bài AI short 1', 'Bài tự gõ']) {
    await page.click('#aiUndoBtn');
    assert.equal(await msg(), text);
  }
  assert.equal(await page.locator('#aiUndoBtn').isDisabled(), true);
  // Lỗi AI: giữ nguyên chữ, báo lỗi, gửi lại được.
  aiFail = true;
  await page.click('#aiRetryBtn');
  await idle();
  aiFail = false;
  assert.equal(await msg(), 'Bài tự gõ');
  assert.match(await page.locator('#aiHint').textContent(), /AI bận/);
  assert.equal(await page.locator('#sendBtn').isDisabled(), false);
  // Xoá ảnh giữa chừng: kết quả về muộn không được chèn vào bài.
  await page.click('#aiRetryBtn');
  await page.evaluate(() => clearImages());
  await page.waitForTimeout(500);
  assert.equal(await msg(), 'Bài tự gõ');
  assert.equal(await page.locator('#aiBar').isVisible(), false);
  await page.evaluate(() => { clearImages(); document.getElementById('msgInput').value = ''; });
  await page.click('#btnAiSuggest');
  await shot('6-ai-hint');
  if (viewport.width < 768) {
    assert.equal(await page.locator('#composerDest .dest-chip:visible').count(), 1);
    await page.click('.composer-dest-more');
    assert.equal(await page.locator('#composerDest .dest-chip:visible').count(), 2);
    await shot('7-dest-open');
  }
  await reopen();
  await button('Lên lịch').click();
  await page.locator('#chatArea .msg.bot', { hasText: 'Instagram chưa hẹn giờ được' }).waitFor();
  assert.deepEqual(await dest(), ['Page Mỹ phẩm']);

  // Tin vừa gửi: ảnh nằm một hàng, bài dài gập lại; tải lại trang vẫn còn ảnh.
  await reopen();
  await button('Đúng kênh này').click();
  for (let i = 0; i < 3; i++) await addImage();
  await page.fill('#msgInput', 'Dòng nội dung\n'.repeat(12) + 'Hết');
  await page.click('#sendBtn');
  const sent = page.locator('#chatArea .msg.user:has(.photo-row)').last();
  await sent.locator('img[data-thumb]').nth(2).waitFor();
  assert.equal(new Set(await sent.locator('.photo-item').evaluateAll(els => els.map(e => e.offsetTop))).size, 1);
  const folded = (await sent.boundingBox()).height;
  assert.ok(folded < 190, `tin cao ${folded}px`);
  await sent.locator('.msg-more-btn').click();
  assert.ok((await sent.boundingBox()).height > folded + 100);
  await sent.locator('.msg-more-btn').click();
  await page.waitForTimeout(500);
  await page.reload();
  await openPost();
  const kept = page.locator('#chatArea .msg.user:has(.photo-row)').last().locator('img');
  assert.equal(await kept.count(), 3);
  assert.match(await kept.first().getAttribute('src'), /^data:image\/jpeg/);

  // Người khác đăng nhập cùng trình duyệt: không thấy chat cũ lẫn kênh của người trước.
  await page.waitForTimeout(500);
  me = 'khac@b.c';
  await page.reload();
  await openPost();
  await button('Chọn Profile').waitFor();
  assert.equal(await button('Đúng kênh này').count(), 0);
  assert.equal(await page.locator('#sendBtn').isDisabled(), true);
  assert.deepEqual(errors, []);
  await context.close();
}

(async () => {
  const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
  try {
    await Promise.all([run(browser, 'desktop', { width: 1440, height: 900 }), run(browser, 'mobile', { width: 390, height: 844 })]);
    console.log('PASS: nhớ kênh lần trước, xác nhận trước khi gửi, bỏ kênh đã gỡ, đổi profile, lên lịch, FB Page, Instagram, nhiều người dùng chung máy.');
  } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
