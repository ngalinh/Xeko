const path = require('path');
const fs = require('fs');
const { safeLaunch } = require('../utils/playwright-launch');
const { firefox, webkit } = require('playwright');
const { parseProxy } = require('../utils/proxy');
const logger = require('../utils/logger');
const { collectGalleryImages, collectAllColorImages, inspectPictureImages, inspectJsonLd, inspectColorArea, inspectImageAncestors, diagnoseGalleryRoots } = require('./product-images');
const { findIrrelevantImages } = require('../ai/product-image-filter');

const DEAL_SCREENSHOT_DIR = path.resolve(__dirname, '../../logs/deals');

function ensureDealDir() {
  if (!fs.existsSync(DEAL_SCREENSHOT_DIR)) {
    fs.mkdirSync(DEAL_SCREENSHOT_DIR, { recursive: true });
  }
}

async function extractPrice(page) {
  return page.evaluate(require('./product-price')).catch(() => null);
}

function randomDelayMs(min, max) {
  return min + Math.floor(Math.random() * (max - min));
}

// Firefox (va mot so engine khac) bao loi dieu huong bang EXCEPTION thay vi
// tra ve response co status loi khi bot-management cat ngang ket noi giua
// chung (vd NS_BINDING_ABORTED) — khac voi truong hop binh thuong page.goto
// tra ve response HTTP 403/503. Coi cac loi nay nhu 1 lan bi chan de duoc
// thu lai / tu doi engine giong het co che da co cho HTTP loi.
const ABORTED_NAV_ERROR = /NS_BINDING_ABORTED|NS_ERROR_NET_|net::ERR_ABORTED|net::ERR_CONNECTION_(RESET|CLOSED)|net::ERR_EMPTY_RESPONSE/i;

function homepageOf(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}/`;
  } catch {
    return null;
  }
}

// Mở 1 URL sản phẩm, chụp screenshot + đọc giá hiển thị trên trang.
// Không cần profile/login — mỗi lần chạy mở browser riêng.
//
// Các web bán lẻ lớn (Macy's...) dùng bot-management (Akamai/PerimeterX) hay
// chặn request tới thẳng 1 trang sản phẩm mà không có cookie/session/referrer
// nào trước đó, và hay phát hiện được Chrome chạy headless. Để giảm khả năng
// bị chặn: chạy headed (không phải headless), set locale/timezone Mỹ, và ghé
// trang chủ trước để có cookie/session giống người dùng thật rồi mới qua
// trang sản phẩm — không đảm bảo luôn qua được (bot-management ngày càng
// tinh vi), nhưng tăng cơ hội so với gọi thẳng URL.
// Chromium dùng wrapper hiện có; Firefox/WebKit dùng Playwright trực tiếp.
// Workflow deploy cài cả ba engine vào cùng PLAYWRIGHT_BROWSERS_PATH.
// 'chrome' dùng binary Google Chrome thật qua Playwright channel thay vì
// Chromium bundled (chromium-headless-shell) — fingerprint gần giống trình
// duyệt người dùng thật hơn, một số bot-management phân biệt được 2 loại này.
async function launchBrowser(engine, launchOpts) {
  try {
    if (engine === 'firefox') return await firefox.launch(launchOpts);
    if (engine === 'webkit') return await webkit.launch(launchOpts);
    if (engine === 'chrome') return await safeLaunch({ ...launchOpts, channel: 'chrome' });
    return await safeLaunch(launchOpts);
  } catch (error) {
    if (engine === 'chrome' && /Executable doesn'?t exist|distribution 'chrome' is not found|executable.*not found/i.test(error.message || '')) {
      throw new Error('Không tìm thấy Google Chrome trên máy chạy Xeko. Cài Google Chrome rồi thử lại.', { cause: error });
    }
    if (/Executable doesn'?t exist|Looks like Playwright was just installed/i.test(error.message || '')) {
      throw new Error(`Chưa cài trình duyệt ${engine} trên máy chạy Xeko. Cần chạy lại workflow deploy để cài đủ browser.`, { cause: error });
    }
    throw error;
  }
}

// Macy's (va cac web lon khac) co luc chan han 1 engine nhung engine khac lai
// qua duoc — tu dong doi sang Firefox / Chrome that neu engine dang dung bi
// chan, truoc khi bao loi han cho nguoi dung.
const FALLBACK_ENGINES = ['firefox', 'chrome'];

// Khi bị chặn hết mọi engine với proxy đang dùng, rất có thể chính IP đó bị
// site đánh dấu chứ không phải do trình duyệt — thử tiếp tối đa 2 proxy khác
// trong danh sách đã lưu (ưu tiên proxy còn hạn, bỏ trùng proxy đã thử) trước
// khi báo lỗi hẳn. Giới hạn 2 vì mỗi engine x mỗi proxy khi bị chặn đã tự chờ
// 15-20s rồi thử lại — xoay quá nhiều proxy sẽ khiến 1 lần lấy deal kéo dài
// nhiều phút.
const MAX_EXTRA_PROXIES = 2;

// Thuần hàm (test được không cần Playwright thật): proxy user đã chọn (hoặc
// không proxy) luôn thử trước, rồi tới tối đa `maxExtra` proxy khác từ pool.
function buildProxyAttempts(primaryProxyInput, pool, maxExtra = MAX_EXTRA_PROXIES) {
  const primary = typeof primaryProxyInput === 'string' ? primaryProxyInput.trim() : '';
  const seen = new Set(primary ? [primary] : []);
  const now = Date.now();
  const extras = (Array.isArray(pool) ? pool : [])
    .filter(p => p && p.host && p.port)
    .filter(p => !p.expirationDate || new Date(p.expirationDate).getTime() >= now)
    .map(p => p.user ? `${p.host}:${p.port}:${p.user}${p.pass ? ':' + p.pass : ''}` : `${p.host}:${p.port}`)
    .filter(s => {
      if (seen.has(s)) return false;
      seen.add(s);
      return true;
    });
  return [primary || undefined, ...extras.slice(0, maxExtra)];
}

async function getDeal(url, opts = {}) {
  ensureDealDir();
  const initialEngine = ['firefox', 'webkit', 'chrome'].includes(opts.engine) ? opts.engine : 'chromium';
  const proxyAttempts = buildProxyAttempts(opts.proxy, opts.proxyPool);
  let lastError;
  for (let p = 0; p < proxyAttempts.length; p++) {
    const proxy = parseProxy(proxyAttempts[p]) || undefined;
    // Chỉ proxy ĐẦU TIÊN mới thử đủ các engine; proxy dự phòng chỉ thử đúng
    // engine ban đầu, tránh nhân số lần thử lên quá nhiều.
    const engines = p === 0 ? [initialEngine, ...FALLBACK_ENGINES.filter(e => e !== initialEngine)] : [initialEngine];
    for (let i = 0; i < engines.length; i++) {
      try {
        return await attemptGetDeal(url, opts, engines[i], proxy);
      } catch (error) {
        lastError = error;
        if (!/có thể bị chặn bot/i.test(error.message || '')) throw error;
        const isLastEngine = i === engines.length - 1;
        const isLastProxy = p === proxyAttempts.length - 1;
        if (isLastEngine && isLastProxy) throw error;
        if (!isLastEngine) {
          logger.warn(`[get-deal] ${url} bị chặn với engine ${engines[i]}, tự đổi sang ${engines[i + 1]}...`);
        } else {
          logger.warn(`[get-deal] ${url} bị chặn với proxy #${p + 1}, tự đổi sang proxy #${p + 2}...`);
        }
      }
    }
  }
  throw lastError;
}

async function attemptGetDeal(url, opts, engine, proxy) {
  const browser = await launchBrowser(engine, { headless: false, proxy });
  try {
    const context = await browser.newContext({
      viewport: { width: 1366, height: 1600 },
      locale: 'en-US',
      timezoneId: 'America/New_York',
      extraHTTPHeaders: { 'Accept-Language': 'en-US,en;q=0.9' },
    });
    const page = await context.newPage();

    const homepage = homepageOf(url);
    if (homepage && homepage !== url) {
      try {
        await page.goto(homepage, { waitUntil: 'domcontentloaded', timeout: 45000 });
        await page.waitForTimeout(randomDelayMs(1500, 3000));
      } catch (e) {
        logger.warn(`[get-deal] mở trang chủ thất bại, bỏ qua bước khởi động: ${e.message}`);
      }
    }

    // Macy's (va cac web lon khac) dung bot-management: khi bi chan, trang tra ve
    // HTTP 403/503 voi mot trang "Access Denied" rong khong co gia/anh. Moi lan
    // request duoc cham diem rui ro rieng nen thu lai sau 1 khoang nghi ngan co
    // the qua duoc du lan truoc bi chan; neu van bi chan ca 2 lan moi bao loi.
    let mainResponse;
    let mainStatus;
    let navError = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      navError = null;
      mainResponse = null;
      try {
        mainResponse = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      } catch (e) {
        if (!ABORTED_NAV_ERROR.test(e.message || '')) throw e;
        navError = e;
      }
      await page.waitForTimeout(randomDelayMs(3000, 5000));
      mainStatus = mainResponse ? mainResponse.status() : null;
      if (!navError && (mainStatus === null || (mainStatus >= 200 && mainStatus < 300))) break;
      if (attempt < 2) {
        logger.warn(`[get-deal] ${url} ${navError ? 'bị huỷ ngang khi điều hướng (' + navError.message + ')' : 'trả về HTTP ' + mainStatus} ở lần ${attempt}, chờ rồi thử lại...`);
        await page.waitForTimeout(randomDelayMs(15000, 20000));
      }
    }
    if (navError || (mainStatus !== null && (mainStatus < 200 || mainStatus >= 300))) {
      const blockedTitle = await page.title().catch(() => '');
      const reason = navError ? `request bị huỷ ngang khi điều hướng (${navError.message})` : `HTTP ${mainStatus}${blockedTitle ? ': ' + blockedTitle : ''}`;
      throw new Error(`Trang trả về lỗi (${reason}) sau 2 lần thử — có thể bị chặn bot, hãy thử lại sau.`);
    }

    // Proxy (nhat la residential) thuong cham hon ket noi thang — trang co the
    // chua kip render xong khi het thoi gian cho ban dau. Neu body con gan nhu
    // trong, cho them 1 lan nua truoc khi chup/bo cuoc.
    let bodyText = await page.evaluate(() => document.body ? document.body.innerText : '').catch(() => '');
    if (bodyText.trim().length < 50) {
      await page.waitForTimeout(5000);
      bodyText = await page.evaluate(() => document.body ? document.body.innerText : '').catch(() => '');
    }

    const brand = await page.evaluate(require('./product-brand')).catch(() => '');
    const price = await extractPrice(page);
    const collected = opts.allColors ? await collectAllColorImages(page) : await collectGalleryImages(page);
    const { images, gallery, colors, swatchesFound, limited: colorsLimited } = collected;
    // Tạm thời: chẩn đoán ảnh lọt từ đâu khi gallery không tìm thấy thumbnail
    // nào (found=0) nhưng vẫn ra ảnh — xem ghi chú ở inspectPictureImages.
    const pictureImages = await page.evaluate(inspectPictureImages).catch(() => []);
    const jsonLdProducts = await page.evaluate(inspectJsonLd).catch(() => []);

    // Soft block: trang HTML chính trả về HTTP 200 bình thường (nên không rơi
    // vào cơ chế đổi proxy/engine ở trên) nhưng toàn bộ nội dung sản phẩm lại
    // trống — thường do 1 lệnh gọi dữ liệu riêng bên trong trang bị site chặn
    // theo IP mà page.goto không thấy lỗi gì. Khi CẢ 3 nguồn độc lập (giá,
    // ảnh, JSON-LD) đều không có gì, coi như bị chặn bot để được tự đổi
    // proxy/engine giống hệt lỗi HTTP 403/503, thay vì trả kết quả rỗng kèm
    // dòng chẩn đoán gây hiểu nhầm là site đổi khung ảnh.
    if (!price && !images.length && !jsonLdProducts.length) {
      throw new Error('Trang không có nội dung sản phẩm nào (giá/ảnh/JSON-LD đều trống) — có thể bị chặn bot, hãy thử lại sau.');
    }

    // Chỉ chạy khi gallery thật sự tìm được quá ít ảnh (site mới, khung ảnh
    // không khớp pattern nào đang có) — tránh tốn thời gian quét DOM không
    // cần thiết trên các site đã chạy ổn.
    const galleryDiag = images.length <= 2 ? await page.evaluate(diagnoseGalleryRoots).catch(() => null) : null;
    // Tạm thời: khi bật "lấy tất cả màu" nhưng không tìm được nút chọn màu
    // nào (swatchesFound=0), xem khu vực "Color" trên trang dùng markup gì để
    // chỉnh đúng bộ chọn trong collectAllColorImages (SWATCHES).
    const colorArea = opts.allColors ? await page.evaluate(inspectColorArea).catch(() => []) : undefined;
    // Tạm thời: khi gallery trả về nhiều ảnh bất thường, nghi polluted bởi 1
    // widget kiểu "Complete the Look" / "You may also like" mà `excluded`
    // trong product-images.js chưa biết tên class — xem từng ảnh nằm trong
    // khối nào trên trang để bổ sung đúng selector thay vì đoán mù.
    const imageAncestors = images.length > 8 ? await page.evaluate(inspectImageAncestors, images).catch(() => []) : undefined;

    const fileName = `${Date.now()}.png`;
    await page.screenshot({ path: path.join(DEAL_SCREENSHOT_DIR, fileName), fullPage: false });
    const pageTitle = await page.title().catch(() => null);

    // Nhiều site (Amazon...) trộn ảnh chụp thật sản phẩm với banner quảng
    // cáo/icon/ảnh trống ngay trong gallery chính thức — không selector nào
    // phân biệt được, nhờ AI nhìn ảnh phân loại. Fail-open: lỗi/timeout thì
    // coi như không ảnh nào cần loại, không chặn việc lấy deal.
    const { indices: irrelevantImages, status: irrelevantImagesStatus } = await findIrrelevantImages(images, pageTitle || brand).catch(() => ({ indices: [], status: 'threw-before-catch' }));

    // Thong tin debug — de biet trang thuc su tra ve gi (bi redirect, bi chan
    // bang ma loi, hay chi la chua render kip) thay vi doan mo qua anh chup.
    const debug = {
      gallery,
      colors,
      swatchesFound,
      colorsLimited,
      colorArea,
      imageAncestors,
      pictureImages,
      jsonLdProducts,
      galleryDiag,
      irrelevantImages,
      irrelevantImagesStatus,
      finalUrl: page.url(),
      httpStatus: mainResponse ? mainResponse.status() : null,
      pageTitle,
      bodyTextLength: bodyText.trim().length,
      bodyTextPreview: bodyText.trim().slice(0, 300),
    };

    logger.info(`[get-deal] ${url} (engine=${engine}) -> price=${price || '(không đọc được)'} debug=${JSON.stringify(debug)}`);
    return { brand, price, images, screenshotFile: fileName, debug: { ...debug, engine } };
  } finally {
    await browser.close();
  }
}

module.exports = { getDeal, buildProxyAttempts, DEAL_SCREENSHOT_DIR, ABORTED_NAV_ERROR };
