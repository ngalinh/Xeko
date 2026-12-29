const { safeLaunchPersistentContext } = require('../utils/playwright-launch');
const { closeProfileContext } = require('../utils/profile-context');
const path = require('path');
const fs = require('fs');
const logger = require('../utils/logger');
const { getZaloProxyForAccount } = require('../utils/proxy');
const { randomDelay, humanType, sleep } = require('../utils/delay');
const { getProfileDeviceFingerprint } = require('../utils/device-fingerprint');
const { checkProxy } = require('../utils/proxy-health');
const loginHistory = require('../utils/login-history');

const DEBUG_SCREENSHOT_DIR = '/tmp/salework-debug';

// URL trang quản lý Zalo. Trước đây dùng Salework (zalo.salework.net), nay
// chuyển sang Zalo Basso (self-hosted, giao diện tương tự Salework). Vì giao
// diện tương tự nên GIỮ NGUYÊN toàn bộ logic chọn account / tìm nhóm / gửi tin,
// chỉ đổi domain. Gom URL ở một chỗ để sau này đổi domain chỉ sửa tại đây.
//   - ZALO_LOGIN_URL: trang đăng nhập (mở khi setup tài khoản mới)
//   - ZALO_CHAT_URL : trang chat (mở mỗi lần đăng bài)
const ZALO_LOGIN_URL = 'https://zalo.basso.vn/';
const ZALO_CHAT_URL = 'https://zalo.basso.vn/chat';

function getSaleworkProfile(accountKey) {
  return path.resolve(__dirname, `../../../playwright-data/salework-${accountKey}`);
}

function ensureDebugDir() {
  if (!fs.existsSync(DEBUG_SCREENSHOT_DIR)) {
    fs.mkdirSync(DEBUG_SCREENSHOT_DIR, { recursive: true });
  }
}

async function screenshot(page, label) {
  try {
    ensureDebugDir();
    const filePath = `${DEBUG_SCREENSHOT_DIR}/${Date.now()}-${label}.png`;
    await Promise.race([
      page.screenshot({ path: filePath, fullPage: false }),
      new Promise((_, rej) => setTimeout(() => rej(new Error('screenshot timeout')), 5000)),
    ]);
    logger.info(`[salework] screenshot: ${filePath}`);
  } catch {}
}

// Phát hiện trang ĐĂNG NHẬP của ZaloCRM (zalo.basso.vn/login). Khi session hết
// hạn, mở /chat sẽ bị đẩy về trang login — có ô nhập Mật khẩu + nút "Đăng nhập".
// Lúc này KHÔNG báo "không chọn được tài khoản" (gây hiểu nhầm) mà báo rõ cần
// admin đăng nhập lại tài khoản.
async function isOnLoginPage(page) {
  try {
    if (/\/login(\b|\/|$)/.test(page.url())) return true;
    return await page.evaluate(() => {
      const hasPassword = !!document.querySelector('input[type="password"]');
      const hasLoginBtn = Array.from(document.querySelectorAll('button'))
        .some(b => /đăng nhập/i.test(b.textContent || ''));
      return hasPassword && hasLoginBtn;
    });
  } catch {
    return false;
  }
}

// ============================================================================
// TỰ ĐỘNG ĐĂNG NHẬP LẠI ZaloCRM (zalo.basso.vn) khi session hết hạn (~7 ngày).
// ----------------------------------------------------------------------------
// Trước đây session hết hạn → ném lỗi, admin phải MỞ TAY trình duyệt gõ lại
// username/password mỗi 7 ngày. Nay nếu đã CẤU HÌNH SẴN thông tin đăng nhập
// ZaloCRM thì tự điền form và bấm "Đăng nhập", khỏi cần thao tác tay.
//
// Nguồn thông tin đăng nhập (ưu tiên từ trên xuống):
//   1. Ghi đè theo từng tài khoản trong config/zalo-accounts.json:
//        { "key": "...", "crmUsername": "...", "crmPassword": "..." }
//   2. Biến môi trường dùng chung cho MỌI tài khoản (1 CRM login quản nhiều Zalo):
//        BASSO_ZALO_USERNAME / BASSO_ZALO_PASSWORD
// Không có thông tin nào → trả null → GIỮ hành vi cũ (báo admin đăng nhập tay).
// ============================================================================

const ZALO_ACCOUNTS_FILE = path.resolve(__dirname, '../../config/zalo-accounts.json');

function getCrmCredentials(accountKey) {
  let username = process.env.BASSO_ZALO_USERNAME || '';
  let password = process.env.BASSO_ZALO_PASSWORD || '';
  try {
    if (fs.existsSync(ZALO_ACCOUNTS_FILE)) {
      const accounts = JSON.parse(fs.readFileSync(ZALO_ACCOUNTS_FILE, 'utf8'));
      const acct = Array.isArray(accounts) ? accounts.find(a => a.key === accountKey) : null;
      if (acct) {
        if (acct.crmUsername) username = acct.crmUsername;
        if (acct.crmPassword) password = acct.crmPassword;
      }
    }
  } catch (e) {
    logger.warn(`[basso][login] Đọc zalo-accounts.json lỗi: ${e.message}`);
  }
  if (!username || !password) return null;
  return { username, password };
}

// Điền form đăng nhập ZaloCRM và bấm "Đăng nhập". Trả true nếu đã RỜI khỏi trang
// login (đăng nhập thành công), false nếu vẫn kẹt (sai mật khẩu / OTP / captcha).
// DOM login của basso có thể là email/username/sđt → thử nhiều selector cho ô
// tài khoản; ô mật khẩu luôn là input[type="password"].
async function performCrmLogin(page, creds) {
  const userSelectors = [
    'input[name="username"]', 'input[name="email"]', 'input[name="account"]',
    'input[name="phone"]', 'input[type="email"]', 'input[autocomplete="username"]',
    'input[placeholder*="ài khoản"]', 'input[placeholder*="mail"]',
    'input[placeholder*="iện thoại"]', 'input[placeholder*="ăng nhập"]',
  ];
  let filledUser = false;
  for (const sel of userSelectors) {
    const loc = page.locator(sel).first();
    if (!(await loc.count().catch(() => 0))) continue;
    try {
      await loc.fill(creds.username, { timeout: 3000 });
      filledUser = true;
      logger.info(`[basso][login] Điền tài khoản bằng: ${sel}`);
      break;
    } catch {}
  }
  if (!filledUser) {
    // Dự phòng: ô nhập text ĐẦU TIÊN không phải password/hidden/checkbox.
    const loc = page.locator(
      'input:not([type="password"]):not([type="hidden"]):not([type="checkbox"]):not([type="radio"])'
    ).first();
    if (await loc.count().catch(() => 0)) {
      try { await loc.fill(creds.username, { timeout: 3000 }); filledUser = true; } catch {}
    }
  }
  if (!filledUser) {
    logger.error('[basso][login] Không tìm thấy ô nhập tài khoản trên trang đăng nhập');
    return false;
  }

  const passLoc = page.locator('input[type="password"]').first();
  try {
    await passLoc.fill(creds.password, { timeout: 3000 });
  } catch (e) {
    logger.error(`[basso][login] Không điền được mật khẩu: ${e.message}`);
    return false;
  }

  // Bấm nút "Đăng nhập"; không thấy nút thì Enter dự phòng.
  const btn = page.locator('button:has-text("Đăng nhập"), button:has-text("đăng nhập")').first();
  try {
    if (await btn.count().catch(() => 0)) {
      await btn.click({ timeout: 4000 });
    } else {
      await passLoc.press('Enter');
    }
  } catch (e) {
    logger.warn(`[basso][login] Click nút đăng nhập lỗi (${e.message}) — thử Enter`);
    try { await passLoc.press('Enter'); } catch {}
  }

  // Chờ ô mật khẩu biến mất = đã rời trang login (tối đa ~15s cho login + redirect).
  await page.waitForFunction(
    () => !document.querySelector('input[type="password"]'),
    { timeout: 15000 }
  ).catch(() => {});
  await sleep(1500);
  return !(await isOnLoginPage(page));
}

// Nếu đang ở trang đăng nhập ZaloCRM, thử TỰ đăng nhập lại rồi quay về trang chat.
// Ném lỗi rõ ràng nếu chưa cấu hình thông tin đăng nhập, hoặc tự đăng nhập thất
// bại (sai mật khẩu / OTP / captcha) — để caller báo admin xử lý tay.
async function ensureLoggedIn(page, accountKey, zaloAccountName) {
  if (!(await isOnLoginPage(page))) return;

  const creds = getCrmCredentials(accountKey);
  if (!creds) {
    loginHistory.addEntry(accountKey, zaloAccountName, 'session_expired',
      'Session ZaloCRM hết hạn — chưa cấu hình tự đăng nhập');
    throw new Error(
      `Phiên đăng nhập ZaloCRM của tài khoản "${zaloAccountName}" đã hết hạn và CHƯA cấu hình tự đăng nhập. ` +
      `Đặt BASSO_ZALO_USERNAME/BASSO_ZALO_PASSWORD (hoặc crmUsername/crmPassword trong config/zalo-accounts.json) ` +
      `để tự đăng nhập lại, hoặc mở ZaloCRM đăng nhập tay.`
    );
  }

  logger.info(`[basso][login] Session "${zaloAccountName}" hết hạn — thử tự đăng nhập lại...`);
  await screenshot(page, '01b-login-page');
  const ok = await performCrmLogin(page, creds);
  if (!ok) {
    await screenshot(page, '01c-login-failed');
    loginHistory.addEntry(accountKey, zaloAccountName, 'session_expired',
      'Tự đăng nhập ZaloCRM thất bại (sai mật khẩu / OTP / captcha)');
    throw new Error(
      `Tự đăng nhập ZaloCRM cho "${zaloAccountName}" thất bại (sai mật khẩu, hoặc bị hỏi OTP/captcha). ` +
      `Cần admin đăng nhập tay trên ZaloCRM.`
    );
  }

  logger.info(`[basso][login] ✓ Đã tự đăng nhập lại ZaloCRM cho "${zaloAccountName}"`);
  loginHistory.addEntry(accountKey, zaloAccountName, 'login', 'Tự đăng nhập lại ZaloCRM thành công');

  // Về lại trang chat để tiếp tục quy trình đăng.
  await page.goto(ZALO_CHAT_URL, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
  await waitForChatReady(page);
  await sleep(1000);
  if (await isOnLoginPage(page)) {
    throw new Error(
      `Đã tự đăng nhập ZaloCRM nhưng vẫn bị đẩy về trang login cho "${zaloAccountName}" — cần admin kiểm tra tay.`
    );
  }
}

// ============================================================================
// CHỌN TÀI KHOẢN ZALO trên zalo.basso.vn (giao diện Vuetify)
// ----------------------------------------------------------------------------
// KHÁC HẲN Salework (vốn dùng Element UI tag-select). Ở basso, nút "Tất cả Zalo"
// (span.acc-btn-text) mở ra một dropdown .v-list; mỗi tài khoản là 1 .v-list-item:
//     .v-list-item
//        .v-list-item-title                     → tên tài khoản
//        .v-list-item__append > span.acc-tick   → ô tick; THÊM class "on" khi ĐANG chọn
// Dòng đầu "Tất cả Zalo" KHÔNG có .acc-tick (chọn = hiện hội thoại của mọi tài khoản).
//
// Đây là multi-select (lọc hội thoại theo tài khoản). Để đăng đúng 1 tài khoản:
//   1. Mở dropdown.
//   2. Bỏ tick mọi tài khoản đang "on" KHÁC tài khoản cần đăng (profile nhớ lần trước).
//   3. Tick đúng tài khoản cần đăng.
//   4. READ-BACK: CHỈ tài khoản đó "on", không dòng nào khác → sai thì HUỶ (return
//      false) để KHÔNG đăng nhầm tài khoản.
// ============================================================================

// Chuẩn hoá tên để so khớp: NFC, gộp khoảng trắng (tên "Basso  Order Hàng Mỹ" có
// 2 dấu cách trong DOM), bỏ đầu/cuối, lowercase.
const ACC_NORM = s => (s || '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase();

// Dropdown danh sách tài khoản đang hiển thị chưa? (chỉ v-list của dropdown này
// mới có .acc-tick — danh sách hội thoại không có → không bị nhầm).
async function accountListVisible(page) {
  return page.locator('.acc-pick-menu .v-list:visible').first().isVisible().catch(() => false);
}

// Mở dropdown chọn tài khoản. Nút mở hiển thị nhãn span.acc-btn-text ("Tất cả
// Zalo" hoặc tên tài khoản đã chọn lần trước). Click chính nó / ancestor; tự kiểm
// tra list đã hiện chưa, thử vài selector phòng khi DOM đổi. False nếu không mở được.
async function openAccountDropdown(page) {
  if (await accountListVisible(page)) return true;
  const tries = ['.chat-panel-left .acc-btn'];
  for (const sel of tries) {
    const loc = page.locator(sel).first();
    if (!(await loc.count().catch(() => 0))) continue;
    try { await loc.click({ timeout: 3000, force: true }); } catch { continue; }
    // Chờ list tài khoản hiện (thay sleep cứng) — render sớm thì đi tiếp ngay.
    await page.locator('.acc-pick-menu .v-list:visible').first()
      .waitFor({ state: 'visible', timeout: 3000 }).catch(() => {});
    if (await accountListVisible(page)) {
      logger.info(`[basso] Mở dropdown tài khoản bằng: ${sel}`);
      return true;
    }
  }
  return accountListVisible(page);
}

// Đọc trạng thái các dòng tài khoản trong dropdown, đồng thời ĐÁNH SỐ mỗi dòng
// (data-xeko-idx) để click lại bằng locator. Bỏ qua dòng "Tất cả Zalo" (không có
// .acc-tick). PHẢI đọc lại trước mỗi lần click vì Vue re-render xoá data-xeko-idx.
async function readAccountRows(page) {
  return page.evaluate(() => {
    const norm = s => (s || '').normalize('NFC').replace(/\s+/g, ' ').trim();
    const rows = [];
    Array.from(document.querySelectorAll('.acc-pick-menu .v-list-item')).forEach((el, i) => {
      const rect = el.getBoundingClientRect();
      if (!rect.width || !rect.height) return;
      el.setAttribute('data-xeko-idx', String(i));
      const tick = el.querySelector('.acc-tick');
      if (!tick) return;                       // dòng "Tất cả Zalo" — bỏ qua
      const titleEl = el.querySelector('.v-list-item-title');
      rows.push({
        idx: i,
        title: titleEl ? norm(titleEl.textContent) : '',
        on: tick.classList.contains('on'),
      });
    });
    return rows;
  });
}

async function clickAccountRowByIdx(page, idx) {
  const loc = page.locator(`.acc-pick-menu .v-list-item[data-xeko-idx="${idx}"]`).first();
  try { await loc.scrollIntoViewIfNeeded({ timeout: 2000 }); } catch {}
  await loc.click({ timeout: 4000 });
  await sleep(500);
}

async function selectZaloAccount(page, accountName) {
  logger.info(`[basso] Chọn tài khoản: ${accountName}`);
  const want = ACC_NORM(accountName);
  if (!want) return false;
  const closeSearch = page.locator('.chat-panel-left').getByRole('button', { name: 'Đóng', exact: true });
  if (await closeSearch.isVisible().catch(() => false)) await closeSearch.click();

  if (!(await openAccountDropdown(page))) {
    logger.error('[basso] Không mở được dropdown chọn tài khoản');
    return false;
  }
  // Chờ có ít nhất 1 dòng tài khoản render thay vì sleep cứng (vòng lặp bên dưới
  // vẫn tự đọc lại nhiều lần nếu list còn dựng dở).
  await page.locator('.acc-pick-menu .v-list-item:visible').first()
    .waitFor({ state: 'visible', timeout: 4000 }).catch(() => {});

  // Hội tụ về trạng thái mong muốn: mỗi vòng sửa ĐÚNG 1 việc rồi đọc lại (vì click
  // làm Vue re-render → phải re-mark data-xeko-idx). Tối đa 8 vòng cho an toàn.
  for (let pass = 0; pass < 8; pass++) {
    const rows = await readAccountRows(page);
    if (rows.filter(r => ACC_NORM(r.title) === want).length > 1) return false;
    const target = rows.find(r => ACC_NORM(r.title) === want);
    if (!target) {
      // Có thể list chưa render xong ở vòng đầu — chờ rồi thử lại vài lần.
      if (pass < 2) { await sleep(700); continue; }
      logger.error(`[basso] Không thấy tài khoản "${accountName}" trong danh sách. Có: ${JSON.stringify(rows.map(r => r.title))}`);
      return false;
    }
    // Select the target first so toggling off the old account never selects all.
    if (!target.on) {
      logger.info(`[basso] Tick tài khoản: "${target.title}"`);
      await clickAccountRowByIdx(page, target.idx);
      continue;
    }
    const wrongOn = rows.find(r => r.on && r.idx !== target.idx);
    if (wrongOn) {                               // còn tài khoản KHÁC đang chọn → bỏ tick
      logger.info(`[basso] Bỏ tick tài khoản thừa: "${wrongOn.title}"`);
      await clickAccountRowByIdx(page, wrongOn.idx);
      continue;
    }
    break;                                       // target "on" + không thừa → xong
  }

  // READ-BACK xác minh: CHỈ đúng 1 tài khoản "on" và đó là tài khoản cần đăng.
  const onRows = (await readAccountRows(page)).filter(r => r.on).map(r => r.title);
  const ok = onRows.length === 1 && ACC_NORM(onRows[0]) === want;

  // Đóng dropdown để bước tìm nhóm đọc đúng danh sách hội thoại đã lọc.
  await page.keyboard.press('Escape').catch(() => {});
  if (await accountListVisible(page)) {
    await page.locator('.acc-btn-text').first().click({ timeout: 3000 }).catch(() => {});
  }
  // Chờ dropdown ĐÓNG hẳn (list biến mất) thay vì sleep cứng — để bước tìm nhóm
  // không bị overlay dropdown che, đọc đúng danh sách hội thoại đã lọc.
  await page.locator('.acc-pick-menu .v-list:visible').first()
    .waitFor({ state: 'hidden', timeout: 4000 }).catch(() => {});

  if (ok && !(await accountListVisible(page))) {
    logger.info(`[basso] ✓ Xác minh đã chọn đúng tài khoản: ${accountName}`);
    return true;
  }
  logger.error(`[basso] ✗ Không chọn đúng tài khoản "${accountName}" — đang "on": ${JSON.stringify(onRows)}`);
  return false;
}

// Chờ SPA chat dựng xong giao diện sau khi goto: nút chọn tài khoản HOẶC ô tìm
// kiếm hiện ra = trang chat đã render; ô mật khẩu hiện ra = bị đẩy về trang đăng
// nhập (để bước isOnLoginPage phía sau xử lý, không phải chờ vô ích hết timeout).
// Thay cho sleep cố định — proxy chậm thì chờ lâu hơn, nhanh thì đi tiếp ngay.
async function waitForChatReady(page, timeout = 20000) {
  try {
    await page.locator(
      '.acc-btn-text, .acc-btn, [class*="acc-btn"], ' +
      'input[placeholder*="Tìm kiếm"], input[placeholder*="tìm kiếm"], input[placeholder*="Search"], ' +
      'input[type="password"]'
    ).first().waitFor({ state: 'visible', timeout });
    return true;
  } catch {
    return false;
  }
}

const { findExactGroupRow, readConversationTarget, assertConversationTarget,
  selectGroupFilter, isGroupSearchResponse, verifySearchResults } = require('./zalo-target');

async function searchAndClickGroup(page, groupName, accountName) {
  logger.info(`[salework] Tìm nhóm: ${groupName}`);
  await selectGroupFilter(page);
  logger.info('[basso][target] Đã chọn loại Nhóm');

  const searchInput = await page.$('input[placeholder*="Tìm kiếm"], input[placeholder*="tìm kiếm"], input[placeholder*="Search"]');
  if (!searchInput) return false;
  if (searchInput) {
    await searchInput.fill('');
    const [response] = await Promise.all([
      page.waitForResponse(r => isGroupSearchResponse(r, groupName), { timeout: 20000 }),
      searchInput.fill(groupName),
    ]);
    if (!response.ok()) throw new Error(`Tải danh sách nhóm thất bại: HTTP ${response.status()}`);
    const conversationId = verifySearchResults(await response.json(),
      new URL(response.url()).searchParams.get('accountId'), { groupName, accountName });
    logger.info(`[basso][target] Tìm kiếm đã tải xong: account="${accountName}", group="${groupName}", conversation=${conversationId}`);
  }

  await screenshot(page, '03-search-filled');

  // Mark one exact sidebar match; never click a substring match or chat history.
  const findRect = () => page.evaluate(findExactGroupRow, groupName);

  // Poll tối đa ~10s cho hàng nhóm xuất hiện: kết quả tìm kiếm có thể render
  // trễ (proxy/mạng chậm) — thay vì đọc DOM đúng 1 lần rồi báo "không tìm thấy"
  // oan, thử lại từng nhịp tới khi hàng hiện rồi mới click.
  let rect = null;
  for (let i = 0; i < 10 && !rect; i++) {
    const match = await findRect();
    if (match.count > 1) throw new Error(`Có nhiều hội thoại trùng tên "${groupName}". Đã dừng để tránh chọn nhầm.`);
    rect = match.count === 1 ? match : null;
    if (!rect) await sleep(1000);
  }

  await screenshot(page, '03b-before-click');

  if (rect) {
    logger.info(`[salework] Chọn nhóm khớp chính xác: ${groupName}`);
    await page.locator('[data-xeko-group-target="true"]').click({ timeout: 4000 });
    // Chờ hội thoại mở THẬT (ô soạn hiện) thay vì sleep cứng — click xong Vue cần
    // dựng khung chat; proxy chậm thì chờ đủ, nhanh thì đi tiếp ngay. Không hiện
    // cũng không sao: ensureComposerReady ở caller sẽ reload + mở lại group.
    await page.locator('textarea.msg-textarea, textarea[placeholder*="Nhập tin nhắn"]')
      .first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
    await screenshot(page, '03c-after-click');
    // KHÔNG để timeout ở đây ném lỗi thô: Basso đôi khi render chậm hơn 15s (đã gặp
    // thật — "page.waitForFunction: Timeout 15000ms exceeded" 2 lần liên tiếp rồi lần
    // 3 xác minh xong trong <1s). Trả false (giống case "không tìm thấy") để caller
    // dùng chung cơ chế reload + thử lại đã có sẵn, thay vì bắt người dùng tự đăng lại
    // bằng tay. Điều kiện xác minh trong readConversationTarget GIỮ NGUYÊN, không nới.
    const verified = await page.waitForFunction(readConversationTarget, { groupName, accountName }, { timeout: 15000 })
      .then(() => true).catch(() => false);
    if (!verified) {
      logger.warn(`[salework] Chưa xác minh được hội thoại "${groupName}" sau 15s (Basso render chậm)`);
      return false;
    }
    await assertConversationTarget(page, { groupName, accountName });
    logger.info(`[basso][target] Đã xác minh hội thoại: account="${accountName}", group="${groupName}"`);
    return true;
  }

  logger.error(`[salework] Không tìm thấy element cho: ${groupName}`);
  return false;
}

// Bấm nút Gửi (.send-btn) — Playwright tự chờ tới khi hết disabled (nút bật khi
// ô soạn có nội dung/ảnh). Chọn fallback TRƯỚC click; không click lần nữa khi
// Playwright báo lỗi vì sự kiện click có thể đã tới CRM.
async function clickSend(page, verifyTarget) {
  await randomDelay(500, 1000);
  for (const sel of ['button.send-btn', 'button:has-text("Gửi")', 'button:has-text("Send")']) {
    const btn = page.locator(sel).first();
    if (!(await btn.count())) continue;
    await verifyTarget();
    try {
      await btn.click({ timeout: 8000 });
    } catch (e) {
      const err = new Error(`Chưa xác nhận được thao tác Gửi: ${e.message}. Có thể tin đã được gửi; kiểm tra nhóm trước khi đăng lại.`);
      err.deliveryUnknown = true;
      throw err;
    }
    logger.info(`[basso] Click nút Gửi (${sel})`);
    await randomDelay(1500, 2400);
    return true;
  }
  return false;
}

// Chờ Ô SOẠN TIN (textarea) hiện = hội thoại group đã mở & trang chat đã render.
// Trả false (không throw) để caller tự quyết định reload/retry. Trang basso load
// chậm qua proxy yếu thì textarea chưa kịp render — đây là tín hiệu tin cậy nhất
// (tin cậy hơn nút Gửi vốn hay bật sẵn) để biết có chỗ đính ảnh/nhập text chưa.
async function ensureComposerReady(page, timeout = 15000) {
  try {
    await page.locator('textarea.msg-textarea, textarea[placeholder*="Nhập tin nhắn"]')
      .first().waitFor({ state: 'visible', timeout });
    return true;
  } catch {
    return false;
  }
}

// Zalo (qua basso CRM) hiển thị INLINE dạng bong bóng ảnh với JPEG/PNG chuẩn, nhưng
// các định dạng khác (webp/heic/heif/bmp/gif) hoặc ảnh QUÁ LỚN thường bị gửi thành
// FILE ĐÍNH KÈM thay vì ảnh — đúng hiện tượng "hình cuối gửi vào Zalo chuyển thành
// file" khi trong bộ ảnh lẫn 1 tấm khác định dạng/khổ (vd 1 ảnh webp giữa các ảnh jpg).
// CHUẨN HOÁ tất cả ảnh về JPEG baseline + giới hạn cạnh dài ≤ MAX_EDGE TRƯỚC khi đính,
// để Zalo đối xử đồng nhất = luôn là ảnh. Dùng chính Chromium (đã có sẵn) để decode +
// canvas re-encode → KHÔNG cần thư viện ngoài (sharp/jimp). Ảnh nào Chromium không đọc
// được (vd HEIC) hoặc lỗi thì GIỮ NGUYÊN file gốc — thà gửi nguyên còn hơn rớt hình.
const ZALO_IMG_MAX_EDGE = 2048;      // px — cạnh dài tối đa (tránh Zalo hạ ảnh lớn thành file)
const ZALO_IMG_JPEG_QUALITY = 0.92;  // chất lượng JPEG khi re-encode

// Trả về mảng đường dẫn MỚI cùng độ dài với imagePaths. Với mỗi ảnh chuẩn hoá được,
// ghi 1 file .zalo.jpg cạnh file gốc và trả về đường dẫn đó; ảnh không chuẩn hoá được
// giữ nguyên đường dẫn gốc. Đường dẫn .zalo.jpg mới nằm cùng thư mục job → caller nên
// dọn (được liệt kê để xoá trong _postToZaloGroupImpl).
async function normalizeImagesForZalo(page, imagePaths) {
  if (!imagePaths || imagePaths.length === 0) return imagePaths;
  // Decode on the existing chat page using detached Image/canvas objects.
  // Do not open/navigate a tab or change the chat DOM, draft, or focus.
  const out = [];
  for (const src of imagePaths) {
    try {
      const ext = path.extname(src).toLowerCase();
      const mime = ext === '.png' ? 'image/png' : ext === '.gif' ? 'image/gif'
                 : ext === '.webp' ? 'image/webp' : ext === '.bmp' ? 'image/bmp'
                 : (ext === '.heic' || ext === '.heif') ? 'image/heic' : 'image/jpeg';
      const b64 = fs.readFileSync(src).toString('base64');
      const jpegB64 = await page.evaluate(async ({ dataUrl, maxEdge, quality }) => {
        const img = new Image();
        const loaded = await new Promise((resolve) => {
          img.onload = () => resolve(true);
          img.onerror = () => resolve(false);
          img.src = dataUrl;
        });
        if (!loaded || !img.naturalWidth || !img.naturalHeight) return null;
        let w = img.naturalWidth, h = img.naturalHeight;
        const scale = Math.min(1, maxEdge / Math.max(w, h));
        w = Math.max(1, Math.round(w * scale));
        h = Math.max(1, Math.round(h * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w; canvas.height = h;
        const ctx = canvas.getContext('2d');
        // Nền trắng cho ảnh có alpha (PNG/webp trong suốt) khỏi thành nền đen khi sang JPEG.
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        try {
          const url = canvas.toDataURL('image/jpeg', quality);
          const comma = url.indexOf(',');
          return comma >= 0 ? url.slice(comma + 1) : null;
        } catch { return null; } // canvas tainted (không xảy ra với data: URL cùng gốc)
      }, { dataUrl: `data:${mime};base64,${b64}`, maxEdge: ZALO_IMG_MAX_EDGE, quality: ZALO_IMG_JPEG_QUALITY });

      if (!jpegB64) {
        logger.warn(`[salework][img] Không chuẩn hoá được ${path.basename(src)} (Chromium không decode được — vd HEIC) — giữ file gốc`);
        out.push(src);
        continue;
      }
      const dest = src.replace(/\.[^.]+$/, '') + '.zalo.jpg';
      fs.writeFileSync(dest, Buffer.from(jpegB64, 'base64'));
      out.push(dest);
    } catch (e) {
      logger.warn(`[salework][img] Lỗi chuẩn hoá ${path.basename(src)}: ${e.message} — giữ file gốc`);
      out.push(src);
    }
  }
  const changed = out.filter((p, i) => p !== imagePaths[i]).length;
  logger.info(`[salework][img] Chuẩn hoá ${changed}/${imagePaths.length} ảnh về JPEG (cạnh dài ≤ ${ZALO_IMG_MAX_EDGE}px) cho Zalo`);
  return out;
}

// Đính ảnh vào ô soạn tin. CÁCH CHÍNH (TRUSTED): đặt file thẳng vào input[type=file]
// sẵn có / nút .ic-violet → menu "Hình ảnh" → filechooser — ổn định khi đăng lặp
// nhiều group. DỰ PHÒNG: DÁN (paste) ảnh từ clipboard giả lập (untrusted, Zalo hay
// bỏ qua). Thử tối đa 2 vòng + xác minh ảnh đã vào thật. Trả true nếu đính được.
async function attachImages(page, imagePaths) {
  // Count unique image sources, never preview wrappers or nested thumbnail nodes.
  // Detached local previews are supported; historical HTTP images are excluded.
  const expected = imagePaths.length;
  // Lần mở đầu (trình duyệt lạnh) khung chat còn lazy-load ảnh lịch sử. Chụp baseline
  // giữa lúc đó thì ảnh lịch sử tải SAU baseline bị tưởng là ảnh vừa đính → báo "đã
  // đính đủ" dù ô soạn trống, rồi bấm Gửi trên ô soạn rỗng. Chờ khung chat lắng trước.
  await _waitThreadSettled(page);
  const baseline = await _imageThreadState(page);
  let maxSeen = 0;
  const imageAttached = async (need, timeout = 20000) => {
    for (let elapsed = 0; elapsed < timeout; elapsed += 500) {
      const state = await _imageThreadState(page).catch(() => null);
      const seen = state ? _newDraftImageSources(baseline, state).length : 0;
      maxSeen = Math.max(maxSeen, seen);
      if (seen >= need) return true;
      await sleep(500);
    }
    return false;
  };

  // CÁCH TRUSTED 1: input[type=file] sẵn có — ưu tiên input nhận ảnh (accept image)
  // nằm trong khu soạn tin; input đầu tiên trên trang có thể là input khác (avatar,
  // file tài liệu...) nên trước đây đưa ảnh vào nhầm chỗ → ảnh không vào ô soạn.
  let attachmentAttempted = false;
  let inputSetFailed = false;
  const viaFileInput = async () => {
    const inputs = await page.$$('input[type="file"]');
    if (!inputs.length) return false;
    const scored = [];
    for (const input of inputs) {
      let score = 0;
      try { score = await input.evaluate((el) => {
        let sc = 0;
        const accept = (el.getAttribute('accept') || '').toLowerCase();
        if (/image|\.jpe?g|\.png/.test(accept)) sc += 2;
        if (/video|pdf|\.doc|\*\/\*/.test(accept) && !/image/.test(accept)) sc -= 2;
        if (el.multiple) sc += 1;
        const ta = document.querySelector('textarea.msg-textarea') || document.querySelector('textarea');
        let root = ta;
        for (let i = 0; root && i < 8 && root.parentElement; i++) {
          root = root.parentElement;
          if (root.querySelector('button.send-btn')) break;
        }
        if (root && root.contains(el)) sc += 3;
        return sc;
      }); } catch { score = 0; }
      scored.push({ input, score });
    }
    scored.sort((a, b) => b.score - a.score);
    logger.info(`[basso] ${inputs.length} input[type=file], điểm: ${scored.map(x => x.score).join(',')}`);
    try {
      attachmentAttempted = true;
      await scored[0].input.setInputFiles(imagePaths);
      // Chờ xác minh đủ ảnh. Không đưa cùng bộ file vào input khác nếu đã thấy
      // preview (dù chưa đủ) vì lượt này có thể vẫn đang xử lý.
      return await imageAttached(expected, 20000);
    } catch (e) {
      // setInputFiles lỗi giữa chừng: CRM có thể đã nhận file → không đính lại.
      inputSetFailed = true;
      logger.warn(`[basso] Đính ảnh chưa xác nhận: ${e.message}`);
      return false;
    }
  };

  // CÁCH TRUSTED 2: nút .ic-violet → menu "Hình ảnh" → filechooser (giống người bấm).
  const viaMenu = async () => {
    try {
      const attach = page.locator('button.ic-violet').first();
      const menuId = await attach.getAttribute('aria-controls').catch(() => null);
      let [chooser] = await Promise.all([
        page.waitForEvent('filechooser', { timeout: 5000 }).catch(() => null),
        attach.click({ timeout: 5000 }).catch(() => {}),
      ]);
      if (!chooser) {
        await sleep(600);
        const scope = menuId ? page.locator(`#${menuId}`) : page.locator('.v-overlay__content').last();
        const imgItem = scope.locator('.v-list-item, [role="menuitem"]')
          .filter({ hasText: /hình ảnh|ảnh|hình|image|photo/i }).first();
        if (await imgItem.count().catch(() => 0)) {
          [chooser] = await Promise.all([
            page.waitForEvent('filechooser', { timeout: 6000 }).catch(() => null),
            imgItem.click({ timeout: 4000 }).catch(() => {}),
          ]);
        }
      }
      if (chooser) {
        attachmentAttempted = true;
        await chooser.setFiles(imagePaths);
        return await imageAttached(expected, 20000);
      }
    } catch (e) {
      logger.error(`[basso] Đính ảnh (menu) lỗi: ${e.message}`);
    }
    return false;
  };

  // DỰ PHÒNG: DÁN ảnh vào textarea — dựng File rồi dispatch 'paste' kèm DataTransfer
  // (gán clipboardData qua defineProperty vì constructor ClipboardEvent bỏ qua nó).
  // Sự kiện 'paste' tổng hợp là untrusted nên app CÓ THỂ bỏ qua → PHẢI xác minh.
  const viaPaste = async () => {
    try {
      const files = imagePaths.map(p => {
        const ext = path.extname(p).toLowerCase();
        const type = ext === '.png' ? 'image/png' : ext === '.gif' ? 'image/gif'
                   : ext === '.webp' ? 'image/webp' : 'image/jpeg';
        return { name: path.basename(p), type, b64: fs.readFileSync(p).toString('base64') };
      });
      await page.locator('textarea.msg-textarea, textarea:visible').first().click({ timeout: 5000 }).catch(() => {});
      const dispatched = await page.evaluate((files) => {
        const ta = document.querySelector('textarea.msg-textarea') || document.querySelector('textarea') || document.activeElement;
        if (!ta) return false;
        const dt = new DataTransfer();
        for (const f of files) {
          const bin = atob(f.b64);
          const arr = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
          dt.items.add(new File([arr], f.name, { type: f.type }));
        }
        const evt = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
        Object.defineProperty(evt, 'clipboardData', { value: dt });
        ta.focus();
        ta.dispatchEvent(evt);
        return true;
      }, files);
      if (dispatched) return await imageAttached(expected, 20000);
    } catch (e) {
      logger.warn(`[basso] Dán ảnh lỗi: ${e.message}`);
    }
    return false;
  };

  // Chỉ dùng paste nếu CHƯA đưa file vào CRM. Timeout/lỗi sau setFiles không
  // chứng minh bản nháp rỗng; đính lại có thể cộng thêm cả album vào bản nháp.
  let uploaded = await viaFileInput();
  // Input không nhận ảnh (KHÔNG hề có preview nào sau 20s) → ô soạn chắc chắn còn
  // trống, đính lại qua menu "Hình ảnh" không thể gây trùng. Đã thấy preview (dù
  // thiếu) thì KHÔNG đính lại để tránh cộng thêm album vào bản nháp.
  if (!uploaded && maxSeen === 0 && !inputSetFailed) {
    logger.warn('[basso] Input file không đưa được ảnh vào ô soạn (0 preview) — thử lại qua menu Hình ảnh');
    uploaded = await viaMenu();
  }
  if (!uploaded && !attachmentAttempted) uploaded = await viaPaste();

  if (uploaded) {
    logger.info(`[basso] Đã đính đủ ${imagePaths.length} ảnh (đã xác minh đúng số lượng)`);
    // QUAN TRỌNG: preview ảnh hiện ra (blob/data) TRƯỚC khi basso upload xong ảnh
    // lên server của nó. Nếu bấm Gửi ngay thì tin gửi đi KHÔNG kèm ảnh (group rỗng)
    // nhưng salework vẫn tưởng thành công. Chờ network rảnh để upload hoàn tất.
    await page.waitForLoadState('networkidle', { timeout: 10000 }).catch(() => {});
  } else {
    logger.warn(`[basso] CHƯA xác nhận đủ ${imagePaths.length} ảnh — dừng, không đính chồng ảnh`);
  }

  // CHẨN ĐOÁN (1 dòng log): số ảnh blob/http + cấu trúc khu soạn — để biết ảnh có
  // vào thật không & sửa đúng DOM thay vì đoán. Xem trong log [basso][diag].
  try {
    const diag = await page.evaluate(() => {
      const ta = document.querySelector('textarea.msg-textarea') || document.querySelector('textarea');
      const out = { hasTextarea: !!ta, blobImgs: 0, httpImgs: 0, composerHtml: '' };
      for (const img of document.querySelectorAll('img')) {
        const s = img.currentSrc || img.src || '';
        if (s.startsWith('blob:') || s.startsWith('data:')) out.blobImgs++;
        else if (s.startsWith('http')) out.httpImgs++;
      }
      if (ta) {
        let root = ta;
        for (let i = 0; i < 8 && root.parentElement; i++) { root = root.parentElement; if (root.querySelector('button.send-btn')) break; }
        out.composerHtml = (root.outerHTML || '').replace(/\s+/g, ' ').slice(0, 1800);
      }
      return out;
    });
    logger.info(`[basso][diag] uploaded=${uploaded} blobImgs=${diag.blobImgs} httpImgs=${diag.httpImgs} baseline=${JSON.stringify(baseline)} composer="${diag.composerHtml}"`);
  } catch (e) { logger.warn(`[basso][diag] lỗi: ${e.message}`); }

  await sleep(1500);
  await screenshot(page, '05-after-upload');
  return uploaded;
}

async function sendMessage(page, message, imagePaths = [], shouldCancel = null, verifyTarget) {
  await verifyTarget();
  logger.info(`[basso] Gửi: "${message?.substring(0, 30)}" + ${imagePaths.length} ảnh`);
  let sentAny = false;

  // Điểm cuối cùng còn ngăn được tin SAI nội dung lên thật: kiểm tra "⏹ Dừng" ngay TRƯỚC
  // mỗi lần bấm Gửi (ảnh và text là 2 tin nhắn RIÊNG, bấm Gửi lần nào là tin đó lên thật
  // ngay lần đó — không có bước "soạn xong chờ xác nhận" như dialog Facebook). Đính ảnh/
  // nhập text trước đó vẫn chạy vì chưa lộ ra ngoài (mới là preview trong ô soạn).
  const _throwIfCancelled = () => {
    if (typeof shouldCancel !== 'function' || !shouldCancel()) return;
    const err = new Error('Đã dừng theo yêu cầu người dùng');
    err.cancelled = true;
    throw err;
  };

  // KIỂM TRA FILE ẢNH CÒN TỒN TẠI (bắt lỗi "đăng nhiều kênh 1 phiên bị mất hình"):
  // khi 1 lượt đăng đẩy cùng bộ ảnh tới nhiều group/kênh, file tạm có thể bị dọn
  // (cleanup) trước khi tới lượt group sau → imagePaths trỏ tới file KHÔNG còn tồn
  // tại → đính 0 ảnh mà vẫn gửi text ("chỉ gửi text thôi"). Kiểm ngay & báo lỗi rõ
  // để đăng lại, thay vì âm thầm rớt hình.
  if (imagePaths.length > 0) {
    const existing = imagePaths.filter(p => { try { return fs.existsSync(p); } catch { return false; } });
    const sizes = existing.map(p => { try { return `${path.basename(p)}(${fs.statSync(p).size}B)`; } catch { return `${path.basename(p)}(?)`; } });
    logger.info(`[basso][files] nhận ${imagePaths.length} ảnh, tồn tại ${existing.length}/${imagePaths.length}: ${sizes.join(', ')}`);
    if (existing.length < imagePaths.length) {
      const missingErr = new Error(`Thiếu file ảnh khi gửi (${existing.length}/${imagePaths.length} còn tồn tại) — ảnh có thể đã bị dọn do đăng nhiều kênh cùng lúc. Đã HUỶ để không gửi thiếu hình. Thử đăng lại.`);
      missingErr.imageSendError = true;
      throw missingErr;
    }
  }

  // Chờ ô soạn tin sẵn sàng — group sau có thể load chậm hơn group đầu, nếu đính
  // ảnh trước khi textarea xuất hiện thì dễ rớt hình (chỉ còn text).
  await page.locator('textarea.msg-textarea, textarea[placeholder*="Nhập tin nhắn"], textarea:visible')
    .first().waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});

  // THỨ TỰ (theo yêu cầu): GỬI ẢNH TRƯỚC thành 1 tin riêng, RỒI GỬI TEXT thành tin riêng.

  // ----- 1. ẢNH: đính rồi gửi -----
  // Một album chỉ được submit một lần. Không quan sát đủ ảnh trên DOM không
  // đồng nghĩa gửi thất bại (upload chậm, album thu gọn, ảnh đổi blob → CDN).
  if (imagePaths.length > 0) {
    const attachmentBaseline = await _imageThreadState(page);
    const uploaded = await attachImages(page, imagePaths);
    if (!uploaded) {
      const attachErr = new Error('Chưa xác nhận đủ ảnh trong bản nháp — đã dừng trước khi Gửi để tránh đính trùng.');
      attachErr.imageSendError = true;
      throw attachErr;
    }
    const before = await _imageThreadState(page);
    // Preview Basso có thể nằm ngoài ancestor chứa nút Gửi. Theo dõi các URL
    // local vừa xuất hiện sau đính ảnh, độc lập vị trí DOM.
    const oldLocal = new Set([...(attachmentBaseline.threadSources || []), ...(attachmentBaseline.composerSources || [])]);
    before.pendingSources = [...(before.threadSources || []), ...(before.composerSources || [])]
      .filter(src => /^(blob:|data:)/.test(src) && !oldLocal.has(src));
    logger.info(`[basso][verify] trước khi gửi ảnh: ${JSON.stringify(before)}`);

    // Bấm Gửi rồi chờ xác nhận. Nếu hết thời gian chờ mà ảnh VẪN còn kẹt trong ô
    // soạn (chưa rời đi đâu — upload lên Zalo bị treo/thất bại), CHẮC CHẮN chưa
    // gửi đi nên an toàn tự bấm Gửi lại thêm vài lần trước khi báo lỗi, đỡ phải
    // chờ nhân viên tự bấm Repost. Nếu ô soạn đã trống nhưng không xác nhận được
    // ảnh mới, kết quả MƠ HỒ (có thể đã lên nhóm) → dừng ngay, không tự gửi lại.
    const MAX_IMAGE_SEND_ATTEMPTS = 3;
    let imageResult = { sent: false, stillInDraft: true };
    for (let sendAttempt = 1; sendAttempt <= MAX_IMAGE_SEND_ATTEMPTS; sendAttempt++) {
      _throwIfCancelled();
      if (!(await clickSend(page, verifyTarget))) {
        const sendBtnErr = new Error('Không tìm thấy nút Gửi ảnh — chưa gửi.');
        sendBtnErr.imageSendError = true;
        throw sendBtnErr;
      }
      try {
        imageResult = await waitImageSent(page, imagePaths.length, before);
      } catch (e) {
        logger.warn(`[basso] Xác minh ảnh lỗi: ${e.message}`);
        imageResult = { sent: false, stillInDraft: false };
      }
      if (imageResult.sent || !imageResult.stillInDraft) break;
      logger.warn(`[basso] Ảnh vẫn còn kẹt trong ô soạn sau lần Gửi ${sendAttempt}/${MAX_IMAGE_SEND_ATTEMPTS} — thử bấm Gửi lại`);
      await sleep(5000);
    }
    if (!imageResult.sent) {
      const err = new Error(imageResult.stillInDraft
        ? `Ảnh vẫn còn kẹt trong ô soạn sau ${MAX_IMAGE_SEND_ATTEMPTS} lần bấm Gửi — chưa gửi được, đã dừng. Thử đăng lại.`
        : 'Đã bấm Gửi ảnh nhưng chưa xác nhận được kết quả. Có thể album đã lên nhóm; không tự gửi lại album hoặc gửi text. Kiểm tra nhóm trước khi đăng lại.');
      err.imageSendError = true;
      if (!imageResult.stillInDraft) err.deliveryUnknown = true;
      throw err;
    }
    sentAny = true;
  }

  // ----- 2. TEXT: nhập vào textarea.msg-textarea rồi gửi -----
  // textarea bind Vue v-model → fill() set value + bắn 'input' để BẬT nút Gửi.
  // KHÔNG gõ Enter (Enter chỉ xuống dòng). Dispatch thêm input/change cho chắc.
  // Thử tối đa 2 lần: bấm Gửi xong mà ô soạn KHÔNG rỗng lại (= tin chưa thật sự
  // rời ô soạn/hiển thị) thì nhập lại & bấm Gửi lần nữa trước khi báo lỗi.
  if (message) {
    let textOk = false;
    let lastTextError = null;
    for (let attempt = 1; attempt <= 2 && !textOk; attempt++) {
      if (attempt > 1) {
        logger.warn(`[basso] Gửi text lần ${attempt - 1} thất bại (${lastTextError?.message}) — thử lại lần ${attempt}...`);
        await sleep(1500);
      }
      try {
        const ta = page.locator('textarea.msg-textarea:visible, textarea[placeholder*="Nhập tin nhắn"]:visible, textarea:visible').first();
        await ta.click({ timeout: 5000 });
        await ta.fill(message);
        await ta.evaluate((el, val) => {
          el.value = val;
          el.dispatchEvent(new Event('input', { bubbles: true }));
          el.dispatchEvent(new Event('change', { bubbles: true }));
        }, message);
        logger.info('[basso] Đã nhập nội dung tin nhắn');
        _throwIfCancelled();
        if (!(await clickSend(page, verifyTarget))) {
          throw new Error('Không bấm gửi được tin text.');
        }
        // Xác minh tin ĐÃ RỜI Ô SOẠN (Zalo tự xoá nội dung ô soạn khi gửi thành
        // công) — bấm Gửi mà ô soạn vẫn còn nguyên nội dung = tin CHƯA thật sự
        // hiển thị/gửi đi, cần nhập & gửi lại thay vì coi như xong.
        const cleared = await page.waitForFunction(() => {
          const el = document.querySelector('textarea.msg-textarea') || document.querySelector('textarea');
          return !el || el.value.trim() === '';
        }, null, { timeout: 8000 }).then(() => true).catch(() => false);
        if (!cleared) {
          throw new Error('Đã bấm Gửi nhưng tin text KHÔNG hiển thị/rời khỏi ô soạn sau khi chờ.');
        }
        textOk = true;
        sentAny = true;
        logger.info('[basso] Đã gửi tin text');
      } catch (e) {
        if (e.cancelled || e.deliveryUnknown) throw e;
        if (e.targetMismatch) throw e;
        lastTextError = e;
        logger.error(`[basso] Gửi text lần ${attempt} lỗi: ${e.message}`);
      }
    }
    if (!textOk) {
      throw new Error(`Gửi text thất bại sau 2 lần thử (${lastTextError?.message}) — đã HUỶ. Thử đăng lại.`);
    }
  }

  if (!sentAny) {
    throw new Error('Không gửi được tin nào (ảnh & text đều thất bại)');
  }

  // Lắng đọng lần cuối TRƯỚC khi caller đóng browser: tin cuối (ảnh/text) có thể
  // vẫn đang lên server. Đóng browser sớm = mất tin. Chờ network rảnh + nghỉ dài
  // hơn hẳn trước đây (2s → 5s) để chắc chắn mọi request cuối đã hoàn tất.
  await page.waitForLoadState('networkidle', { timeout: 20000 }).catch(() => {});
  await sleep(5000);
  return true;
}

// Chờ khung chat hết lazy-load ảnh lịch sử: network rảnh + tập nguồn ảnh không đổi
// trong ~2s (tối đa ~12s). Không chờ được cũng đi tiếp.
async function _waitThreadSettled(page, maxMs = 12000) {
  try { await page.waitForLoadState('networkidle', { timeout: 6000 }); } catch {}
  let last = '', stable = 0;
  for (let elapsed = 0; elapsed < maxMs; elapsed += 500) {
    const st = await _imageThreadState(page).catch(() => null);
    const key = st ? [...(st.threadSources || []), '|', ...(st.composerSources || [])].join('\n') : '';
    if (key === last) { if (++stable >= 4) return true; } else stable = 0;
    last = key;
    await sleep(500);
  }
  return false;
}

// Snapshot khu soạn và nguồn ảnh để nhận diện ảnh mới ngay cả khi chat virtualized
// thay ảnh cũ bằng ảnh mới mà tổng số phần tử không tăng. Không dùng new Function.
async function _imageThreadState(page) {
  return page.evaluate(() => {
    const ta = [...document.querySelectorAll('textarea.msg-textarea, textarea')]
      .find(el => el.getBoundingClientRect().width > 0);
    let root = ta;
    if (ta) {
      for (let i = 0; i < 8 && root.parentElement; i++) {
        root = root.parentElement;
        if (root.querySelector('button.send-btn')) break;
      }
    }
    const threadSources = [], composerSources = [];
    let http = 0, threadBlob = 0, composerBlob = 0;
    for (const el of document.querySelectorAll('img, [style*="background-image"], .v-image__image')) {
      const r = el.getBoundingClientRect();
      if (r.width <= 12 || r.height <= 12) continue;
      const bg = el.tagName === 'IMG' ? '' : getComputedStyle(el).backgroundImage || '';
      const match = bg.match(/url\(["']?([^"')]+)["']?\)/);
      const s = el.tagName === 'IMG'
        ? el.currentSrc || el.src || el.getAttribute('data-src') || el.getAttribute('data-original') || ''
        : match ? match[1] : '';
      if (!/^(https?:|blob:|data:)/.test(s)) continue;
      if (root && root.contains(el)) {
        composerSources.push(s);
        if (/^(blob:|data:)/.test(s)) composerBlob++;
      } else {
        threadSources.push(s);
        if (/^https?:/.test(s)) http++; else threadBlob++;
      }
    }
    // Album lớn bị thu gọn: chỉ hiện vài ảnh đầu + ô phủ "+N" (vd 4 ảnh + "+14").
    // Ghi lại các số N trong khung chat (ngoài ô soạn) để cộng vào số ảnh đã lên.
    const threadOverlays = [];
    for (const el of document.querySelectorAll('div, span, p')) {
      if (el.children && el.children.length) continue;
      const m = (el.textContent || '').trim().match(/^\+\s?(\d{1,3})$/);
      if (!m) continue;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) continue;
      if (root && root.contains(el)) continue;
      threadOverlays.push(Number(m[1]));
    }
    // .pending-row là khu preview ảnh CHỜ GỬI thật của Basso (xác nhận từ DOM thật,
    // không phải đoán) — tin cậy hơn nhiều so với cách leo DOM chung chung ở trên để
    // xác định "ảnh còn kẹt trong ô soạn hay đã gửi thật" (xem dùng ở waitImageSent).
    const pendingCount = document.querySelectorAll('.pending-row .pending-tile').length;
    return { http, threadBlob, composerBlob, threadSources, composerSources, threadOverlays, composerPresent: !!ta, pendingCount };
  });
}

// Sources appearing in the draft after attachment, excluding chat history.
function _newDraftImageSources(before, after) {
  const old = new Set([...(before.threadSources || []), ...(before.composerSources || [])]);
  return [...new Set([...(after.composerSources || []),
    ...(after.threadSources || []).filter(src => /^(blob:|data:)/.test(src))])]
    .filter(src => !old.has(src));
}

// Clearing a draft is not delivery evidence: upload errors can clear it too.
// Require the full expected number of new remote images and no pending previews.
// Collapsed/virtualized albums without enough evidence remain unknown.
function _imageDeliveryReady(before, after, expected = 1) {
  if (!after.composerPresent || after.composerSources.length) return false;
  const remaining = new Set([...after.threadSources, ...after.composerSources]);
  if (before.pendingSources?.some(src => remaining.has(src))) return false;
  const oldSources = new Set(before.threadSources);
  const delivered = new Set(after.threadSources.filter(src => /^https?:/.test(src) && !oldSources.has(src)));
  if (delivered.size >= expected) return true;
  // Album thu gọn: ảnh hiển thị + số "+N" MỚI xuất hiện (không có trước khi gửi) phải
  // khớp đủ album. Vẫn bắt buộc có ảnh mới thật và không còn ảnh local đang upload.
  if (!delivered.size) return false;
  if (after.threadSources.some(src => /^(blob:|data:)/.test(src) && !oldSources.has(src))) return false;
  const oldOverlays = [...(before.threadOverlays || [])];
  let hidden = 0;
  for (const n of after.threadOverlays || []) {
    const i = oldOverlays.indexOf(n);
    if (i >= 0) oldOverlays.splice(i, 1); else hidden = Math.max(hidden, n);
  }
  return hidden > 0 && delivered.size + hidden >= expected;
}

// Bằng chứng gửi MỘT PHẦN đủ tin cậy: ô soạn đã trống, không còn preview local
// (blob/data) nào đang upload trong ô soạn hay khung chat, và ĐÃ có ≥1 ảnh mới từ
// server trong lịch sử. Basso có thể không render đủ N ảnh của album (thu gọn,
// lazy-load, virtualized) nên đếm đủ N là quá khắt khe. Trả số ảnh mới thấy được,
// 0 nếu chưa đủ điều kiện.
function _imagePartialEvidence(before, after) {
  if (!after || !after.composerPresent || after.composerSources.length) return 0;
  // Phải từng thấy preview local của album rồi preview đó biến mất. Không có preview
  // nào → ảnh có thể chưa từng vào ô soạn; ảnh lịch sử lazy-load không phải bằng chứng.
  if (!before.pendingSources?.length) return 0;
  const remaining = new Set([...after.threadSources, ...after.composerSources]);
  if (before.pendingSources?.some(src => remaining.has(src))) return 0;
  const oldSources = new Set(before.threadSources);
  if (after.threadSources.some(src => /^(blob:|data:)/.test(src) && !oldSources.has(src))) return 0;
  return new Set(after.threadSources.filter(src => /^https?:/.test(src) && !oldSources.has(src))).size;
}

// Số vòng (500ms/vòng) bằng chứng một phần phải đứng yên trước khi chấp nhận.
const PARTIAL_STABLE_POLLS = 20; // 10s

async function waitImageSent(page, expected = 1, before = null) {
  if (!before) return { sent: false, stillInDraft: false };
  // Chờ đủ ảnh mới và composer trống trước khi gửi text.
  let lastState = null;
  let partialCount = 0, partialStable = 0;
  // Album nhiều ảnh upload lâu hơn: 30s + 4s/ảnh, tối đa 2 phút (18 ảnh ≈ 102s).
  const maxAttempts = Math.min(240, 60 + expected * 8);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const after = await _imageThreadState(page).catch(e => {
      logger.warn(`[basso][verify] Không đọc được trạng thái: ${e.message}`);
      return null;
    });
    if (after) lastState = after;
    if (after && _imageDeliveryReady(before, after, expected)) {
      logger.info(`[basso][verify] Đã xác nhận đủ ảnh mới trong lịch sử; chuyển sang text (album=${expected}, threadImages=${after.threadSources.length})`);
      return { sent: true };
    }
    const partial = _imagePartialEvidence(before, after);
    if (partial > 0 && partial === partialCount) partialStable++;
    else partialStable = 0;
    partialCount = partial;
    if (partial > 0 && partialStable >= PARTIAL_STABLE_POLLS) {
      logger.warn(`[basso][verify] Album đã rời ô soạn, thấy ${partial}/${expected} ảnh mới (Basso không hiện đủ, overlays=${JSON.stringify(after.threadOverlays || [])}) và ổn định 10s — coi như đã gửi, chuyển sang text`);
      return { sent: true };
    }
    await sleep(500);
  }
  // Ảnh VẪN còn kẹt trong ô soạn (chưa rời đi đâu) = chắc chắn chưa gửi, an toàn để
  // caller tự bấm Gửi lại. Composer đã trống nhưng không xác nhận được ảnh mới = kết
  // quả mơ hồ (có thể đã lên nhóm), caller KHÔNG được tự gửi lại trong trường hợp đó.
  // Dùng pendingCount (selector .pending-row .pending-tile chính xác) thay vì đoán
  // qua composerSources: tránh bắt nhầm ảnh đã rời ô soạn là "còn kẹt" rồi tự bấm
  // Gửi lại, gây gửi trùng ảnh thật trong nhóm (đã xảy ra trên thực tế).
  const stillInDraft = !!(lastState && lastState.pendingCount > 0);
  const seen = lastState ? new Set(lastState.threadSources.filter(src => /^https?:/.test(src) && !(before.threadSources || []).includes(src))).size : 0;
  logger.warn(`[basso][verify] Chưa xác nhận đủ ảnh mới sau ${maxAttempts / 2}s (thấy ${seen}/${expected} ảnh mới, overlays=${JSON.stringify(lastState?.threadOverlays || [])}); không gửi text hoặc gửi lại album (stillInDraft=${stillInDraft})`);
  return { sent: false, stillInDraft };
}

const { withGroupPostGap } = require('../utils/zalo-group-pacing');
const _accountLocks = new Map();

async function _withAccountLock(key, fn) {
  const prev = _accountLocks.get(key) || Promise.resolve();
  let release;
  const next = new Promise(r => { release = r; });
  _accountLocks.set(key, next);
  await prev;
  try {
    return await fn();
  } finally {
    if (_accountLocks.get(key) === next) _accountLocks.delete(key);
    release();
  }
}

// Gửi ảnh lỗi do mạng/CRM chậm xảy ra khá thường xuyên và phần lớn AN TOÀN để tự
// gửi lại (ảnh chưa rời máy — xem imageSendError ở sendMessage). Browser sập/đứt
// kết nối giữa chừng (Target closed, Page crashed, navigation timeout...) cũng AN
// TOÀN để gửi lại vì lỗi xảy ra trước khi biết đã gửi gì — xem _isTransientBrowserError.
// Chỉ tự gửi lại 1 lần: trường hợp deliveryUnknown (có thể đã lên nhóm) hoặc lỗi
// logic không liên quan browser (tài khoản/nhóm/proxy sai cấu hình — tự gửi lại
// ngay không giải quyết được) thì KHÔNG retry.
const IMAGE_SEND_RETRY_DELAY_MS = 8000;

// Phân biệt lỗi BROWSER/KẾT NỐI đứt giữa chừng (đáng tự gửi lại) với lỗi LOGIC
// (sai tài khoản/nhóm/chưa đăng nhập — tự gửi lại ngay vẫn lỗi y vậy). Nhận diện
// qua các message Playwright/Chromium hay gặp khi trình duyệt không ổn định.
function _isTransientBrowserError(message) {
  return /target closed|has been closed|crashed|execution context was destroyed|net::err_|navigation timeout|timeout \d+ms exceeded/i
    .test(String(message || ""));
}

async function postToZaloGroup({ zaloAccountName, accountKey, groupName, message, imagePaths, shouldCancel = null }) {
  const attempt = () => _withAccountLock(accountKey || zaloAccountName, () =>
    withGroupPostGap(groupName, () =>
      _postToZaloGroupImpl({ zaloAccountName, accountKey, groupName, message, imagePaths, shouldCancel }), shouldCancel)
  );

  const first = await attempt();
  const retryable = first.imageSendError || first.transientError;
  if (first.success || first.cancelled || first.deliveryUnknown || !retryable) return first;

  const reason = first.imageSendError ? "Gửi ảnh lỗi" : "Browser/kết nối không ổn định";
  logger.warn(`[salework] ${reason} khi đăng "${groupName}" (${first.error}) — tự gửi lại sau ${IMAGE_SEND_RETRY_DELAY_MS / 1000}s`);
  await sleep(IMAGE_SEND_RETRY_DELAY_MS);
  if (typeof shouldCancel === 'function' && shouldCancel()) return first;
  return attempt();
}

async function _postToZaloGroupImpl({ zaloAccountName, accountKey, groupName, message, imagePaths, shouldCancel = null }) {
  // Job có thể đã chờ khá lâu trong hàng đợi account/zaloQueue trước khi tới đây — kiểm
  // tra "⏹ Dừng" ngay đầu, trước khi tốn công mở trình duyệt.
  if (typeof shouldCancel === 'function' && shouldCancel()) {
    return { success: false, error: 'Đã dừng theo yêu cầu người dùng', cancelled: true };
  }

  const profilePath = getSaleworkProfile(accountKey);

  if (!fs.existsSync(profilePath)) {
    return {
      success: false,
      error: `Chưa đăng nhập ZaloCRM cho tài khoản "${zaloAccountName}". Hãy xoá và thêm lại tài khoản qua UI.`,
    };
  }

  const proxy = getZaloProxyForAccount(accountKey);
  if (proxy) logger.info(`[salework] Account "${zaloAccountName}" dùng proxy: ${proxy.server}`);

  if (proxy) {
    const health = await checkProxy(proxy);
    if (!health.ok) {
      return {
        success: false,
        error: `Proxy "${proxy.server}" không kết nối được: ${health.error}. Sửa proxy ở tab Tài khoản Zalo.`,
      };
    }
  }

  // Fingerprint riêng cho mỗi Zalo account (namespace 'zalo:' để tránh va FB)
  const { userAgent } = getProfileDeviceFingerprint(`zalo:${accountKey || zaloAccountName}`);
  const browser = await safeLaunchPersistentContext(profilePath, {
    headless: false,
    slowMo: 500,
    // Use the visible window size so ZaloCRM can resize naturally.
    viewport: null,
    userAgent,
    args: ['--disable-blink-features=AutomationControlled', '--no-sandbox', '--start-maximized'],
    ...(proxy ? { proxy } : {}),
  });

  let page;
  let normalizedImageFiles = [];
  try {
    page = await browser.newPage();
    logger.info(`[salework] === account=${zaloAccountName}, group=${groupName} ===`);

    await page.goto(ZALO_CHAT_URL, { waitUntil: 'domcontentloaded', timeout: 30000 });
    // Chờ SPA dựng xong UI (nút tài khoản/ô tìm kiếm/ô mật khẩu) thay vì sleep
    // cứng — mạng/proxy chậm thì chờ đủ lâu, nhanh thì đi tiếp ngay. Không chờ
    // được cũng vẫn thử (bước chọn tài khoản/ô soạn phía sau tự kiểm tra lại).
    if (!(await waitForChatReady(page))) {
      logger.warn('[salework] Trang chat chưa render rõ sau khi mở — vẫn thử tiếp');
    }
    await sleep(1000); // 1 nhịp cho Vue settle sau khi phần tử đầu tiên hiện
    await screenshot(page, '01-loaded');

    // Session hết hạn → basso đẩy về trang đăng nhập. TỰ đăng nhập lại nếu đã cấu
    // hình thông tin (BASSO_ZALO_USERNAME/PASSWORD hoặc crmUsername/crmPassword);
    // chưa cấu hình / tự login thất bại → ensureLoggedIn ném lỗi rõ ràng cho admin.
    // KHÔNG để rơi xuống "không chọn được tài khoản" (sai nguyên nhân).
    await ensureLoggedIn(page, accountKey, zaloAccountName);

    let accountOk = await selectZaloAccount(page, zaloAccountName);
    await screenshot(page, '02-account-selected');

    // Chưa chọn được đúng tài khoản → RELOAD + thử lại MỘT lần trước khi huỷ —
    // dropdown tài khoản có thể chưa dựng kịp ngay sau khi vào trang (proxy/mạng
    // chậm). Vẫn thất bại sau khi thử lại mới huỷ đăng: thà báo lỗi rõ ràng còn
    // hơn âm thầm đăng nhầm bằng tài khoản mặc định ("Tất cả tài khoản" → Basso…).
    if (!accountOk) {
      logger.warn(`[salework] Không chọn được tài khoản "${zaloAccountName}" — reload trang & thử lại`);
      await page.goto(ZALO_CHAT_URL, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      if (!(await waitForChatReady(page))) {
        logger.warn('[salework] Trang chat chưa render rõ sau khi reload — vẫn thử tiếp');
      }
      await sleep(1000);
      accountOk = await selectZaloAccount(page, zaloAccountName);
      await screenshot(page, '02b-account-selected-retry');
    }

    if (!accountOk) {
      throw new Error(`Không chọn được tài khoản "${zaloAccountName}" trên ZaloCRM (ô vẫn ở "Tất cả tài khoản" hoặc chọn nhầm) sau khi đã thử lại. Đã huỷ đăng để tránh đăng nhầm tài khoản — mở lại ZaloCRM kiểm tra danh sách tài khoản đã kết nối.`);
    }

    // groupOk=false ở đây gồm CẢ "không tìm thấy nhóm" LẪN "bấm vào nhóm rồi nhưng
    // chưa xác minh được hội thoại trong 15s" (searchAndClickGroup trả false ở cả 2
    // case — xem comment trong hàm đó). Gộp chung 1 khối reload-retry bên dưới với
    // ensureComposerReady thay vì throw ngay: đã gặp thật ngoài thực tế lỗi
    // "page.waitForFunction timeout" do Basso render chậm, tự hết sau vài phút —
    // trước đây phải tự bấm đăng lại bằng tay, giờ tự thử lại 1 lần trước khi báo lỗi.
    let groupOk = await searchAndClickGroup(page, groupName, zaloAccountName);
    await screenshot(page, '04-group-selected');

    // XÁC MINH ô soạn tin đã hiện (= hội thoại group đã mở & trang đã render thật).
    // Trang basso load chậm/treo qua proxy yếu → textarea CHƯA render; trước đây
    // code vẫn lao vào đính ảnh rồi báo nhầm "đính ảnh thất bại" (diag composer="",
    // httpImgs thấp) — thực chất là TRANG CHƯA LOAD. Ở đây nếu chưa mở được hội thoại
    // HOẶC ô soạn chưa hiện thì RELOAD + chọn lại tài khoản + mở lại group MỘT lần để
    // vượt qua lần load chậm tạm thời; vẫn không có thì báo lỗi ĐÚNG nguyên nhân
    // (proxy/mạng) để đăng lại.
    if (!groupOk || !(await ensureComposerReady(page, 15000))) {
      logger.warn(`[salework] ${groupOk ? `Ô soạn tin chưa hiện sau khi mở "${groupName}"` : `Chưa mở được hội thoại "${groupName}"`} — reload trang & mở lại group`);
      await page.goto(ZALO_CHAT_URL, { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
      await sleep(3000);
      if (!(await selectZaloAccount(page, zaloAccountName))) {
        throw new Error(`Không chọn được tài khoản "${zaloAccountName}" sau khi reload — đã huỷ đăng.`);
      }
      groupOk = await searchAndClickGroup(page, groupName, zaloAccountName);
      if (!groupOk) {
        throw new Error(`Không tìm thấy nhóm "${groupName}" trên ZaloCRM sau khi đã thử lại — kiểm tra lại tên nhóm có đúng không, hoặc tài khoản "${zaloAccountName}" có nằm trong nhóm này không.`);
      }
      if (!(await ensureComposerReady(page, 20000))) {
        throw new Error(`Mở hội thoại nhóm "${groupName}" thất bại — trang chat chưa load (proxy/mạng chậm). Đã huỷ để tránh đăng thiếu hình. Kiểm tra proxy/kết nối rồi đăng lại.`);
      }
      await screenshot(page, '04b-group-reopened');
    }

    // Chuẩn hoá ảnh về JPEG đồng nhất TRƯỚC khi gửi để Zalo không biến ảnh khác
    // định dạng/khổ (vd webp) thành FILE đính kèm ("hình cuối chuyển thành file").
    let sendImagePaths = imagePaths;
    if (imagePaths && imagePaths.length > 0) {
      sendImagePaths = await normalizeImagesForZalo(page, imagePaths);
      normalizedImageFiles = sendImagePaths.filter((p, i) => p !== imagePaths[i]);
    }

    await sendMessage(page, message, sendImagePaths, shouldCancel, () =>
      assertConversationTarget(page, { groupName, accountName: zaloAccountName }));

    logger.info(`[salework] Đã đăng lên "${groupName}" qua "${zaloAccountName}"`);
    return { success: true };
  } catch (e) {
    if (e.cancelled) logger.info(`[salework] Đã bị dừng theo yêu cầu người dùng — không gửi`);
    else logger.error(`[salework] Lỗi: ${e.message}`);
    try { await screenshot(page, '99-error'); } catch {}
    return { success: false, error: e.message, cancelled: !!e.cancelled, deliveryUnknown: !!e.deliveryUnknown, imageSendError: !!e.imageSendError, transientError: _isTransientBrowserError(e.message) };
  } finally {
    for (const f of normalizedImageFiles) { try { fs.unlinkSync(f); } catch {} }
    // Keep the account queue occupied until close completes. On timeout the
    // shared profile guard stays reserved until the actual context close event.
    await sleep(4000);
    if (await closeProfileContext(browser)) logger.info('[salework] Đã đóng browser');
    else logger.warn('[salework] Browser chưa đóng xong; hồ sơ vẫn được giữ để tránh mở trùng.');
  }
}

module.exports = {
  postToZaloGroup, getSaleworkProfile, ZALO_LOGIN_URL, ZALO_CHAT_URL,
  getCrmCredentials, performCrmLogin, ensureLoggedIn,
};

