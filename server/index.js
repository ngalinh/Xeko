const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { PassThrough } = require('stream');
const { execFile } = require('child_process');
const config = require('./config/default');
const logger = require('./src/utils/logger');
const playwright = process.env.PLAYWRIGHT_LOCAL_URL
  ? require('./playwright-proxy')
  : require('./src/playwright/post');
const postLogger = require('./src/database/post-logger');
const messageTemplateStore = require('./src/database/message-template-store');
const seedStore = require('./src/database/seed-store');
const { mergeProductIntoPhoto } = require('./src/ai/gemini-image');
const { queuePost } = require('./src/utils/post-queue');
const { groupDelayMs } = require('./src/utils/post-delays');
const retryQueue = require('./src/utils/retry-queue');

const permissions = require('./src/utils/permissions');
const auth = require('./src/utils/auth');

const app = express();
app.use('/api/ctv', express.json({ limit: '6mb' }));
app.use(express.json());

// ===== GIT AUTO-COMMIT (debounce 30s) =====
// Dùng cho channels.json, saved-posts.json, profiles-meta.json — không dùng cho proxies.json (lưu ở local).
const REPO_ROOT = path.resolve(__dirname, '..');
let _dataCommitTimer = null;
function scheduleDataCommit(message) {
  if (_dataCommitTimer) clearTimeout(_dataCommitTimer);
  _dataCommitTimer = setTimeout(() => {
    _dataCommitTimer = null;
    const msg = message || 'chore: auto-save data';
    const dataFiles = ['data/channels.json', 'data/saved-posts.json', 'data/profiles-meta.json']
      .filter(f => fs.existsSync(path.join(REPO_ROOT, f)));
    if (!dataFiles.length) return;
    execFile('git', ['-C', REPO_ROOT, 'add', ...dataFiles], (err) => {
      if (err) return logger.warn(`git add data: ${err.message}`);
      execFile('git', ['-C', REPO_ROOT, 'diff', '--cached', '--quiet'], (diffErr) => {
        if (!diffErr) return; // nothing staged
        execFile('git', ['-C', REPO_ROOT, 'commit', '-m', msg], (cErr) => {
          if (cErr) return logger.warn(`git commit data: ${cErr.message}`);
          execFile('git', ['-C', REPO_ROOT, 'push', 'origin', 'HEAD'], (pErr) => {
            if (pErr) logger.warn(`git push data: ${pErr.message}`);
            else logger.info(`data auto-committed & pushed: ${msg}`);
          });
        });
      });
    });
  }, 30_000);
}

const apiKey = require('./src/utils/api-key');
apiKey.assertConfigured('remote server (index.js)');
const LOCAL_API_KEY = process.env.LOCAL_API_KEY;

// Auth gate: cần login basso.vn + được admin Xeko phân quyền mới được vào trang.
// /admin, /platform, /api/auth (basso.vn) đi route khác — chỉ chặn frontend Xeko.
// /api/me: frontend tự kiểm tra session — public.
// /api/register-local: local server tự xác thực bằng x-api-key — public.
const PUBLIC_PATHS = ['/health', '/api/me', '/api/register-local'];
app.use(async (req, res, next) => {
  if (req.method === 'OPTIONS') return next();
  if (PUBLIC_PATHS.includes(req.path)) return next();
  // Ảnh thumbnail không cần auth riêng — user đã login mới vào được app
  if (req.path.startsWith('/api/image/')) return next();

  // API endpoints: trả JSON 401/403
  if (req.path.startsWith('/api/')) {
    return auth.requireAuth(permissions)(req, res, next);
  }

  // Static: chặn truy cập index.html khi chưa login → redirect về trang login basso.vn
  // (file css/js khác không cần auth — đỡ phá UX của trang login)
  const needsGate = req.path === '/' || req.path === '/index.html' || req.path === '/ctv.html' || req.path.endsWith('/index.html');
  if (!needsGate) return next();
  const user = await auth.verifyBassoSession(req.headers.cookie || '');
  if (!user) {
    return res.redirect('/admin/login.html');
  }
  if (!permissions.hasAccess(user.email)) {
    return res
      .status(403)
      .send(`<!doctype html><meta charset="utf-8"><title>Chưa được phân quyền</title>
<style>body{font-family:system-ui;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f5f5f5}
.box{background:#fff;padding:40px;border-radius:12px;box-shadow:0 4px 20px rgba(0,0,0,.08);max-width:480px;text-align:center}
h1{color:#dc2626;margin:0 0 16px}p{color:#555;line-height:1.6}
.email{background:#f3f4f6;padding:8px 12px;border-radius:6px;font-family:monospace;display:inline-block;margin:8px 0}
a{color:#4f46e5;text-decoration:none}</style>
<div class="box"><h1>🔒 Chưa được phân quyền</h1>
<p>Tài khoản <span class="email">${user.email}</span> chưa được cấp quyền sử dụng Xeko.</p>
<p>Vui lòng liên hệ admin Xeko để được phân quyền.</p>
<p><a href="/admin/dashboard.html">← Quay lại basso.vn</a></p></div>`);
  }
  next();
});

// Early request logger cho các POST endpoint hay timeout / mất handle.
// Log NGAY sau khi auth pass, TRƯỚC multer + handler — để khi user báo "ko thấy
// chạy", ta phân biệt được:
//   - Có dòng [REQ] này mà không có [/api/post] queue job → multer fail/hang
//   - Không có dòng [REQ] này → request chưa tới Express (proxy/network cắt)
const _LOG_POST_PATHS = new Set(['/api/post', '/api/schedule', '/api/zalo/post']);
app.use((req, res, next) => {
  if (req.path.startsWith('/api/zalo/status/')) {
    logger.info(`[REQ] GET ${req.path} — ip=${req.ip}`);
  }
  if (req.method === 'POST' && _LOG_POST_PATHS.has(req.path)) {
    const len = req.headers['content-length'] || '?';
    const ua = (req.headers['user-agent'] || '').slice(0, 50);
    logger.info(`[REQ] POST ${req.path} — len=${len}, ip=${req.ip}, ua="${ua}"`);
  }
  next();
});

// HTML không được cache — browser và SW phải luôn fetch mới sau mỗi lần deploy.
app.use((req, res, next) => {
  if (req.path === '/' || req.path.endsWith('.html')) {
    res.set('Cache-Control', 'no-cache, no-store, must-revalidate');
  // sw.js: browser tự cache-bust (dùng conditional GET), nhưng proxy/CDN cần no-store
  } else if (req.path === '/sw.js') {
    res.set('Cache-Control', 'no-store');
  // API: dữ liệu động — không cache ở bất kỳ tầng nào (browser, CDN, nginx)
  } else if (req.path.startsWith('/api/')) {
    res.set('Cache-Control', 'no-store');
  }
  next();
});
// SW động: nhúng VERSION theo HASH NỘI DUNG của index.html + sw.js.
// Mỗi lần deploy đổi frontend → version đổi → trình duyệt thấy SW mới → tự cập nhật
// (không cần bump tay v##, hết cảnh "phải Ctrl+Shift+R").
let _swVerCache = { key: '', version: '' };
function _getBuildVersion() {
  const idxPath = path.join(__dirname, '../index.html');
  const swPath = path.join(__dirname, '../sw.js');
  let key = '';
  try {
    const a = fs.statSync(idxPath), b = fs.statSync(swPath);
    key = `${a.mtimeMs}:${a.size}:${b.mtimeMs}:${b.size}`;
  } catch { /* ignore */ }
  if (key && key === _swVerCache.key && _swVerCache.version) return _swVerCache.version;
  let version;
  try {
    const h = crypto.createHash('sha1');
    h.update(fs.readFileSync(idxPath));
    h.update(fs.readFileSync(swPath));
    version = 'xeko-' + h.digest('hex').slice(0, 12);
  } catch {
    version = 'xeko-' + Date.now().toString(36);
  }
  _swVerCache = { key, version };
  return version;
}

app.get('/sw.js', (req, res) => {
  try {
    let code = fs.readFileSync(path.join(__dirname, '../sw.js'), 'utf8');
    code = code.replace(/const VERSION = '[^']*';/, `const VERSION = '${_getBuildVersion()}';`);
    res.set('Content-Type', 'application/javascript; charset=utf-8');
    res.set('Cache-Control', 'no-store');
    res.set('Service-Worker-Allowed', '/');
    res.send(code);
  } catch (e) {
    res.status(500).send('// sw.js error');
  }
});

// Keep the diagnostic UI fresh, including when served under a gateway prefix.
app.get('/get-deal-test.html', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, '../get-deal-test.html'));
});

// Giữ UI chính + các file đi kèm API Lấy deal luôn mới — browser cache cứng
// các file này từng gây lỗi "Danh sách sản phẩm không hợp lệ." vì JS cũ
// (trước khi /api/get-deal, /api/get-category đổi sang job nền + poll) vẫn
// gọi đúng URL nhưng hiểu sai hình dạng response mới.
for (const file of ['index.html', 'product-deal.js', 'product-deal.css', 'category-deal.js']) {
  app.get('/' + file, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.sendFile(path.join(__dirname, '../' + file));
  });
}
app.get('/', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(__dirname, '../index.html'));
});

app.use(express.static(path.join(__dirname, '../')));

async function getFetch() {
  if (typeof fetch !== 'undefined') return fetch;
  const { default: nodeFetch } = await import('node-fetch');
  return nodeFetch;
}

// Multer: lưu ảnh upload vào temp/
const TEMP_DIR = path.resolve(__dirname, '../temp');
if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });

// Uploads persistent (thumbnail trong history). Temp files sau khi post xong
// được copy sang đây để browser xem lại được. Serve qua /api/image/*
// (nằm trong namespace /api nên chắc chắn được reverse proxy forward).
// Đặt trong data/ để dùng chung persistent volume với posts.db —
// tránh mất ảnh mỗi lần server redeploy (filesystem ephemeral).
const UPLOADS_DIR = process.env.XEKO_DATA_DIR
  ? path.join(path.resolve(process.env.XEKO_DATA_DIR), 'data/uploads')
  : path.resolve(__dirname, '../data/uploads');
if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });

app.get('/api/image/:date/:filename', async (req, res) => {
  const { date, filename } = req.params;
  // Chặn path traversal
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || /[/\\]/.test(filename)) {
    return res.status(400).send('Bad request');
  }
  const filePath = path.join(UPLOADS_DIR, date, filename);
  if (!filePath.startsWith(UPLOADS_DIR)) return res.status(400).send('Bad request');
  if (fs.existsSync(filePath)) return res.sendFile(filePath);

  // Proxy fallback: file không có local → thử fetch từ image server (nếu có cấu hình).
  // Không yêu cầu IMAGE_SERVER_PROXY_MODE vì khi file không tồn tại local thì
  // proxy là fallback hợp lý duy nhất.
  const IMAGE_SERVER_URL = (process.env.IMAGE_SERVER_URL || '').replace(/\/+$/, '');
  if (IMAGE_SERVER_URL) {
    try {
      const fetchFn = await getFetch();
      const upstream = await fetchFn(`${IMAGE_SERVER_URL}/img/${date}/${filename}`);
      if (!upstream.ok) return res.status(upstream.status).send('Not found');
      const ct = upstream.headers.get('content-type');
      if (ct) res.set('Content-Type', ct);
      const buf = Buffer.from(await upstream.arrayBuffer());
      return res.send(buf);
    } catch (e) {
      logger.warn(`/api/image proxy upstream fail: ${e.message}`);
      return res.status(502).send('Upstream error');
    }
  }
  return res.status(404).send('Not found');
});

// Lưu local — dùng trực tiếp khi chưa cấu hình IMAGE_SERVER_URL, hoặc làm
// fallback khi gọi VPS ảnh thất bại. URL trả về là path tương đối /api/image/...
function persistImagesLocal(imagePaths) {
  if (!imagePaths || !imagePaths.length) return [];
  const now = new Date();
  const dateDir = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const targetDir = path.join(UPLOADS_DIR, dateDir);
  if (!fs.existsSync(targetDir)) fs.mkdirSync(targetDir, { recursive: true });

  const urls = [];
  for (const p of imagePaths) {
    try {
      if (!fs.existsSync(p)) continue;
      const filename = path.basename(p);
      const target = path.join(targetDir, filename);
      fs.copyFileSync(p, target);
      urls.push(`/api/image/${dateDir}/${filename}`);
    } catch (e) {
      logger.error(`persistImagesLocal: ${e.message}`);
    }
  }
  return urls;
}

// Upload sang VPS ảnh phụ. Nếu IMAGE_SERVER_URL không set thì fallback local.
// Nếu upload fail (network, 5xx...) cũng fallback local — không để mất thumbnail.
//
// Circuit breaker: sau khi remote fail, tạm coi remote down trong 5 phút để
// tránh spam warn + tốn thời gian retry mỗi post. Hết cooldown sẽ probe lại.
const _remoteImgState = { downUntil: 0, lastWarnAt: 0 };
const REMOTE_COOLDOWN_MS = 5 * 60 * 1000;

async function persistImages(imagePaths) {
  if (!imagePaths || !imagePaths.length) return [];

  const IMAGE_SERVER_URL = (process.env.IMAGE_SERVER_URL || '').replace(/\/+$/, '');
  if (!IMAGE_SERVER_URL) return persistImagesLocal(imagePaths);

  const now = Date.now();
  if (_remoteImgState.downUntil > now) {
    // Im lặng fallback local trong cooldown — đã warn từ đầu chu kỳ
    return persistImagesLocal(imagePaths);
  }

  try {
    const fetchFn = await getFetch();
    const useNative = typeof fetch !== 'undefined';
    let form, headers;
    let appended = 0;

    if (useNative) {
      // Node 18+: dùng native FormData + Blob để content-length được set đúng
      form = new FormData();
      for (const p of imagePaths) {
        if (!fs.existsSync(p)) continue;
        const buf = fs.readFileSync(p);
        form.append('images', new Blob([buf]), path.basename(p));
        appended++;
      }
      headers = { 'x-api-key': process.env.IMAGE_SERVER_API_KEY || '' };
    } else {
      const FD = (await import('form-data')).default;
      form = new FD();
      for (const p of imagePaths) {
        if (!fs.existsSync(p)) continue;
        form.append('images', fs.createReadStream(p), { filename: path.basename(p) });
        appended++;
      }
      headers = { ...form.getHeaders(), 'x-api-key': process.env.IMAGE_SERVER_API_KEY || '' };
    }
    if (!appended) return [];

    const response = await fetchFn(`${IMAGE_SERVER_URL}/upload`, {
      method: 'POST',
      headers,
      body: form,
      signal: AbortSignal.timeout(60000), // 1 phút
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`HTTP ${response.status} ${text.slice(0, 200)}`);
    }
    const data = await response.json();
    if (!Array.isArray(data.urls)) throw new Error('Invalid response from image server');

    // Remote phục hồi sau cooldown — log để biết
    if (_remoteImgState.downUntil) {
      logger.info('persistImages: remote image server đã phục hồi');
      _remoteImgState.downUntil = 0;
    }

    // Luôn đổi relative URL (/img/...) sang /api/image/... để browser load qua
    // route của VPS chính. Absolute URL (khi PUBLIC_URL được set trên image server)
    // truyền qua nguyên vẹn — browser load thẳng từ image server public.
    return data.urls.map((u) => {
      const m = String(u).match(/\/img\/(\d{4}-\d{2}-\d{2})\/([^/?#]+)/);
      return m ? `/api/image/${m[1]}/${m[2]}` : u;
    });
  } catch (e) {
    // Mở circuit breaker — skip remote 5 phút tới, chỉ warn 1 lần
    _remoteImgState.downUntil = now + REMOTE_COOLDOWN_MS;
    if (now - _remoteImgState.lastWarnAt > REMOTE_COOLDOWN_MS) {
      logger.warn(`persistImages: remote down (${e.message}) → fallback local trong ${REMOTE_COOLDOWN_MS / 60000} phút`);
      _remoteImgState.lastWarnAt = now;
    }
    return persistImagesLocal(imagePaths);
  }
}

// Format mimetype mở rộng để chấp nhận ảnh từ iPhone (HEIC/HEIF) và webp
const ACCEPTED_IMAGE_EXTS = /\.(jpe?g|png|gif|webp|bmp|heic|heif)$/i;
// Số ảnh tối đa mỗi bài — đồng bộ với frontend (product-deal.js, category-deal.js) và image-server.
const MAX_POST_IMAGES = 30;
const upload = multer({
  storage: multer.diskStorage({
    destination: TEMP_DIR,
    filename: (req, file, cb) => {
      const ext = path.extname(file.originalname) || '.jpg';
      cb(null, `${Date.now()}_${Math.random().toString(36).slice(2)}${ext}`);
    },
  }),
  limits: {
    fileSize: 25 * 1024 * 1024, // 25MB/ảnh — iPhone HD photo thường <15MB
    files: MAX_POST_IMAGES,      // tối đa ảnh/bài
  },
  fileFilter: (req, file, cb) => {
    // Một số iPhone export với mimetype 'application/octet-stream' — fallback
    // check theo phần mở rộng để vẫn nhận được ảnh
    if (file.mimetype.startsWith('image/') || ACCEPTED_IMAGE_EXTS.test(file.originalname)) {
      cb(null, true);
    } else {
      cb(new Error(`File "${file.originalname}" không phải ảnh (${file.mimetype})`));
    }
  },
});

// Đếm số bài FB đã đăng trong ngày — TÁCH RIÊNG theo từng profile để mỗi tài
// khoản có hạn mức độc lập (trước đây dùng 1 biến chung cho mọi profile nên
// chạy nhiều account là mau chạm trần, chặn cả các profile chưa đăng gì).
let postCounts = {};            // profileKey → số bài đã đăng hôm nay
let lastResetDate = new Date().toDateString();

function checkDailyReset() {
  const today = new Date().toDateString();
  if (today !== lastResetDate) {
    postCounts = {};
    lastResetDate = today;
  }
}

function getPostCount(profileKey) {
  return postCounts[profileKey || ''] || 0;
}
function incPostCount(profileKey) {
  const k = profileKey || '';
  postCounts[k] = (postCounts[k] || 0) + 1;
  return postCounts[k];
}

function cleanupFiles(files) {
  for (const f of files) {
    try { fs.unlinkSync(f); } catch {}
  }
}

// Dọn rác mồ côi trong temp/ (zalo_job_*, retry_*, file upload lẻ) sót lại khi
// server crash/restart giữa chừng, trước khi job/retry tự dọn kịp — tránh đầy ổ
// đĩa VPS theo thời gian. Ngưỡng 24h cao hơn hẳn thời gian chờ retry dài nhất
// (tối đa ~5 lần x tới 1h rate-limit/lần, xem retry-queue.js) nên không đụng
// vào job/retry đang thực sự chờ.
function cleanupOrphanedTemp() {
  const MAX_AGE_MS = 24 * 60 * 60 * 1000;
  let entries;
  try { entries = fs.readdirSync(TEMP_DIR); } catch { return; }
  for (const name of entries) {
    const p = path.join(TEMP_DIR, name);
    try {
      if (Date.now() - fs.statSync(p).mtimeMs < MAX_AGE_MS) continue;
      fs.rmSync(p, { recursive: true, force: true });
      logger.info(`[cleanup-temp] đã dọn rác cũ: ${name}`);
    } catch (e) {
      logger.error(`[cleanup-temp] lỗi dọn ${name}: ${e.message}`);
    }
  }
}
cleanupOrphanedTemp();
setInterval(cleanupOrphanedTemp, 60 * 60 * 1000);

// ===== CTV: import links → AI qualification → personal Messenger invitation =====
require('./src/ctv/routes').mountCtv(app, { remote: true, getLocalUrl, apiKey: LOCAL_API_KEY, permissions });

// ===== API =====

// Chon profile
app.post('/api/profile', async (req, res) => {
  const { profile } = req.body;

  if (getLocalUrl()) {
    try {
      const LOCAL_URL = getLocalUrl();
      const API_KEY = LOCAL_API_KEY;
      const fetchFn = await getFetch();
      const response = await fetchFn(`${LOCAL_URL}/api/profile`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': API_KEY },
        body: JSON.stringify({ profile }),
      });
      const data = await response.json();
      if (!response.ok) return res.status(response.status).json(data);
      playwright.setProfile(profile);
      return res.json({ success: true, name: data.name || profile });
    } catch (e) {
      return res.status(500).json({ error: `Không thể kết nối local server: ${e.message}` });
    }
  }

  try {
    const p = playwright.setProfile(profile);
    res.json({ success: true, name: p.name || profile });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Dọn pending rows cũ còn sót từ lần khởi động trước (server crash / kill)
postLogger.cleanupStalePending();

// Định kỳ mỗi 10 phút: mark pending posts > 10 phút là failed (timeout)
setInterval(() => {
  const active = [...postJobs].filter(([, job]) => job.status === 'pending').map(([id]) => id);
  // Healthy worker heartbeats protect queued Zalo jobs, however old their DB row.
  for (const [id, meta] of _pendingZaloLogs) {
    if (Date.now() - (meta.lastSeenAt || meta.ts) < 10 * 60 * 1000) active.push(id);
  }
  postLogger.markTimedOutPending(10 * 60 * 1000, active);
}, 10 * 60 * 1000);

// Job queue: post chạy async để tránh reverse proxy timeout ở ~60s.
// Browser POST /api/post → trả ngay {jobId}, rồi polling /api/job/:id.
const postJobs = new Map();

// pendingLogId của các bài user bấm "Dừng" khi còn đang chờ trong hàng đợi (chưa chạy tới
// Playwright). Job kiểm tra Set này ngay trước khi thực thi để bỏ qua, không đăng nữa.
// Nếu bài đã bắt đầu chạy trình duyệt thì không có cách nào ngắt giữa chừng — trường hợp đó
// Set này không còn tác dụng, thao tác trên nền tảng vẫn tiếp tục chạy tới khi xong.
const cancelledPendingIds = new Set();

// Cho job "Đăng tất cả" / "Đăng tất cả Group" (target=all/allgroup): 1 job này đăng tuần tự
// nhiều group trong CÙNG 1 request, không pre-insert pending DB row theo từng group nên
// không dùng được cơ chế cancelledPendingIds ở trên. jobId bị dừng sẽ được thêm vào Set này;
// vòng lặp trong executePost() kiểm tra trước khi đăng lên group KẾ TIẾP để dừng sớm — group
// đang đăng dở (đã bắt đầu thao tác trình duyệt) vẫn đăng xong bình thường.
const cancelledJobIds = new Set();
// jobId → profile key, chỉ dùng để permission-scope endpoint hủy job all/allgroup ở dưới
// (giống cancelledPendingIds nhưng job này không có DB row để tra profile).
const jobProfileMap = new Map();
// jobId → email người tạo job — cho phép người tạo tự dừng job của mình dù không có quyền
// profile, cùng cơ chế owner_email ở post_logs (job all/allgroup không có DB row).
const jobOwnerMap = new Map();

// Chrome của máy đăng bài có thể bị đóng/crash GIỮA LÚC Playwright đang await
// (vd page.goto/page.click) — CDP không phải lúc nào cũng reject ngay, có thể
// treo vô thời hạn. executePost() treo mãi → postJobs giữ status='pending' mãi
// → markTimedOutPending() (post-logger.js, quét mỗi 10 phút) coi job này vẫn
// "còn sống" nên KHÔNG BAO GIỜ đánh dấu "Cần kiểm tra" được (đúng lỗi thật gặp:
// dòng kẹt mãi ở "Đang đăng"), và vì post-queue.js serialize theo profile, job
// treo còn chặn LUÔN mọi bài đăng sau của profile đó. Đặt trần thời gian cứng
// quanh executePost() để promise LUÔN settle, bất kể Playwright có treo hay
// không — bài gốc vẫn có thể tiếp tục chạy ngầm (không hủy được browser đang
// treo), nhưng hàng đợi và trạng thái DB không còn bị kẹt theo.
function withJobTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(
      `Timeout - quá ${Math.round(ms / 60000)} phút không có phản hồi từ máy đăng bài (${label}). Trình duyệt có thể đã bị đóng/treo giữa chừng — kiểm tra Facebook thủ công trước khi đăng lại để tránh trùng bài.`
    )), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
const SINGLE_POST_TIMEOUT_MS = 10 * 60 * 1000; // 1 kênh: vài phút là cùng, 10 phút đã rất dư.
const MULTI_POST_TIMEOUT_MS = 45 * 60 * 1000; // "Đăng tất cả"/"tất cả Group": nhiều kênh, có delay giữa mỗi kênh.

function createJob() {
  const id = crypto.randomBytes(8).toString('hex');
  postJobs.set(id, { status: 'pending', createdAt: Date.now() });
  return id;
}

// SSE: push job result ngay về browser — không cần chờ poll cycle
const _sseClients = new Set();

function sseNotify(jobId, status, result, error) {
  if (_sseClients.size === 0) return;
  const data = `data: ${JSON.stringify({ jobId, status, result: result || null, error: error || null })}\n\n`;
  for (const res of _sseClients) {
    try { res.write(data); } catch { _sseClients.delete(res); }
  }
}

function setJobResult(id, result) {
  const success = result && result.success;
  logger.info(`[setJobResult] job=${id} success=${success} postUrl=${(result && result.postUrl) || '(none)'}`);
  postJobs.set(id, { status: 'done', result, createdAt: Date.now() });
  sseNotify(id, 'done', result, null);
}

function setJobError(id, message) {
  logger.info(`[setJobError] job=${id} error=${message}`);
  postJobs.set(id, { status: 'failed', error: message, createdAt: Date.now() });
  sseNotify(id, 'failed', null, message);
}

// Dọn job cũ mỗi giờ
setInterval(() => {
  const now = Date.now();
  for (const [id, job] of postJobs) {
    if (job.status !== 'pending' && now - job.createdAt > 3600_000) postJobs.delete(id);
  }
}, 3600_000);

async function executePost({ profile, profileDisplayName, message, target, groupId, groupKeywords, imagePaths, imageUrls, batchId, pendingLogId = null, jobId: _jobId = null, website = null, _retryAttempt = 0 }) {
  if (profile) await playwright.setProfile(profile);

  // Snapshot 1 lần ngay đầu — không gọi getActiveProfile() sau await (global có thể bị đổi)
  const _pData = playwright.getActiveProfile();
  const profileKey  = profile || _pData.key || '';
  // Prefer display name sent from frontend (most reliable), fall back to server-resolved name
  const profileName = profileDisplayName || _pData.name || profileKey;

  if (!batchId) batchId = crypto.randomUUID();

  // Truyền xuống playwright để kiểm tra NGAY TRƯỚC khi bấm nút Đăng thật trên Facebook —
  // đây là điểm cuối cùng còn ngăn được bài SAI nội dung lên thật (mở dialog/nhập ảnh/nhập
  // text vẫn chạy hết vì chưa lộ ra ngoài, chỉ chặn đúng lúc submit).
  const shouldCancel = () => (pendingLogId != null && cancelledPendingIds.has(pendingLogId))
    || (_jobId != null && cancelledJobIds.has(_jobId));

  // Helper: dùng completePendingPost nếu có pendingLogId, fallback về job_id, rồi mới logPost
  const _doLog = (logArgs, result, groupName) => {
    // Job có pendingLogId đã bị dừng: DB row được endpoint /api/pending/:id/cancel đánh dấu
    // "Đã dừng" NGAY lúc bấm nút, không cần (và không nên) ghi đè/log thêm ở đây.
    if (result && result.cancelled && pendingLogId != null) return;
    // Gắn website (metadata) vào mọi bản ghi mới. Với single-target (pendingLogId)
    // website đã lưu sẵn ở pending row nên completePendingPost giữ nguyên.
    if (website != null && logArgs && logArgs.website === undefined) logArgs.website = website;
    // --- Auto-retry khi bị rate-limit (HTTP 429 từ local server) ---
    // Thay vì đánh dấu Failed, hẹn tự đăng lại sau cửa sổ rate-limit.
    if (retryQueue.isRateLimited(result) && pendingLogId) {
      if (_retryAttempt < retryQueue.MAX_RETRIES) {
        const attempt = _retryAttempt + 1;
        const { retryAt } = retryQueue.schedule({
          postLogId: pendingLogId,
          retryAfterMs: result.retryAfterMs,
          attempt,
          args: { profile: profileKey, profileDisplayName, message, target, groupId, groupKeywords, imageUrls, batchId, website },
          imagePaths,
        });
        const hhmm = new Date(retryAt).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Ho_Chi_Minh' });
        const waitMsg = `${result.error || 'Chạm giới hạn đăng bài'} — tự đăng lại lúc ${hhmm} (lần ${attempt}/${retryQueue.MAX_RETRIES}).`;
        postLogger.markRetryWaiting(pendingLogId, { error: waitMsg, retryAt, retryCount: attempt });
        logger.info(`[job] post_log=${pendingLogId} bị rate-limit → ${waitMsg}`);
        return;
      }
      // Hết lượt đăng lại → ghi Failed kèm chú thích
      result = { ...result, error: `${result.error || 'Chạm giới hạn đăng bài'} (đã tự đăng lại ${retryQueue.MAX_RETRIES} lần vẫn bị chặn)` };
    }

    // Khi đang đăng lại, row đang ở success=2 → cập nhật trực tiếp theo id
    // (completePendingPost chỉ match success=-1 nên không xử lý được).
    if (_retryAttempt > 0 && pendingLogId) {
      const upd = postLogger.completePostById(pendingLogId, { success: result.success, error: result.error, postUrl: result.postUrl, groupName, profile: profileKey, profileName });
      if (upd && upd.changes > 0) return;
    }
    if (pendingLogId) {
      const upd = postLogger.completePendingPost(pendingLogId, { success: result.success, error: result.error, postUrl: result.postUrl, groupName, profile: profileKey, profileName });
      if (upd && upd.changes > 0) return;
      // 0 changes → row bị markTimedOut hoặc id sai → thử bằng job_id
      if (_jobId) {
        const upd2 = postLogger.completePendingByJobId(_jobId, { success: result.success, error: result.error, postUrl: result.postUrl, profile: profileKey, profileName });
        if (upd2 && upd2.changes > 0) return;
      }
    }
    postLogger.logPost(logArgs);
  };

  // Đăng lên cá nhân + tất cả group (multi-target, không dùng pendingLogId)
  if (target === 'all') {
    const results = [];
    // Bấm "⏹ Dừng" trên Dashboard giữa lúc đang đăng nhiều nơi → dừng NGAY trước bài đầu
    // tiên (chưa gọi Playwright).
    if (_jobId && cancelledJobIds.has(_jobId)) return { results, cancelled: true };
    if (getPostCount(profileKey) < config.posting.maxPostsPerDay) {
      logger.info('Đang đăng lên FB cá nhân...');
      const r = await playwright.postToPersonal(message, imagePaths, shouldCancel);
      incPostCount(profileKey);
      postLogger.logPost({ profile: profileKey, profileName, platform: 'facebook', target: 'personal', message, imageCount: imagePaths.length, success: r.success, error: r.error, postUrl: r.postUrl, source: 'web', images: imageUrls, batchId, website });
      results.push({ target: 'FB Cá nhân', success: r.success, postUrl: r.postUrl, screenshot: !!r.screenshot, error: r.error });
      await new Promise(res => setTimeout(res, groupDelayMs()));
    }

    const groups = Object.values(config.groups);
    for (const group of groups) {
      // Kiểm tra trước khi đăng lên group KẾ TIẾP — group đang đăng dở (đã bắt đầu thao
      // tác trình duyệt ở lượt trước) không thể ngắt giữa chừng, nhưng các group CHƯA tới
      // lượt sẽ bị bỏ qua hẳn khi phát hiện đã bị dừng.
      if (_jobId && cancelledJobIds.has(_jobId)) { logger.info(`[job ${_jobId}] đã bị dừng — bỏ qua các group còn lại`); break; }
      if (getPostCount(profileKey) >= config.posting.maxPostsPerDay) break;
      logger.info(`Đang đăng lên ${group.name}...`);
      const r = await playwright.postToGroup(group.id, message, imagePaths, shouldCancel);
      incPostCount(profileKey);
      postLogger.logPost({ profile: profileKey, profileName, platform: 'facebook', target: 'group', groupName: group.name, groupId: group.id, message, imageCount: imagePaths.length, success: r.success, error: r.error, postUrl: r.postUrl, source: 'web', images: imageUrls, batchId, website });
      results.push({ target: group.name, success: r.success, postUrl: r.postUrl, screenshot: !!r.screenshot, error: r.error });
      if (groups.indexOf(group) < groups.length - 1) {
        await new Promise(res => setTimeout(res, groupDelayMs()));
      }
    }
    return { results };
  }

  if (target === 'allgroup') {
    const groups = Object.values(config.groups);
    const results = [];
    for (const group of groups) {
      if (_jobId && cancelledJobIds.has(_jobId)) { logger.info(`[job ${_jobId}] đã bị dừng — bỏ qua các group còn lại`); break; }
      if (getPostCount(profileKey) >= config.posting.maxPostsPerDay) break;
      logger.info(`Đang đăng lên ${group.name}...`);
      const r = await playwright.postToGroup(group.id, message, imagePaths, shouldCancel);
      incPostCount(profileKey);
      postLogger.logPost({ profile: profileKey, profileName, platform: 'facebook', target: 'group', groupName: group.name, groupId: group.id, message, imageCount: imagePaths.length, success: r.success, error: r.error, postUrl: r.postUrl, source: 'web', images: imageUrls, batchId, website });
      results.push({ target: group.name, success: r.success, postUrl: r.postUrl, screenshot: !!r.screenshot, error: r.error });
      if (groups.indexOf(group) < groups.length - 1) {
        await new Promise(res => setTimeout(res, groupDelayMs()));
      }
    }
    return { results };
  }

  if (target === 'shortcut') {
    const group = config.groups[groupId];
    const r = await playwright.postToGroup(group.id, message, imagePaths, shouldCancel);
    incPostCount(profileKey);
    _doLog({ profile: profileKey, profileName, platform: 'facebook', target: 'group', groupName: group.name, groupId: group.id, message, imageCount: imagePaths.length, success: r.success, error: r.error, postUrl: r.postUrl, source: 'web', images: imageUrls, batchId }, r);
    return { success: r.success, postUrl: r.postUrl, screenshot: !!r.screenshot, error: r.error };
  }

  if (target === 'group') {
    const r = await playwright.postToGroup(groupId, message, imagePaths, shouldCancel);
    incPostCount(profileKey);
    _doLog({ profile: profileKey, profileName, platform: 'facebook', target: 'group', groupId, message, imageCount: imagePaths.length, success: r.success, error: r.error, postUrl: r.postUrl, source: 'web', images: imageUrls, batchId }, r);
    return { success: r.success, postUrl: r.postUrl, screenshot: !!r.screenshot, error: r.error };
  }

  if (target === 'page') {
    const pageInfo = (loadChannels().fbPages || []).find(p => String(p.id) === String(groupId));
    const r = await playwright.postToPage(groupId, message, imagePaths, pageInfo?.name || null, shouldCancel);
    incPostCount(profileKey);
    _doLog({ profile: profileKey, profileName, platform: 'facebook', target: 'page', groupId, message, imageCount: imagePaths.length, success: r.success, error: r.error, postUrl: r.postUrl, source: 'web', images: imageUrls, batchId }, r);
    return { success: r.success, postUrl: r.postUrl, screenshot: !!r.screenshot, error: r.error };
  }

  // personal + chia sẻ lên nhóm trong 1 bài đăng
  if (target === 'personal-share-groups') {
    const keywords = Array.isArray(groupKeywords) ? groupKeywords : [];
    if (keywords.length === 0) {
      // Không có nhóm → fallback đăng cá nhân thường
      const r = await playwright.postToPersonal(message, imagePaths, shouldCancel);
      incPostCount(profileKey);
      _doLog({ profile: profileKey, profileName, platform: 'facebook', target: 'personal', message, imageCount: imagePaths.length, success: r.success, error: r.error, postUrl: r.postUrl, source: 'web', images: imageUrls, batchId }, r);
      return { success: r.success, postUrl: r.postUrl, screenshot: !!r.screenshot, error: r.error };
    }
    const r = await playwright.postPersonalAndShareToGroups(message, imagePaths, keywords, shouldCancel);
    incPostCount(profileKey);
    const sharedGroupNames = Array.isArray(r.sharedGroups) ? r.sharedGroups : [];
    const missedGroupNames = Array.isArray(r.missedGroups) ? r.missedGroups : [];
    const groupNameVal = (sharedGroupNames.length || missedGroupNames.length) ? JSON.stringify({ ok: sharedGroupNames, miss: missedGroupNames }) : null;
    _doLog({ profile: profileKey, profileName, platform: 'facebook', target: 'personal+groups', groupName: groupNameVal, message, imageCount: imagePaths.length, success: r.success, error: r.error, postUrl: r.postUrl, source: 'web', images: imageUrls, batchId }, r, groupNameVal);
    return { success: r.success, postUrl: r.postUrl, screenshot: !!r.screenshot, error: r.error, sharedGroups: sharedGroupNames, missedGroups: missedGroupNames };
  }

  // personal (default)
  const r = await playwright.postToPersonal(message, imagePaths, shouldCancel);
  incPostCount(profileKey);
  _doLog({ profile: profileKey, profileName, platform: 'facebook', target: 'personal', message, imageCount: imagePaths.length, success: r.success, error: r.error, postUrl: r.postUrl, source: 'web', images: imageUrls, batchId }, r);
  return { success: r.success, postUrl: r.postUrl, screenshot: !!r.screenshot, error: r.error };
}

// Runner cho retry-queue: dựng lại executePost từ record đã lưu để đăng lại.
// executePost sẽ tự cập nhật row post_logs (qua _doLog) và hẹn tiếp nếu vẫn bị chặn.
async function runRetry(record) {
  const a = record.args || {};
  logger.info(`[retry] đăng lại post_log=${record.postLogId} (lần ${record.attempt}) — target=${a.target}, ảnh=${(record.imagePaths || []).length}`);
  return withJobTimeout(executePost({
    profile: a.profile,
    profileDisplayName: a.profileDisplayName,
    message: a.message,
    target: a.target,
    groupId: a.groupId,
    groupKeywords: a.groupKeywords,
    imagePaths: record.imagePaths || [],
    imageUrls: a.imageUrls || [],
    batchId: a.batchId,
    website: a.website || null,
    pendingLogId: record.postLogId,
    jobId: null,
    _retryAttempt: record.attempt,
  }), SINGLE_POST_TIMEOUT_MS, 'retry');
}

// Dang bai (async job)
app.post('/api/post', upload.array('images', MAX_POST_IMAGES), async (req, res) => {
  checkDailyReset();

  const { message, target, groupId, profile, profileDisplayName, batchId, website } = req.body;
  const imagePaths = (req.files || []).map(f => f.path);

  // groupKeywords gửi qua multipart dưới dạng JSON string (target=personal-share-groups)
  let groupKeywords = [];
  if (req.body.groupKeywords) {
    try {
      const parsed = JSON.parse(req.body.groupKeywords);
      if (Array.isArray(parsed)) groupKeywords = parsed.map(k => String(k).trim()).filter(Boolean);
    } catch {
      cleanupFiles(imagePaths);
      return res.status(400).json({ error: 'groupKeywords phải là JSON array hợp lệ' });
    }
  }

  // Kiem tra nhanh (sync) — trả lỗi luôn nếu sai.
  // KHÔNG được setProfile ở đây vì race với job đang chạy: nhiều request POST /api/post
  // song song (dashboard "đăng 7 nơi") sẽ liên tục đè global activeProfile, khiến job
  // đang await page.goto() đọc nhầm profile khác khi resume → fail openCreatePost.
  if (profile) {
    if (!playwright.profileExists(profile)) {
      cleanupFiles(imagePaths);
      return res.status(400).json({ error: `Profile "${profile}" không tồn tại — thêm tài khoản trong UI Web trước.` });
    }
  } else {
    try { playwright.getActiveProfile(); }
    catch {
      cleanupFiles(imagePaths);
      return res.status(400).json({ error: 'Chưa chọn profile!' });
    }
  }

  // Trần đăng/ngày tính RIÊNG theo profile sẽ thực sự đăng (profile truyền lên,
  // hoặc profile active nếu không truyền). Hết quota profile này không chặn profile khác.
  let _gateProfileKey = profile;
  if (!_gateProfileKey) {
    try { _gateProfileKey = playwright.getActiveProfile().key || ''; } catch { _gateProfileKey = ''; }
  }
  if (getPostCount(_gateProfileKey) >= config.posting.maxPostsPerDay) {
    cleanupFiles(imagePaths);
    return res.json({ error: `Đã đạt giới hạn ${config.posting.maxPostsPerDay} bài/ngày cho profile này.`, limitReached: true });
  }

  if (target === 'shortcut' && !config.groups[groupId]) {
    cleanupFiles(imagePaths);
    return res.status(400).json({ error: `Group "${groupId}" không tồn tại` });
  }

  // Copy ảnh sang uploads/ (persistent) để DB log URL + browser render thumbnail
  // sau này. File gốc trong temp/ vẫn giữ để Playwright dùng, dọn ở finally.
  const imageUrls = await persistImages(imagePaths);

  // Pre-insert pending row cho single-target jobs để dashboard có thể show "Đang đăng" ngay
  // và cập nhật trạng thái khi xong — không cần in-memory _activeRepostJobs.
  const isSingleTarget = target !== 'all' && target !== 'allgroup';
  let pendingLogId = null;
  if (isSingleTarget) {
    const pendingTarget = target === 'personal-share-groups' ? 'personal+groups' : (target || 'personal');
    const pendingGroupId = (target === 'group' || target === 'page') ? groupId : (target === 'shortcut' ? groupId : null);
    const pendingGroupName = target === 'shortcut' ? (config.groups[groupId]?.name || null) : null;
    const jobId = createJob();
    pendingLogId = postLogger.insertPendingPost({
      profile: profile || '',
      profileName: profileDisplayName || profile || '',
      platform: 'facebook',
      target: pendingTarget,
      groupName: pendingGroupName,
      groupId: pendingGroupId || null,
      message,
      imageCount: imagePaths.length,
      source: 'web',
      images: imageUrls,
      batchId,
      jobId,
      website,
      ownerEmail: req.user && req.user.email,
    });
    res.json({ jobId, status: 'pending', pendingLogId });

    const targetDesc = target === 'group' ? `group:${groupId}` : (target || 'personal');
    logger.info(`[/api/post] queue job ${jobId} — profile=${profile || '(active)'}, target=${targetDesc}, images=${imagePaths.length}, batch=${batchId || '-'}, pendingLogId=${pendingLogId}`);
    const tQueued = Date.now();

    queuePost(() => {
      // Bài đã bị bấm "Dừng" trong lúc còn chờ ở hàng đợi → bỏ qua hẳn, không gọi Playwright.
      if (cancelledPendingIds.delete(pendingLogId)) {
        logger.info(`[job ${jobId}] đã bị dừng trước khi chạy — bỏ qua, không đăng`);
        return Promise.resolve({ success: false, error: 'Đã dừng theo yêu cầu người dùng', cancelled: true });
      }
      const tStart = Date.now();
      logger.info(`[job ${jobId}] start (waited ${tStart - tQueued}ms in queue) — profile=${profile || '(active)'}, target=${targetDesc}`);
      return withJobTimeout(
        executePost({ profile, profileDisplayName, message, target, groupId, groupKeywords, imagePaths, imageUrls, batchId, pendingLogId, jobId, website }),
        SINGLE_POST_TIMEOUT_MS, 'single target',
      ).finally(() => logger.info(`[job ${jobId}] done in ${Date.now() - tStart}ms`));
    }, _gateProfileKey)
      .then(result => setJobResult(jobId, result))
      .catch(error => {
        logger.error(`[job ${jobId}] FAILED: ${error.message}`);
        postLogger.completePendingPost(pendingLogId, { success: false, error: error.message });
        setJobError(jobId, error.message);
      })
      .finally(() => cleanupFiles(imagePaths));
    return;
  }

  // Multi-target jobs (all / allgroup): không pre-insert, dùng in-memory _activeRepostJobs như cũ
  const jobId = createJob();
  jobProfileMap.set(jobId, _gateProfileKey);
  jobOwnerMap.set(jobId, req.user && req.user.email);
  res.json({ jobId, status: 'pending' });

  const targetDesc = target === 'group' ? `group:${groupId}` : (target || 'personal');
  logger.info(`[/api/post] queue job ${jobId} — profile=${profile || '(active)'}, target=${targetDesc}, images=${imagePaths.length}, batch=${batchId || '-'}`);
  const tQueued = Date.now();

  // Serialize this account; other accounts can run concurrently.
  queuePost(() => {
    const tStart = Date.now();
    logger.info(`[job ${jobId}] start (waited ${tStart - tQueued}ms in queue) — profile=${profile || '(active)'}, target=${targetDesc}`);
    return withJobTimeout(
      executePost({ profile, profileDisplayName, message, target, groupId, groupKeywords, imagePaths, imageUrls, batchId, jobId, website }),
      MULTI_POST_TIMEOUT_MS, 'multi target: ' + target,
    ).finally(() => logger.info(`[job ${jobId}] done in ${Date.now() - tStart}ms`));
  }, _gateProfileKey)
    .then(result => setJobResult(jobId, result))
    .catch(error => {
      logger.error(`[job ${jobId}] FAILED: ${error.message}`);
      setJobError(jobId, error.message);
    })
    .finally(() => {
      cancelledJobIds.delete(jobId);
      jobProfileMap.delete(jobId);
      jobOwnerMap.delete(jobId);
      cleanupFiles(imagePaths);
    });
});

app.get('/api/job/:id', (req, res) => {
  const job = postJobs.get(req.params.id);
  if (!job) {
    logger.warn(`[api/job] ${req.params.id} → 404 (not found)`);
    return res.status(404).json({ error: 'Job không tồn tại hoặc đã hết hạn' });
  }
  if (job.status !== 'pending') {
    logger.info(`[api/job] ${req.params.id} → ${job.status}`);
  }
  res.json(job);
});

// SSE: browser subscribe để nhận job result ngay khi Playwright xong
// Auth được xử lý bởi global middleware (/api/* → auth.requireAuth(permissions))
app.get('/api/job-events', (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-store',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no', // tắt nginx/proxy buffering
  });
  res.flushHeaders();
  res.write(': connected\n\n');

  const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch {} }, 25000);
  _sseClients.add(res);

  req.on('close', () => {
    clearInterval(ping);
    _sseClients.delete(res);
  });
});

// ===== SCRAPE: Lấy nội dung + ảnh từ link bài viết FB — ASYNC JOB =====
// POST body: { url, profile? }
// Trả {jobId} ngay; poll /api/job/:id để lấy { text, imageUrls }
// Tunnel mode: playwright module là playwright-proxy.js → scrapePost() tự gọi local + poll
app.post('/api/fb-scrape', async (req, res) => {
  const { url, profile } = req.body;
  if (!url) return res.status(400).json({ error: 'Thiếu url bài viết' });

  if (profile) {
    if (!playwright.profileExists(profile)) {
      return res.status(400).json({ error: `Profile "${profile}" không tồn tại` });
    }
  } else {
    try { playwright.getActiveProfile(); } catch {
      return res.status(400).json({ error: 'Chưa chọn profile!' });
    }
  }

  const jobId = createJob();
  res.json({ jobId, status: 'pending' });
  logger.info(`[fb-scrape] job ${jobId} — profile=${profile || '(active)'}, url=${url}`);

  queuePost(async () => {
    try {
      if (profile) await playwright.setProfile(profile);
      const result = await playwright.scrapePost(url);
      setJobResult(jobId, {
        success: result.success,
        type: result.type || null,
        text: result.text || '',
        imageUrls: result.imageUrls || [],
        timestamp: result.timestamp || null,
        error: result.error,
      });
    } catch (e) {
      logger.error(`[fb-scrape] job ${jobId} FAILED: ${e.message}`);
      setJobError(jobId, e.message);
    }
  }, profile || playwright.getActiveProfile().key);
});

// ===== RESEARCH NỘI BỘ: lấy ảnh từ 1 link bài viết RedNote (Xiaohongshu) =====
// Không cần login/profile — bài public. Dùng Playwright riêng (không qua
// profile Facebook/Instagram) nên chạy trực tiếp tại đây, không proxy về máy local.
app.post('/api/rednote/fetch-images', async (req, res) => {
  const { url } = req.body;
  if (!url) return res.status(400).json({ error: 'Thiếu url bài viết' });

  const jobId = createJob();
  res.json({ jobId, status: 'pending' });
  logger.info(`[rednote] job ${jobId} — url=${url}`);

  queuePost(async () => {
    try {
      const result = await playwright.fetchRednoteImages(url);
      setJobResult(jobId, { success: result.images.length > 0, images: result.images, debug: result.debug });
    } catch (e) {
      logger.error(`[rednote] job ${jobId} FAILED: ${e.message}`);
      setJobError(jobId, e.message);
    }
  }, 'rednote');
});

// ===== RESEARCH NỘI BỘ: ghép ảnh sản phẩm (website) vào ảnh RedNote bằng AI =====
// Chạy thẳng trên cloud (không qua VPS) — bước này chỉ cần fetch() HTTP ảnh +
// gọi Gemini, không cần Chromium. Nếu tải ảnh RedNote (xhscdn.com) từ cloud bị
// chặn mạng, cần chuyển riêng bước tải ảnh RedNote qua VPS (xem ghi chú trong
// gemini-image.js) — chưa có bằng chứng cần thiết nên chưa làm trước.
app.post('/api/rednote/merge-image', async (req, res) => {
  const { rednoteImageUrl, productImageUrls } = req.body;
  if (!rednoteImageUrl || !Array.isArray(productImageUrls) || productImageUrls.length === 0) {
    return res.status(400).json({ error: 'Thiếu rednoteImageUrl hoặc productImageUrls' });
  }
  try {
    const result = await mergeProductIntoPhoto(rednoteImageUrl, productImageUrls);
    res.json(result);
  } catch (e) {
    logger.error(`[rednote-merge] FAILED: ${e.message}`);
    res.status(500).json({ error: e.message });
  }
});

// ===== ĐĂNG BÀI INSTAGRAM =====
// Instagram chỉ chạy được trên máy local (Chrome thật, chưa hỗ trợ chạy trên cloud).
// Proxy nguyên request POST + polling job sang local-server.js thay vì chạy executePost
// ở cloud như Facebook, vì postToFeed() instagram chưa được tách thành các bước nhỏ
// proxy qua callLocal() như playwright-proxy.js làm cho Facebook.
app.post('/api/post-instagram', upload.array('images', 10), async (req, res) => {
  const { message, profile, profileName, batchId } = req.body;
  const imagePaths = (req.files || []).map(f => f.path);

  if (!getLocalUrl()) {
    cleanupFiles(imagePaths);
    return res.status(503).json({ error: 'Chưa cấu hình PLAYWRIGHT_LOCAL_URL — không có máy nào để đăng Instagram.' });
  }

  try {
    // Lưu ảnh để Kho content hiển thị thumbnail, giống FB (persistImages tự
    // fallback local nếu không có IMAGE_SERVER_URL).
    const imageUrls = await persistImages(imagePaths);

    // callLocal() buffer toàn bộ multipart + set Content-Length trước khi gửi
    // (xem playwright-proxy.js) — tự gửi FormData không Content-Length qua tunnel
    // bị cắt giữa chừng, Multer báo "Unexpected end of form".
    const { callLocal } = require('./playwright-proxy');
    const data = await callLocal('POST', '/api/post-instagram', { profile: profile || '', message: message || '' }, imagePaths);

    // Ghi pending row vào Kho content ngay khi local nhận job (giống FB) — hoàn
    // tất (success/error) sẽ được cập nhật ở route polling bên dưới khi job xong.
    let pendingLogId = null;
    if (data && data.jobId) {
      pendingLogId = postLogger.insertPendingPost({
        profile: profile || '',
        profileName: profileName || profile || '',
        platform: 'instagram',
        target: 'feed',
        message: message || '',
        imageCount: imagePaths.length,
        source: 'web',
        images: imageUrls,
        batchId: batchId || null,
        jobId: data.jobId,
        ownerEmail: req.user && req.user.email,
      });
    }
    return res.json({ ...data, pendingLogId });
  } catch (e) {
    return res.status(500).json({ error: `Không thể kết nối local server: ${e.message}` });
  } finally {
    cleanupFiles(imagePaths);
  }
});

// Polling riêng cho job Instagram — KHÔNG dùng chung /api/job/:id vì jobId sinh ra
// từ job store của local-server.js, không nằm trong postJobs (job store của cloud).
app.get('/api/post-instagram-job/:id', async (req, res) => {
  if (!getLocalUrl()) {
    return res.status(503).json({ error: 'Chưa cấu hình PLAYWRIGHT_LOCAL_URL.' });
  }
  try {
    const LOCAL_URL = getLocalUrl();
    const fetchFn = await getFetch();
    const response = await fetchFn(`${LOCAL_URL}/api/job/${encodeURIComponent(req.params.id)}`, {
      headers: { 'x-api-key': LOCAL_API_KEY },
    });
    const data = await response.json();
    // completePendingByJobId chỉ update row còn pending (success=-1) nên gọi lại
    // nhiều lần khi poll liên tục vẫn an toàn, không ghi đè kết quả đã có.
    if (data && data.status === 'done') {
      const r = data.result || {};
      postLogger.completePendingByJobId(req.params.id, { success: !!r.success, error: r.error || null });
    } else if (data && data.status === 'failed') {
      postLogger.completePendingByJobId(req.params.id, { success: false, error: data.error || 'Lỗi không rõ' });
    }
    return res.status(response.status).json(data);
  } catch (e) {
    return res.status(500).json({ error: `Không thể kết nối local server: ${e.message}` });
  }
});

// ===== TEST: FB Quick Post v2 (dev only) — ASYNC JOB pattern =====
// Test có thể chạy > 2 phút → cloud proxy nginx 502 nếu sync.
// Trả jobId ngay, chạy background, UI poll /api/job/:id.
app.post('/api/fb-quick-post-test', upload.array('images', MAX_POST_IMAGES), async (req, res) => {
  const { profile, message } = req.body;
  const imagePaths = (req.files || []).map(f => f.path);

  let groupKeywords = [];
  if (req.body.groupKeywords) {
    try {
      const parsed = JSON.parse(req.body.groupKeywords);
      if (Array.isArray(parsed)) groupKeywords = parsed.map(k => String(k).trim()).filter(Boolean);
    } catch {
      cleanupFiles(imagePaths);
      return res.status(400).json({ error: 'groupKeywords phải là JSON array hợp lệ' });
    }
  }

  if (!profile) {
    cleanupFiles(imagePaths);
    return res.status(400).json({ error: 'Thiếu profile' });
  }

  // Trả jobId ngay
  const jobId = createJob();
  res.json({ jobId, status: 'pending' });
  logger.info(`[fb-quick-post-test] queue job ${jobId} — profile=${profile}, groups=${groupKeywords.length}, ảnh=${imagePaths.length}`);

  // Chạy background
  queuePost(async () => {
    try {
      await playwright.setProfile(profile);
      const result = await playwright.quickPostToPersonalAndGroups(message || '', imagePaths, groupKeywords);
      setJobResult(jobId, result);
      logger.info(`[fb-quick-post-test] job ${jobId} done — success=${result.success}`);
    } catch (e) {
      logger.error(`[fb-quick-post-test] job ${jobId} FAILED: ${e.message}`);
      setJobError(jobId, e.message);
    } finally {
      cleanupFiles(imagePaths);
    }
  }, profile);
});

// Lay screenshot moi nhat — hoac anh loi cu the qua ?name=<file>.png.
// Anh nam tren may local (Playwright chup), nen o che do proxy phai forward
// sang local va pipe nhi phan ve. Che do chay truc tiep thi doc file logs/.
app.get('/api/screenshot', async (req, res) => {
  const name = req.query.name ? String(req.query.name) : '';
  if (name && !/^[\w.\-]+\.png$/i.test(path.basename(name))) {
    return res.status(400).json({ error: 'Tên ảnh không hợp lệ' });
  }

  if (getLocalUrl()) {
    try {
      const LOCAL_URL = getLocalUrl();
      const API_KEY = LOCAL_API_KEY;
      const fetchFn = await getFetch();
      const qs = name ? `?name=${encodeURIComponent(path.basename(name))}` : '';
      const r = await fetchFn(`${LOCAL_URL}/api/screenshot${qs}`, { headers: { 'x-api-key': API_KEY } });
      if (!r.ok) {
        return res.status(r.status).json({ error: 'Không lấy được ảnh lỗi từ máy local (có thể đã bị xoá/ghi đè)' });
      }
      res.set('Content-Type', r.headers.get('content-type') || 'image/png');
      return res.send(Buffer.from(await r.arrayBuffer()));
    } catch (e) {
      return res.status(502).json({ error: `Không kết nối được máy local: ${e.message}` });
    }
  }

  const safe = name ? path.basename(name) : 'latest-post.png';
  const screenshotPath = path.resolve(__dirname, '../logs', safe);
  if (fs.existsSync(screenshotPath)) {
    res.sendFile(screenshotPath);
  } else {
    res.status(404).json({ error: 'Không có screenshot' });
  }
});

// === Session Check API ===
const sessionCheck = require('./src/utils/session-check');

const loginHistory = require('./src/utils/login-history');

// Thêm tài khoản mới + mở trình duyệt để login thủ công
app.post('/api/accounts', async (req, res) => {
  const { type, key, name, email, password, saleworkName, proxy } = req.body;

  if (!key || !name) {
    return res.status(400).json({ error: 'Thiếu tên profile hoặc tên hiển thị' });
  }

  // Neu dang chay o che do proxy (remote server), forward sang local server
  if (getLocalUrl()) {
    try {
      const LOCAL_URL = getLocalUrl();
      const API_KEY = LOCAL_API_KEY;
      const fetchFn = await getFetch();
      const response = await fetchFn(`${LOCAL_URL}/api/accounts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': API_KEY },
        body: JSON.stringify({ type, key, name, email, password, saleworkName, proxy }),
      });
      const data = await response.json();
      return res.status(response.status).json(data);
    } catch (e) {
      return res.status(500).json({ error: `Không thể kết nối local server: ${e.message}` });
    }
  }

  if (type === 'facebook') {
    // Tạo thư mục profile mới
    const profileDir = path.resolve(__dirname, `../playwright-data/${key}`);
    if (!fs.existsSync(profileDir)) {
      fs.mkdirSync(profileDir, { recursive: true });
    }

    // Mo trinh duyet de login thu cong
    try {
      const { safeLaunchPersistentContext } = require('./src/utils/playwright-launch');
      const { parseProxy } = require('./src/utils/proxy');
      const proxyOpt = parseProxy(proxy);
      if (proxyOpt) logger.info(`FB "${name}" dùng proxy: ${proxyOpt.server}`);
      const browser = await safeLaunchPersistentContext(profileDir, {
        headless: false,
        slowMo: 500,
        // Let Facebook/Zalo use the actual browser window size.
        viewport: null,
        args: ['--start-maximized'],
        ...(proxyOpt ? { proxy: proxyOpt } : {}),
      });

      const page = browser.pages()[0] || await browser.newPage();
      await page.goto('https://www.facebook.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });

      // Nếu có email/pass thì điền sẵn
      if (email && password) {
        try {
          const emailInput = await page.$('input[name="email"]');
          if (emailInput) {
            await emailInput.fill(email);
            await page.fill('input[name="pass"]', password);
          }
        } catch {}
      }

      loginHistory.addEntry(key, name, 'login', 'Mở trình duyệt đăng nhập thủ công');

      res.json({
        success: true,
        message: `Đã mở Chromium cho profile "${name}". Hãy đăng nhập thủ công trên trình duyệt, sau đó đóng trình duyệt lại.`,
      });

      // Đợi trình duyệt đóng (user đóng thủ công)
      browser.on('close', () => {
        loginHistory.addEntry(key, name, 'login', 'Đã đóng trình duyệt - session được lưu');
        logger.info(`Profile ${name}: đã đóng trình duyệt, session lưu tại ${profileDir}`);
      });
    } catch (e) {
      res.status(500).json({ error: e.message });
    }
  } else {
    res.status(400).json({ error: 'Loại tài khoản không hợp lệ' });
  }
});

// Re-login profile FB có sẵn — mở lại Chromium cho profile đã tồn tại
app.post('/api/accounts/:key/login', async (req, res) => {
  const { key } = req.params;

  if (getLocalUrl()) {
    try {
      const LOCAL_URL = getLocalUrl();
      const API_KEY = LOCAL_API_KEY;
      const fetchFn = await getFetch();
      const response = await fetchFn(`${LOCAL_URL}/api/accounts/${encodeURIComponent(key)}/login`, {
        method: 'POST',
        headers: { 'x-api-key': API_KEY },
      });
      const data = await response.json();
      return res.status(response.status).json(data);
    } catch (e) {
      return res.status(500).json({ error: `Không thể kết nối local server: ${e.message}` });
    }
  }

  return res.status(503).json({ error: 'Chưa cấu hình PLAYWRIGHT_LOCAL_URL — không có máy nào để mở Chromium.' });
});

// Test proxy IP cho 1 profile — async job pattern.
// POST → trả jobId ngay; UI poll GET /api/test-proxy/job/:jobId.
// Tránh tunnel/reverse-proxy timeout khi Chromium launch lâu.
async function safeJsonResponse(response) {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    const snippet = text.replace(/\s+/g, ' ').slice(0, 160);
    throw new Error(`HTTP ${response.status}: response không phải JSON (có thể tunnel timeout / lỗi gateway). ${snippet}`);
  }
}

const localTestProxyJobs = new Map(); // local mode (no tunnel) — chạy in-process
setInterval(() => {
  const now = Date.now();
  for (const [id, job] of localTestProxyJobs) {
    if (now - job.createdAt > 600_000) localTestProxyJobs.delete(id);
  }
}, 600_000);

app.post('/api/accounts/:key/test-proxy', async (req, res) => {
  const { key } = req.params;

  if (getLocalUrl()) {
    try {
      const LOCAL_URL = getLocalUrl();
      const API_KEY = LOCAL_API_KEY;
      const fetchFn = await getFetch();
      const response = await fetchFn(`${LOCAL_URL}/api/accounts/${encodeURIComponent(key)}/test-proxy`, {
        method: 'POST',
        headers: { 'x-api-key': API_KEY },
      });
      const data = await safeJsonResponse(response);
      return res.status(response.status).json(data);
    } catch (e) {
      return res.status(500).json({ ok: false, error: `Không thể kết nối local server: ${e.message}` });
    }
  }

  // Local mode (no tunnel): vẫn chạy async job để UI dùng cùng flow
  const jobId = crypto.randomBytes(8).toString('hex');
  localTestProxyJobs.set(jobId, { status: 'pending', createdAt: Date.now() });
  res.json({ jobId, status: 'pending' });

  (async () => {
    try {
      const { runProxyTest } = require('./src/utils/test-proxy');
      const result = await runProxyTest(key, { headless: true });
      localTestProxyJobs.set(jobId, { status: 'done', result, createdAt: Date.now() });
    } catch (e) {
      localTestProxyJobs.set(jobId, {
        status: 'done',
        result: { ok: false, profileKey: key, error: e.message, reason: 'exception' },
        createdAt: Date.now(),
      });
    }
  })();
});

app.get('/api/test-proxy/job/:jobId', async (req, res) => {
  const { jobId } = req.params;

  if (getLocalUrl()) {
    try {
      const LOCAL_URL = getLocalUrl();
      const API_KEY = LOCAL_API_KEY;
      const fetchFn = await getFetch();
      const response = await fetchFn(`${LOCAL_URL}/api/test-proxy/job/${encodeURIComponent(jobId)}`, {
        headers: { 'x-api-key': API_KEY },
      });
      const data = await safeJsonResponse(response);
      return res.status(response.status).json(data);
    } catch (e) {
      return res.status(500).json({ error: `Không thể kết nối local server: ${e.message}` });
    }
  }

  const job = localTestProxyJobs.get(jobId);
  if (!job) return res.status(404).json({ error: 'Job không tồn tại hoặc đã hết hạn' });
  res.json(job);
});

// Xoa profile
app.delete('/api/accounts/:type/:key', async (req, res) => {
  const { type, key } = req.params;

  // Nếu đang chạy ở chế độ proxy, forward sang local server
  if (getLocalUrl()) {
    try {
      const LOCAL_URL = getLocalUrl();
      const API_KEY = LOCAL_API_KEY;
      const fetchFn = await getFetch();
      const response = await fetchFn(`${LOCAL_URL}/api/accounts/${type}/${key}`, {
        method: 'DELETE',
        headers: { 'x-api-key': API_KEY },
      });
      const data = await response.json();
      return res.status(response.status).json(data);
    } catch (e) {
      return res.status(500).json({ error: `Không thể kết nối local server: ${e.message}` });
    }
  }

  try {
    if (type === 'facebook') {
      const allowedBase = path.resolve(__dirname, '../playwright-data');
      const profileDir = path.resolve(allowedBase, key);
      if (!profileDir.startsWith(allowedBase + path.sep) && profileDir !== allowedBase) {
        return res.status(400).json({ error: 'Key không hợp lệ' });
      }
      if (fs.existsSync(profileDir)) {
        fs.rmSync(profileDir, { recursive: true, force: true });
        logger.info(`Da xoa profile dir: ${profileDir}`);
      }
    } else if (type === 'zalo') {
      // Zalo accounts stored in config, not in playwright-data (salework dir is shared)
      // Nothing to delete on the remote server side — local server handles config
    } else {
      return res.status(400).json({ error: 'Loại không hợp lệ' });
    }

    loginHistory.addEntry(key, key, 'delete', `Đã xoá tài khoản`);
    res.json({ success: true, message: `Đã xoá tài khoản "${key}"` });
  } catch (e) {
    logger.error(`Lỗi xoá profile: ${e.message}`);
    res.status(500).json({ error: e.message });
  }
});

// Lấy danh sách profiles từ thư mục playwright-data
app.get('/api/accounts', async (req, res) => {
  // ?all=1 chỉ admin Xeko gọi (dùng trong tab Phân quyền để tick chọn profile)
  const wantAll = req.query.all === '1' && req.user && req.user.isXekoAdmin;

  // Nếu đang chạy ở chế độ proxy, lấy từ local server
  if (getLocalUrl()) {
    try {
      const LOCAL_URL = getLocalUrl();
      const API_KEY = LOCAL_API_KEY;
      const fetchFn = await getFetch();
      const response = await fetchFn(`${LOCAL_URL}/api/accounts`, {
        headers: { 'x-api-key': API_KEY },
        signal: AbortSignal.timeout(8000),
      });
      const data = await response.json();
      if (!wantAll && req.user) {
        if (Array.isArray(data.facebook)) data.facebook = permissions.filterProfiles(req.user.email, data.facebook);
        if (Array.isArray(data.instagram)) data.instagram = permissions.filterProfiles(req.user.email, data.instagram);
        // Zalo accounts có key riêng, không trùng key profile FB — suy phân
        // quyền Zalo từ chính các profile FB nhân viên này được phép (xem
        // permissions.filterZaloAccounts).
        if (Array.isArray(data.zalo)) {
          data.zalo = permissions.filterZaloAccounts(req.user.email, data.zalo, loadChannels().profileChannels);
        }
      }
      return res.json(data);
    } catch (e) {
      return res.status(504).json({ error: `Không thể kết nối local server: ${e.message}` });
    }
  }

  const dataDir = path.resolve(__dirname, '../playwright-data');
  const knownNonProfiles = [
    'Crashpad', 'Default', 'GrShaderCache', 'GraphiteDawnCache',
    'ShaderCache', 'Variations', 'component_crx_cache', 'extensions_crx_cache',
    'segmentation_platform', 'Safe Browsing',
  ];
  try {
    const entries = fs.existsSync(dataDir)
      ? fs.readdirSync(dataDir, { withFileTypes: true })
      : [];
    let fbProfiles = entries
      .filter(e => e.isDirectory()
        && !knownNonProfiles.includes(e.name)
        && !e.name.startsWith('.')
        && !e.name.startsWith('salework')
        && !e.name.includes('.'))
      .map(e => {
        const key = e.name;
        const meta = loadProfilesMeta()[key];
        return {
          key,
          name: meta?.name || key,
          email: meta?.email || '',
          proxy: meta?.proxy || '',
        };
      });

    if (!wantAll && req.user) {
      fbProfiles = permissions.filterProfiles(req.user.email, fbProfiles);
    }

    res.json({ facebook: fbProfiles, zalo: [] });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Lưu thông tin profile động vào file JSON (persistent volume)
const PROFILES_META_FILE = process.env.XEKO_DATA_DIR
  ? path.join(path.resolve(process.env.XEKO_DATA_DIR), 'data/profiles-meta.json')
  : path.resolve(__dirname, '../data/profiles-meta.json');
function loadProfilesMeta() {
  try {
    if (fs.existsSync(PROFILES_META_FILE)) return JSON.parse(fs.readFileSync(PROFILES_META_FILE, 'utf8'));
  } catch {}
  return {};
}
function saveProfilesMeta(data) {
  const dir = path.dirname(PROFILES_META_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(PROFILES_META_FILE, JSON.stringify(data, null, 2));
  scheduleDataCommit('chore: auto-save profiles-meta');
}

// Cập nhật thông tin profile
app.put('/api/accounts/:key', async (req, res) => {
  const { key } = req.params;
  const { name, email, password, type, saleworkName, proxy } = req.body;

  if (!name) return res.status(400).json({ error: 'Thiếu tên hiển thị' });

  // Proxy sang local server để đồng bộ với GET /api/accounts
  if (getLocalUrl()) {
    try {
      const LOCAL_URL = getLocalUrl();
      const API_KEY = LOCAL_API_KEY;
      const fetchFn = await getFetch();
      const response = await fetchFn(`${LOCAL_URL}/api/accounts/${key}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'x-api-key': API_KEY },
        body: JSON.stringify({ name, email, password, type, saleworkName, proxy }),
      });
      const data = await response.json();
      return res.status(response.status).json(data);
    } catch (e) {
      return res.status(500).json({ error: `Không thể kết nối local server: ${e.message}` });
    }
  }

  try {
    if (type === 'zalo') {
      return res.status(400).json({ error: 'Zalo accounts managed by local server' });
    }
    const meta = loadProfilesMeta();
    const proxyTrimmed = typeof proxy === 'string' ? proxy.trim() : undefined;
    // Giữ nguyên các field khác (vd instagram:true) thay vì ghi đè toàn bộ.
    meta[key] = {
      ...meta[key],
      name,
      email: email || '',
      password: password || (meta[key] && meta[key].password) || '',
      proxy: proxyTrimmed !== undefined ? proxyTrimmed : ((meta[key] && meta[key].proxy) || ''),
    };
    saveProfilesMeta(meta);
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ===== Proxy List API =====
// Danh sách proxy lưu trong data/proxies.json (persistent volume) — không dùng localStorage.
const PROXY_LIST_FILE = process.env.XEKO_DATA_DIR
  ? path.join(path.resolve(process.env.XEKO_DATA_DIR), 'data/proxies.json')
  : path.resolve(__dirname, '../data/proxies.json');

function loadProxyList() {
  try {
    if (fs.existsSync(PROXY_LIST_FILE)) return JSON.parse(fs.readFileSync(PROXY_LIST_FILE, 'utf8'));
  } catch {}
  return [];
}
function saveProxyList(list) {
  const dir = path.dirname(PROXY_LIST_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(PROXY_LIST_FILE, JSON.stringify(list, null, 2));
}

app.get('/api/proxies', (req, res) => {
  res.json(loadProxyList());
});

app.post('/api/proxies', (req, res) => {
  const { label, host, port, user, pass, purchaseDate, expirationDate } = req.body;
  if (!host || !port) return res.status(400).json({ error: 'Thiếu host hoặc port' });
  const list = loadProxyList();
  const id = 'px_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const proxy = { id, label: label || '', host, port, user: user || '', pass: pass || '', purchaseDate: purchaseDate || '', expirationDate: expirationDate || '' };
  list.push(proxy);
  saveProxyList(list);
  pushProxyListToLocal(list).catch(() => {});
  res.status(201).json(proxy);
});

app.put('/api/proxies/:id', (req, res) => {
  const { id } = req.params;
  const { label, host, port, user, pass, purchaseDate, expirationDate } = req.body;
  if (!host || !port) return res.status(400).json({ error: 'Thiếu host hoặc port' });
  const list = loadProxyList();
  const idx = list.findIndex(p => p.id === id);
  if (idx < 0) return res.status(404).json({ error: 'Không tìm thấy proxy' });
  list[idx] = { ...list[idx], label: label || '', host, port, user: user || '', pass: pass || '', purchaseDate: purchaseDate || '', expirationDate: expirationDate || '' };
  saveProxyList(list);
  pushProxyListToLocal(list).catch(() => {});
  res.json(list[idx]);
});

app.delete('/api/proxies/:id', (req, res) => {
  const { id } = req.params;
  const list = loadProxyList();
  const filtered = list.filter(p => p.id !== id);
  if (filtered.length === list.length) return res.status(404).json({ error: 'Không tìm thấy proxy' });
  saveProxyList(filtered);
  pushProxyListToLocal(filtered).catch(() => {});
  res.json({ success: true });
});

// ===== Deal Settings API (proxy + trình duyệt cho "Lấy deal") =====
// Lưu trong data/deal-settings.json (persistent volume) — dùng chung mọi
// thiết bị thay vì localStorage (localStorage là riêng từng trình duyệt/máy).
const DEAL_SETTINGS_FILE = process.env.XEKO_DATA_DIR
  ? path.join(path.resolve(process.env.XEKO_DATA_DIR), 'data/deal-settings.json')
  : path.resolve(__dirname, '../data/deal-settings.json');
const DEAL_ENGINES = ['chromium', 'firefox', 'webkit', 'chrome'];

function loadDealSettings() {
  try {
    if (fs.existsSync(DEAL_SETTINGS_FILE)) return JSON.parse(fs.readFileSync(DEAL_SETTINGS_FILE, 'utf8'));
  } catch {}
  return { proxy: '', engine: 'firefox' };
}
function saveDealSettings(settings) {
  const dir = path.dirname(DEAL_SETTINGS_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(DEAL_SETTINGS_FILE, JSON.stringify(settings, null, 2));
}

app.get('/api/deal-settings', auth.requireAdmin(), (req, res) => {
  res.json(loadDealSettings());
});

app.post('/api/deal-settings', auth.requireAdmin(), (req, res) => {
  const { proxy, engine } = req.body;
  if (engine !== undefined && !DEAL_ENGINES.includes(engine)) return res.status(400).json({ error: 'Trình duyệt không hợp lệ' });
  const settings = {
    proxy: typeof proxy === 'string' ? proxy.trim() : '',
    engine: DEAL_ENGINES.includes(engine) ? engine : 'firefox',
  };
  saveDealSettings(settings);
  res.json(settings);
});

app.get('/api/login-history', (req, res) => {
  const profile = req.query.profile || null;
  const limit = parseInt(req.query.limit) || 50;
  res.json(loginHistory.getHistory(profile, limit));
});

// Tail N dòng cuối của logs/app.log — admin only.
// Đọc theo block từ cuối file để tránh load full file 5MB vào RAM mỗi lần refresh.
app.get('/api/logs/tail', (req, res) => {
  if (!req.user || !permissions.isXekoAdmin(req.user.email)) {
    return res.status(403).json({ error: 'Chỉ admin xem được logs' });
  }
  const lines = Math.min(parseInt(req.query.lines) || 200, 2000);
  const q = (req.query.q || '').toString();
  const logPath = path.resolve(__dirname, 'logs/app.log');
  if (!fs.existsSync(logPath)) return res.json({ lines: [], path: logPath });

  try {
    const stat = fs.statSync(logPath);
    const fd = fs.openSync(logPath, 'r');
    const blockSize = 64 * 1024;
    let buf = '';
    let pos = stat.size;
    let collected = 0;
    while (pos > 0 && collected <= lines) {
      const readSize = Math.min(blockSize, pos);
      pos -= readSize;
      const chunk = Buffer.alloc(readSize);
      fs.readSync(fd, chunk, 0, readSize, pos);
      buf = chunk.toString('utf8') + buf;
      collected = (buf.match(/\n/g) || []).length;
    }
    fs.closeSync(fd);

    let arr = buf.split('\n').filter(Boolean);
    if (q) {
      const needle = q.toLowerCase();
      arr = arr.filter(l => l.toLowerCase().includes(needle));
    }
    arr = arr.slice(-lines);
    res.json({ lines: arr, total: arr.length, size: stat.size, mtime: stat.mtime });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/sessions', async (req, res) => {
  // Session check cần Playwright - proxy sang local server
  if (getLocalUrl()) {
    try {
      const LOCAL_URL = getLocalUrl();
      const API_KEY = LOCAL_API_KEY;
      const fetchFn = await getFetch();
      const response = await fetchFn(`${LOCAL_URL}/api/sessions`, {
        headers: { 'x-api-key': API_KEY },
      });
      const data = await response.json();
      return res.json(data);
    } catch (e) {
      return res.status(500).json({ error: `Không thể kết nối local server: ${e.message}` });
    }
  }

  try {
    const results = await sessionCheck.checkAllSessions();
    res.json(results);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// === Scheduler API ===
const scheduler = require('./src/utils/scheduler');

// Lên lịch đăng bài
app.post('/api/schedule', upload.array('images', MAX_POST_IMAGES), (req, res) => {
  const { time, target, groupId, message, profile, profileDisplayName, type, groupName, zaloAccount, groupKeywords, website } = req.body;
  const imagePaths = (req.files || []).map(f => f.path);

  if (!profile) {
    cleanupFiles(imagePaths);
    return res.status(400).json({ error: 'Chưa chọn profile' });
  }

  const channel = type === 'zalo' ? `zalo:${groupName}` : `${target || 'personal'}${groupId ? ':' + groupId : ''}`;
  const fileSizes = (req.files || []).map(f => `${f.originalname}(${f.size}B)`).join(', ');
  logger.info(`[/api/schedule] channel=${channel} images=${imagePaths.length} [${fileSizes}]`);

  try {
    const job = scheduler.addSchedule({ time, target, groupId, message, imagePaths, profile, profileDisplayName, type, groupName, zaloAccount, groupKeywords, website, ownerEmail: req.user && req.user.email });
    cleanupFiles(imagePaths);
    res.json({
      success: true,
      message: `Đã lên lịch đăng bài lúc ${job.time.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })}`,
      id: job.id,
    });
  } catch (e) {
    cleanupFiles(imagePaths);
    res.status(400).json({ error: e.message });
  }
});

// Xem danh sách lịch
app.get('/api/schedules', (req, res) => {
  res.json(scheduler.getSchedules());
});

// Xoá lịch
app.delete('/api/schedule/:id', (req, res) => {
  const id = parseInt(req.params.id);
  if (scheduler.removeSchedule(id)) {
    res.json({ success: true, message: `Đã xoá lịch #${id}` });
  } else {
    res.status(404).json({ error: 'Không tìm thấy lịch' });
  }
});

// Đổi giờ đăng của 1 lịch đang chờ
app.patch('/api/schedule/:id', (req, res) => {
  const id = parseInt(req.params.id);
  const { time } = req.body || {};
  if (!time) return res.status(400).json({ error: 'Thiếu thời gian mới' });
  try {
    const job = scheduler.rescheduleSchedule(id, time);
    res.json({
      success: true,
      message: `Đã đổi lịch #${id} sang ${job.time.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })}`,
      id: job.id,
      timeISO: job.time.toISOString(),
    });
  } catch (e) {
    const status = e.code === 'NOT_FOUND' ? 404 : 400;
    res.status(status).json({ error: e.message });
  }
});

// Polling notifications (lịch đã chạy xong)
app.get('/api/notifications', (req, res) => {
  res.json(scheduler.getNotifications(req.user && req.user.email));
});

// ===== AUTO-SEEDING THEO LỊCH =====
// Tạo lịch tự động seeding. Ảnh từng bình luận gửi qua field img_<index>.
app.post('/api/seed-schedule', upload.any(), (req, res) => {
  const allPaths = (req.files || []).map(f => f.path);
  try {
    const { time, postLogId, postUrl, minDelay, maxDelay } = req.body;
    let comments = [], accounts = [];
    try { comments = JSON.parse(req.body.comments || '[]'); } catch { comments = []; }
    try { accounts = JSON.parse(req.body.accounts || '[]'); } catch { accounts = []; }

    if (!postUrl) { cleanupFiles(allPaths); return res.status(400).json({ error: 'Thiếu postUrl' }); }
    if (!Array.isArray(accounts) || !accounts.length) { cleanupFiles(allPaths); return res.status(400).json({ error: 'Chưa chọn tài khoản' }); }
    for (const a of accounts) {
      if (!a || !a.key || !playwright.profileExists(a.key)) {
        cleanupFiles(allPaths);
        return res.status(400).json({ error: `Tài khoản "${a && a.key}" không tồn tại` });
      }
    }

    // Gom ảnh upload theo chỉ số bình luận (fieldname = img_<i>)
    const filesByComment = {};
    for (const f of (req.files || [])) {
      const m = /^img_(\d+)$/.exec(f.fieldname);
      if (!m) continue;
      const ci = Number(m[1]);
      (filesByComment[ci] = filesByComment[ci] || []).push(f.path);
    }
    const builtComments = comments
      .map((c, i) => ({ text: (c && c.text) || '', imagePaths: filesByComment[i] || [] }))
      .filter(c => (c.text && c.text.trim()) || c.imagePaths.length);

    if (!builtComments.length) { cleanupFiles(allPaths); return res.status(400).json({ error: 'Chưa có nội dung bình luận' }); }

    const job = scheduler.addSeedSchedule({
      time,
      postLogId: postLogId ? Number(postLogId) : null,
      postUrl,
      comments: builtComments,
      accounts,
      minDelay: minDelay != null ? Number(minDelay) : 30,
      maxDelay: maxDelay != null ? Number(maxDelay) : 90,
    });
    cleanupFiles(allPaths); // addSeedSchedule đã copy ảnh sang thư mục riêng của lịch
    res.json({ success: true, id: job.id, time: job.time.toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' }) });
  } catch (e) {
    cleanupFiles(allPaths);
    res.status(400).json({ error: e.message });
  }
});

app.get('/api/seed-schedules', (req, res) => {
  res.json(scheduler.getSeedSchedules(req.query.postUrl));
});

// Ảnh của 1 bình luận trong lịch seeding (thumbnail preview phần "Lịch chờ chạy")
app.get('/api/seed-schedule-image/:id/:ci/:k', (req, res) => {
  const p = scheduler.getSeedScheduleImagePath(Number(req.params.id), Number(req.params.ci), Number(req.params.k));
  if (p && fs.existsSync(p)) {
    res.set('Cache-Control', 'no-store');
    res.sendFile(path.resolve(p));
  } else {
    res.status(404).json({ error: 'Không có ảnh' });
  }
});

// Thông báo lịch seeding đã chạy xong (client poll → toast)
app.get('/api/seed-notifications', (req, res) => {
  res.json(scheduler.getSeedNotifications());
});

app.delete('/api/seed-schedule/:id', (req, res) => {
  const id = parseInt(req.params.id);
  if (scheduler.removeSeedSchedule(id)) res.json({ success: true });
  else res.status(404).json({ error: 'Không tìm thấy lịch seeding' });
});

// Serve ảnh từ temp/schedule folders
app.get('/api/schedule-image/:id/:index', (req, res) => {
  const schedules = scheduler.getSchedules();
  const schedule = schedules.find(s => s.id === parseInt(req.params.id));
  if (!schedule) return res.status(404).json({ error: 'Không tìm thấy' });

  const index = parseInt(req.params.index);
  if (!schedule.imagePaths || !schedule.imagePaths[index]) {
    return res.status(404).json({ error: 'Không có ảnh' });
  }

  const imgPath = schedule.imagePaths[index];
  if (fs.existsSync(imgPath)) {
    res.set('Cache-Control', 'no-store');
    res.sendFile(path.resolve(imgPath));
  } else {
    res.status(404).json({ error: 'File không tồn tại' });
  }
});

// === Mẫu tin nhắn đã lưu (CTV soạn tin) ===
app.get('/api/message-templates', (req, res) => {
  try {
    res.json(messageTemplateStore.list(req.user.email));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/message-templates', (req, res) => {
  try {
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const content = typeof req.body?.content === 'string' ? req.body.content.trim() : '';
    if (!name) return res.status(400).json({ error: 'Thiếu tên mẫu' });
    if (!content) return res.status(400).json({ error: 'Thiếu nội dung mẫu' });
    res.status(201).json(messageTemplateStore.create(req.user.email, { name, content }));
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.put('/api/message-templates/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    const name = typeof req.body?.name === 'string' ? req.body.name.trim() : '';
    const content = typeof req.body?.content === 'string' ? req.body.content.trim() : '';
    if (!id) return res.status(400).json({ error: 'ID không hợp lệ' });
    if (!name) return res.status(400).json({ error: 'Thiếu tên mẫu' });
    if (!content) return res.status(400).json({ error: 'Thiếu nội dung mẫu' });
    const result = messageTemplateStore.update(id, req.user.email, { name, content });
    if (!result.changes) return res.status(404).json({ error: 'Không tìm thấy mẫu' });
    res.json({ updated: result.changes });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/message-templates/:id', (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID không hợp lệ' });
    const result = messageTemplateStore.remove(id, req.user.email);
    if (!result.changes) return res.status(404).json({ error: 'Không tìm thấy mẫu' });
    res.json({ deleted: result.changes });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// === Post History & Statistics API ===
app.get('/api/post-history', (req, res) => {
  const { profile, platform, target, groupId, success, from, to, search, limit, offset, sessionPage, sessionSize } = req.query;
  try {
    const filters = {
      profile, platform, target, groupId: groupId || undefined,
      success: success !== undefined && success !== '' ? success : undefined,
      from, to,
      search: search || undefined,
    };
    // sessionSize có mặt → phân trang theo PHIÊN ở server (nhẹ payload, dùng cho Kho content).
    // Không có → giữ hành vi cũ: phân trang theo dòng (limit/offset).
    const result = (sessionSize !== undefined)
      ? postLogger.getPostHistorySessions({
          ...filters,
          sessionPage: parseInt(sessionPage) || 0,
          sessionSize: Math.min(100, Math.max(1, parseInt(sessionSize) || 10)),
        })
      : postLogger.getPostHistory({
          ...filters,
          limit: parseInt(limit) || 50,
          offset: parseInt(offset) || 0,
        });
    res.json({ ...result, pending: postLogger.getPendingPosts() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/post-history/bulk', (req, res) => {
  try {
    const raw = (req.query.ids || '').split(',').map(s => parseInt(s.trim())).filter(n => !isNaN(n));
    if (raw.length === 0) return res.status(400).json({ error: 'Không có ID nào hợp lệ' });
    const result = postLogger.deleteByIds(raw);
    res.json({ deleted: result.changes });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Xác nhận thủ công 1 bài "Cần kiểm tra" là ĐÃ đăng thành công (người dùng tự
// kiểm tra trên FB/Zalo) — dùng khi hệ thống mất dấu kết quả (poll quá 10 phút
// hoặc job biến mất do server restart) dù bài thật sự đã đăng xong.
app.post('/api/post-history/:id/confirm', (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!id) return res.status(400).json({ error: 'ID không hợp lệ' });
    const result = postLogger.confirmSuccess(id);
    if (!result.changes) return res.status(404).json({ error: 'Không tìm thấy bài' });
    res.json({ updated: result.changes });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/post-history/:id', (req, res) => {
  try {
    const result = postLogger.deleteById(Number(req.params.id));
    res.json({ deleted: result.changes });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Sửa link sản phẩm (website) cho 1 hoặc nhiều bài từ Dashboard.
app.post('/api/post-history/website', (req, res) => {
  try {
    const ids = Array.isArray(req.body?.ids)
      ? req.body.ids.map(Number).filter(n => !isNaN(n))
      : [];
    if (ids.length === 0) return res.status(400).json({ error: 'Không có ID nào hợp lệ' });
    const website = typeof req.body?.website === 'string' ? req.body.website : '';
    const result = postLogger.updateWebsiteByIds(ids, website);
    res.json({ updated: result.changes });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Frontend gọi khi pollZaloJob timeout để mark pending row là failed
app.post('/api/pending/:id/timeout', (req, res) => {
  try {
    const result = postLogger.completePendingPost(Number(req.params.id), {
      success: false,
      error: 'Timeout - không xác nhận được kết quả',
    });
    res.json({ updated: result?.changes || 0 });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Bài Zalo chạy Playwright trên máy LOCAL (process/máy khác server cloud này) nên
// cancelledPendingIds ở đây không tới được job đang chạy bên đó — phải forward yêu cầu
// Dừng qua HTTP để local-server.js đánh dấu job, kịp chặn TRƯỚC lần bấm Gửi kế tiếp (xem
// cancelledZaloJobIds trong local-server.js + shouldCancel trong salework.js). Fire-and-
// forget: không chặn phản hồi Dừng cho người bấm — DB row đã được đánh dấu "Đã dừng"
// ngay phía trên dù local có nhận được tín hiệu hay không.
function _forwardZaloCancel(row) {
  if (!row || row.platform !== 'zalo' || !row.job_id) return;
  const LOCAL_URL = getLocalUrl();
  if (!LOCAL_URL) return;
  getFetch()
    .then(fetchFn => fetchFn(`${LOCAL_URL}/api/zalo/job/${row.job_id}/cancel`, {
      method: 'POST',
      headers: { 'x-api-key': LOCAL_API_KEY },
    }))
    .catch(e => logger.warn(`[zalo cancel] forward tới local lỗi: ${e.message}`));
}

// Nút "Dừng" trên dashboard khi bài đang ở trạng thái "Đang đăng".
// Nếu bài còn đang chờ tới lượt trong hàng đợi đăng (chưa chạy Playwright) thì sẽ bị bỏ qua
// hẳn, không đăng nữa. Nếu bài đã bắt đầu thao tác trên trình duyệt thì không thể ngắt giữa
// chừng — chỉ đánh dấu "Đã dừng" trong lịch sử ngay lập tức, còn thao tác thực tế trên nền
// tảng (Facebook/Zalo) vẫn có thể tiếp tục chạy tới khi xong.
// Danh sách "Đang đăng" hiện chung cho mọi nhân viên (không lọc theo người tạo), nên chỉ
// cho phép dừng bài dùng profile mà chính người bấm đang được cấp quyền sử dụng, HOẶC chính
// người bấm là người đã tạo bài đó (owner_email) — tránh 1 nhân viên lỡ tay dừng bài của
// đồng nghiệp đang dùng profile họ không có quyền, nhưng vẫn cho tự dừng bài mình tạo.
app.post('/api/pending/:id/cancel', (req, res) => {
  const id = Number(req.params.id);
  if (!id) return res.status(400).json({ error: 'ID không hợp lệ' });
  try {
    const row = postLogger.getPendingPosts().find(r => r.id === id);
    const isOwner = !!(row && row.owner_email && row.owner_email === req.user.email);
    const allowed = permissions.getAllowedProfileKeys(req.user.email);
    if (allowed !== null && row && !allowed.includes(row.profile) && !isOwner) {
      return res.status(403).json({ error: 'Bạn không có quyền dừng bài đăng của tài khoản này' });
    }
    cancelledPendingIds.add(id);
    _forwardZaloCancel(row);
    const result = postLogger.completePendingPost(id, {
      success: false,
      error: 'Đã dừng theo yêu cầu người dùng',
    });
    res.json({ updated: result?.changes || 0 });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Dừng cùng lúc TẤT CẢ bài "Đang đăng" của 1 tài khoản (profile) — dùng khi phát hiện nội
// dung sai giữa lúc đăng nhiều nơi bằng cùng 1 tài khoản. Cùng phạm vi quyền như endpoint
// /:id/cancel ở trên: chỉ dừng được tài khoản mà người bấm đang được cấp quyền sử dụng, hoặc
// từng bài cụ thể do chính người bấm tạo (lọc theo owner_email ở vòng for bên dưới).
app.post('/api/pending/cancel-by-profile', (req, res) => {
  const profile = typeof req.body?.profile === 'string' ? req.body.profile.trim() : '';
  if (!profile) return res.status(400).json({ error: 'Thiếu profile' });
  try {
    const allowed = permissions.getAllowedProfileKeys(req.user.email);
    const hasProfileAccess = allowed === null || allowed.includes(profile);
    const rows = postLogger.getPendingPosts().filter(r => r.profile === profile
      && (hasProfileAccess || r.owner_email === req.user.email));
    if (!hasProfileAccess && rows.length === 0) {
      return res.status(403).json({ error: 'Bạn không có quyền dừng bài đăng của tài khoản này' });
    }
    let updated = 0;
    for (const row of rows) {
      cancelledPendingIds.add(row.id);
      _forwardZaloCancel(row);
      const result = postLogger.completePendingPost(row.id, {
        success: false,
        error: 'Đã dừng theo yêu cầu người dùng',
      });
      if (result?.changes) updated++;
    }
    res.json({ updated, total: rows.length });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Nút "⏹ Dừng" cho job "Đăng tất cả" / "Đăng tất cả Group" (target=all/allgroup) — job này
// đăng tuần tự nhiều group trong CÙNG 1 request nên không có pending DB row riêng từng group
// để dùng /api/pending/:id/cancel ở trên. Đánh dấu jobId bị dừng vào cancelledJobIds; group
// đang đăng dở (đã bắt đầu thao tác trình duyệt) vẫn đăng xong, các group CHƯA tới lượt sẽ
// bị bỏ qua. Cùng phạm vi quyền: chỉ dừng được job dùng profile mà người bấm đang có quyền,
// hoặc job do chính người bấm tạo (jobOwnerMap).
app.post('/api/job/:id/cancel', (req, res) => {
  const id = req.params.id;
  if (!id) return res.status(400).json({ error: 'ID không hợp lệ' });
  const job = postJobs.get(id);
  if (!job || job.status !== 'pending') {
    return res.status(404).json({ error: 'Job không tồn tại hoặc đã xong' });
  }
  try {
    const isOwner = jobOwnerMap.get(id) === req.user.email;
    const allowed = permissions.getAllowedProfileKeys(req.user.email);
    if (allowed !== null && !isOwner) {
      const jobProfile = jobProfileMap.get(id);
      if (jobProfile == null || !allowed.includes(jobProfile)) {
        return res.status(403).json({ error: 'Bạn không có quyền dừng bài đăng của tài khoản này' });
      }
    }
    cancelledJobIds.add(id);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/post-history', (req, res) => {
  const { profile, success, from, to } = req.query;
  try {
    const result = postLogger.deleteByFilter({
      profile,
      success: success !== undefined && success !== '' ? success : undefined,
      from, to,
    });
    res.json({ deleted: result.changes });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/statistics', (req, res) => {
  const { from, to } = req.query;
  try {
    const stats = postLogger.getStatistics({ from, to });
    res.json(stats);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/statistics/by-profile', (req, res) => {
  const { profile, platform, target, groupId, from, to } = req.query;
  try {
    const rows = postLogger.getByProfileStats({ profile, platform, target, groupId, from, to });
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/statistics/daily-by-profile', (req, res) => {
  try {
    const { from, to } = req.query;
    const days = Math.min(parseInt(req.query.days) || 30, 90);
    const rows = postLogger.getDailyByProfile({ days, from, to });
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ===== CHANNELS (stored on remote server — no local server dependency) =====
const CHANNELS_FILE = process.env.XEKO_DATA_DIR
  ? path.join(path.resolve(process.env.XEKO_DATA_DIR), 'data/channels.json')
  : path.resolve(__dirname, '../data/channels.json');

function loadChannels() {
  try {
    if (fs.existsSync(CHANNELS_FILE)) return JSON.parse(fs.readFileSync(CHANNELS_FILE, 'utf8'));
  } catch {}
  return { fbGroups: [], fbPages: [], zaloGroups: [], profileChannels: {} };
}

function saveChannels(data) {
  const dir = path.dirname(CHANNELS_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(CHANNELS_FILE, JSON.stringify(data, null, 2));
  scheduleDataCommit('chore: auto-save channels');
  pushChannelsToLocal(data).catch(() => {});
}

async function pushChannelsToLocal(data) {
  const LOCAL_URL = getLocalUrl();
  if (!LOCAL_URL) return;
  try {
    const fetchFn = await getFetch();
    await fetchFn(`${LOCAL_URL}/api/channels/bulk`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-api-key': LOCAL_API_KEY },
      body: JSON.stringify(data),
    });
    logger.info('channels pushed to local');
  } catch (e) {
    logger.info(`pushChannelsToLocal: ${e.message}`);
  }
}

app.get('/api/channels', (req, res) => {
  res.json(loadChannels());
});

app.post('/api/channels/fb-groups', (req, res) => {
  const { key, id, name, category } = req.body;
  if (!key || !id || !name) return res.status(400).json({ error: 'Thiếu key, id hoặc name' });
  const data = loadChannels();
  if (data.fbGroups.find(g => g.key === key)) return res.status(400).json({ error: 'Key đã tồn tại' });
  data.fbGroups.push({ key, id, name, category: (category || '').trim() });
  saveChannels(data);
  res.json({ success: true });
});

app.patch('/api/channels/fb-groups/:key', (req, res) => {
  const data = loadChannels();
  const group = (data.fbGroups || []).find(g => g.key === req.params.key);
  if (!group) return res.status(404).json({ error: 'Không tìm thấy group' });
  if (typeof req.body.category === 'string') group.category = req.body.category.trim();
  if (typeof req.body.name === 'string' && req.body.name.trim()) group.name = req.body.name.trim();
  if (typeof req.body.id === 'string' && req.body.id.trim()) group.id = req.body.id.trim();
  saveChannels(data);
  res.json({ success: true });
});

app.delete('/api/channels/fb-groups/:key', (req, res) => {
  const data = loadChannels();
  data.fbGroups = data.fbGroups.filter(g => g.key !== req.params.key);
  saveChannels(data);
  res.json({ success: true });
});

app.post('/api/channels/fb-pages', (req, res) => {
  const { key, id, name, category } = req.body;
  if (!key || !id || !name) return res.status(400).json({ error: 'Thiếu key, id hoặc name' });
  const data = loadChannels();
  if (!data.fbPages) data.fbPages = [];
  if (data.fbPages.find(g => g.key === key)) return res.status(400).json({ error: 'Key đã tồn tại' });
  data.fbPages.push({ key, id, name, category: (category || '').trim() });
  saveChannels(data);
  res.json({ success: true });
});

app.patch('/api/channels/fb-pages/:key', (req, res) => {
  const data = loadChannels();
  if (!data.fbPages) data.fbPages = [];
  const pg = data.fbPages.find(g => g.key === req.params.key);
  if (!pg) return res.status(404).json({ error: 'Không tìm thấy page' });
  if (typeof req.body.category === 'string') pg.category = req.body.category.trim();
  if (typeof req.body.name === 'string' && req.body.name.trim()) pg.name = req.body.name.trim();
  if (typeof req.body.id === 'string' && req.body.id.trim()) pg.id = req.body.id.trim();
  saveChannels(data);
  res.json({ success: true });
});

app.delete('/api/channels/fb-pages/:key', (req, res) => {
  const data = loadChannels();
  if (!data.fbPages) data.fbPages = [];
  data.fbPages = data.fbPages.filter(g => g.key !== req.params.key);
  saveChannels(data);
  res.json({ success: true });
});

app.post('/api/channels/zalo-groups', (req, res) => {
  const { key, oid, name, category } = req.body;
  if (!key || !oid || !name) return res.status(400).json({ error: 'Thiếu key, oid hoặc name' });
  const data = loadChannels();
  if (!data.zaloGroups) data.zaloGroups = [];
  if (data.zaloGroups.find(g => g.key === key)) return res.status(400).json({ error: 'Key đã tồn tại' });
  data.zaloGroups.push({ key, oid, name, category: (category || '').trim() });
  saveChannels(data);
  res.json({ success: true });
});

app.patch('/api/channels/zalo-groups/:key', (req, res) => {
  const data = loadChannels();
  const group = (data.zaloGroups || []).find(g => g.key === req.params.key);
  if (!group) return res.status(404).json({ error: 'Không tìm thấy group' });
  if (typeof req.body.category === 'string') group.category = req.body.category.trim();
  if (typeof req.body.name === 'string' && req.body.name.trim()) group.name = req.body.name.trim();
  if (typeof req.body.oid === 'string' && req.body.oid.trim()) group.oid = req.body.oid.trim();
  saveChannels(data);
  res.json({ success: true });
});

app.delete('/api/channels/zalo-groups/:key', (req, res) => {
  const data = loadChannels();
  data.zaloGroups = (data.zaloGroups || []).filter(g => g.key !== req.params.key);
  saveChannels(data);
  res.json({ success: true });
});

app.put('/api/channels/profile-channels', (req, res) => {
  const { profileChannels } = req.body;
  if (!profileChannels) return res.status(400).json({ error: 'Thiếu profileChannels' });
  const data = loadChannels();
  data.profileChannels = profileChannels;
  saveChannels(data);
  res.json({ success: true });
});

// ===== RESTART LOCAL SERVER =====
async function proxyToLocal(req, res, method, path, body = null, onData = null) {
  const finish = (status, data) => {
    if (onData) {
      try { onData(data, status); } catch (e) { logger.warn(`proxyToLocal onData: ${e.message}`); }
    }
    return res.status(status).json(data);
  };
  const LOCAL_URL = getLocalUrl();
  if (!LOCAL_URL) return finish(503, { error: 'Local server chưa kết nối' });
  try {
    const fetchFn = await getFetch();
    const opts = {
      method,
      headers: { 'Content-Type': 'application/json', 'x-api-key': LOCAL_API_KEY },
    };
    if (body) opts.body = JSON.stringify(body);
    const response = await fetchFn(`${LOCAL_URL}${path}`, opts);
    const text = await response.text();
    let data;
    try { data = JSON.parse(text); } catch {
      return finish(502, { error: `Local server trả về response không hợp lệ (HTTP ${response.status})` });
    }
    return finish(response.status, data);
  } catch (e) {
    return finish(500, { error: `Không thể kết nối local server: ${e.message}` });
  }
}

app.post('/api/restart', (req, res) => proxyToLocal(req, res, 'POST', '/api/restart'));

const dealHistoryStore = require('./src/database/deal-history-store');

// /api/get-deal và /api/get-category giờ trả jobId ngay (chạy job nền ở local
// để tránh timeout ~60s của ngrok free khi quét nhiều màu/nhiều trang) — nên
// không còn kết quả cuối cùng ngay trong response POST nữa. Ghi "Lịch sử lấy
// deal" phải dời sang lúc poll /api/deal-job/:jobId thấy status=done; context
// gốc (url/engine/allColors) lưu tạm theo jobId để ghép lại lúc đó.
const dealJobRequestInfo = new Map(); // jobId -> { url, engine, allColors, ts }
setInterval(() => {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [id, info] of dealJobRequestInfo) {
    if (info.ts < cutoff) dealJobRequestInfo.delete(id);
  }
}, 10 * 60 * 1000);

app.post('/api/get-category', (req, res) => proxyToLocal(req, res, 'POST', '/api/get-category', req.body, (data) => {
  if (!data?.jobId) return;
  dealJobRequestInfo.set(data.jobId, {
    type: 'category', url: String(req.body?.url || '').trim(),
    engine: req.body?.engine || '', ts: Date.now(),
  });
}));

app.post('/api/get-deal', (req, res) => proxyToLocal(req, res, 'POST', '/api/get-deal', req.body, (data) => {
  if (!data || !data.jobId) return;
  dealJobRequestInfo.set(data.jobId, {
    url: String(req.body?.url || '').trim(),
    engine: req.body?.engine || '',
    allColors: !!req.body?.allColors,
    ts: Date.now(),
  });
}));

app.get('/api/deal-job/:jobId', (req, res) => proxyToLocal(req, res, 'GET', `/api/deal-job/${encodeURIComponent(req.params.jobId)}`, null, (data) => {
  if (!data || data.status !== 'done') return;
  const info = dealJobRequestInfo.get(req.params.jobId);
  if (!info) return; // Job không được theo dõi hoặc đã ghi lịch sử.
  dealJobRequestInfo.delete(req.params.jobId);
  let website = '';
  try { website = new URL(info.url).hostname; } catch {}
  const result = data.ok ? (data.result || {}) : {};
  const category = info.type === 'category';
  let categoryTitle = 'Danh mục sản phẩm';
  if (category) {
    try { categoryTitle = decodeURIComponent(new URL(info.url).pathname).split('/').filter(Boolean).join(' / ') || categoryTitle; } catch {}
  }
  const record = dealHistoryStore.create({ title: result.debug?.pageTitle || (category ? categoryTitle : ''), brand: result.brand || '', url: info.url, website, price: result.price || '', log: {
    ...(category ? { action: 'category', products: result.products || [], productCount: result.products?.length || 0, nextUrl: result.nextUrl || null, diag: data.diag || null } : {}),
    status: data.ok ? 'success' : 'error',
    httpStatus: data.ok ? 200 : 500,
    engine: info.engine,
    allColors: info.allColors,
    error: data.ok ? null : (data.error || null),
    debug: result.debug || null,
  } });
  result.historyId = record.id; // để client ghi bổ sung tỷ giá/giá VNĐ đã chọn
}));

app.get('/api/deal-history', (req, res) => {
  if (req.query.activity === '1') return res.json(require('./src/database/deal-activity-store').page(req.query));
  res.json(req.query.page !== undefined
    ? dealHistoryStore.page({ page: req.query.page, limit: req.query.limit })
    : dealHistoryStore.list({ limit: req.query.limit }));
});

app.post('/api/deal-history/:id/pricing', (req, res) => {
  const pricing = dealHistoryStore.setPricing(Number(req.params.id), req.body || {});
  if (!pricing) return res.status(400).json({ error: 'Không lưu được tỷ giá cho lượt lấy deal này.' });
  res.json({ ok: true });
});

app.get('/api/get-deal-image', async (req, res) => {
  const file = req.query.file ? String(req.query.file) : '';
  if (!getLocalUrl()) {
    return res.status(503).json({ error: 'Local server chua ket noi' });
  }
  try {
    const LOCAL_URL = getLocalUrl();
    const fetchFn = await getFetch();
    const qs = file ? `?file=${encodeURIComponent(path.basename(file))}` : '';
    const r = await fetchFn(`${LOCAL_URL}/api/get-deal-image${qs}`, { headers: { 'x-api-key': LOCAL_API_KEY } });
    if (!r.ok) {
      return res.status(r.status).json({ error: 'Khong lay duoc anh san pham tu may local' });
    }
    res.set('Content-Type', r.headers.get('content-type') || 'image/png');
    res.send(Buffer.from(await r.arrayBuffer()));
  } catch (e) {
    res.status(502).json({ error: `Khong ket noi duoc may local: ${e.message}` });
  }
});

// Tra tỷ giá Basso Partner API (website đặt mua / fallback quốc gia Mỹ) để tự
// fill ô "Tỷ giá" ở trang Lấy deal — xem server/src/basso-partner-api.js.
const bassoPartnerApi = require('./src/basso-partner-api');
app.get('/api/exchange-rate', async (req, res) => {
  const website = String(req.query.website || '').trim();
  if (!website) return res.json({ rate: null });
  const group = req.query.group === 'retail' ? 'retail' : 'ctv';
  const brand = req.query.brand ? String(req.query.brand).trim() : undefined;
  const result = await bassoPartnerApi.getExchangeRateForWebsite(website, group, brand);
  res.json(result || { rate: null });
});

// Danh sách brand có tỷ giá riêng theo quốc gia Mỹ — để giao diện cho chọn brand kế bên "Loại khách".
app.get('/api/exchange-rate-brands', async (req, res) => {
  const brands = await bassoPartnerApi.getCountryBrandOptions();
  res.json({ brands, defaultBrand: bassoPartnerApi.DEFAULT_BRAND });
});

// ===== KHO CONTENT =====
const contentStore = require('./src/database/content-store');

app.get('/api/contents', (req, res) => {
  const { search = '', platform = '' } = req.query;
  res.json(contentStore.list({ search, platform }));
});

app.post('/api/contents', upload.array('images', MAX_POST_IMAGES), async (req, res) => {
  const { title, body, tags, platform, category, profiles, link, price } = req.body;
  if (!body) return res.status(400).json({ error: 'Thiếu nội dung bài viết' });
  const imagePaths = (req.files || []).map(f => f.path);
  const newUrls = imagePaths.length ? await persistImages(imagePaths) : [];
  const tagsArr = tags ? tags.split(',').map(t => t.trim()).filter(Boolean) : [];
  const profilesArr = profiles ? (Array.isArray(profiles) ? profiles : [profiles]).filter(Boolean) : [];
  const item = contentStore.create({
    title: (title || '').trim(), body, tags: tagsArr, platform: platform || 'all',
    images: newUrls, category: (category || '').trim(), profiles: profilesArr,
    link: (link || '').trim(), price: (price || '').trim(),
  });
  res.json(item);
});

app.put('/api/contents/:id', upload.array('images', MAX_POST_IMAGES), async (req, res) => {
  const id = Number(req.params.id);
  const { title, body, tags, platform, category, profiles, link, price } = req.body;
  if (!body) return res.status(400).json({ error: 'Thiếu nội dung bài viết' });
  const existing = contentStore.getById(id);
  if (!existing) return res.status(404).json({ error: 'Không tìm thấy content' });
  const imagePaths = (req.files || []).map(f => f.path);
  const newUrls = imagePaths.length ? await persistImages(imagePaths) : [];
  const keepUrls = req.body.keepUrl
    ? (Array.isArray(req.body.keepUrl) ? req.body.keepUrl : [req.body.keepUrl])
    : [];
  // imageOrder (tuỳ chọn): mảng token "keep<i>"/"new<i>" do client gửi để giữ đúng
  // thứ tự ảnh cũ/mới user đã kéo thả sắp xếp. Không có thì giữ hành vi cũ: cũ trước, mới sau.
  let images = [...keepUrls, ...newUrls];
  if (req.body.imageOrder) {
    try {
      const order = JSON.parse(req.body.imageOrder);
      if (Array.isArray(order) && order.length === keepUrls.length + newUrls.length) {
        images = order.map(token => {
          const m = /^(keep|new)(\d+)$/.exec(token);
          if (!m) return undefined;
          const list = m[1] === 'keep' ? keepUrls : newUrls;
          return list[Number(m[2])];
        });
        if (images.some(u => !u)) images = [...keepUrls, ...newUrls];
      }
    } catch {
      images = [...keepUrls, ...newUrls];
    }
  }
  const tagsArr = tags ? tags.split(',').map(t => t.trim()).filter(Boolean) : [];
  const profilesArr = profiles ? (Array.isArray(profiles) ? profiles : [profiles]).filter(Boolean) : [];
  const item = contentStore.update(id, {
    title: (title || '').trim(), body, tags: tagsArr, platform, images,
    category: (category || '').trim(), profiles: profilesArr,
    link: link !== undefined ? link.trim() : undefined,
    price: price !== undefined ? price.trim() : undefined,
  });
  res.json(item);
});

app.delete('/api/contents/:id', (req, res) => {
  const id = Number(req.params.id);
  const ok = contentStore.remove(id);
  if (!ok) return res.status(404).json({ error: 'Không tìm thấy content' });
  res.json({ success: true });
});

// ===== AI CONTENT SUGGEST =====
const settingsStore = require('./src/database/settings-store');
const { CATEGORY_GUIDE_KEY, suggestContent } = require('./src/ai/gemini');

function localUrlToPath(url) {
  // /api/image/YYYY-MM-DD/filename → UPLOADS_DIR/YYYY-MM-DD/filename
  const m = url.match(/^\/api\/image\/([^/]+)\/([^/]+)$/);
  if (m) return path.join(UPLOADS_DIR, m[1], m[2]);
  return null;
}

function getExamplesStore() {
  return JSON.parse(settingsStore.get('ai_guide_examples_v2', '{}'));
}
function setExamplesStore(obj) {
  settingsStore.set('ai_guide_examples_v2', JSON.stringify(obj));
}

app.get('/api/ai/guide', (req, res) => {
  const guides = JSON.parse(settingsStore.get('ai_content_guides', 'null'))
    || { '': settingsStore.get('ai_content_guide', '') };
  const examplesByCategory = getExamplesStore();
  res.json({ guides, examplesByCategory });
});

app.put('/api/ai/guide', express.json(), (req, res) => {
  const { guides } = req.body;
  if (!guides || typeof guides !== 'object') return res.status(400).json({ error: 'guides phải là object' });
  settingsStore.set('ai_content_guides', JSON.stringify(guides));
  res.json({ success: true });
});

app.post('/api/ai/guide/examples', upload.array('images', 10), async (req, res) => {
  const files = req.files || [];
  if (files.length === 0) return res.status(400).json({ error: 'Cần ít nhất 1 ảnh' });
  const category = req.body.category || '';
  try {
    const urls = await persistImages(files.map(f => f.path));
    const store = getExamplesStore();
    store[category] = [...(store[category] || []), ...urls.map(imageUrl => ({ imageUrl }))];
    setExamplesStore(store);
    res.json({ examples: store[category], category });
  } catch (err) {
    logger.error('AI guide examples upload error:', err.message);
    res.status(500).json({ error: err.message });
  } finally {
    for (const f of files) fs.unlink(f.path, () => {});
  }
});

app.delete('/api/ai/guide/examples/:category/:index', (req, res) => {
  const category = req.params.category === '_' ? '' : req.params.category;
  const idx = Number(req.params.index);
  const store = getExamplesStore();
  const list = store[category] || [];
  if (idx < 0 || idx >= list.length) return res.status(404).json({ error: 'Không tìm thấy' });
  list.splice(idx, 1);
  store[category] = list;
  setExamplesStore(store);
  res.json({ examples: list, category });
});

app.post('/api/ai/suggest', upload.array('images', 5), async (req, res) => {
  const files = req.files || [];
  if (files.length === 0) return res.status(400).json({ error: 'Cần ít nhất 1 ảnh' });
  if (!process.env.GEMINI_API_KEY) return res.status(503).json({ error: 'Tính năng AI chưa được cấu hình (thiếu GEMINI_API_KEY)' });
  try {
    const style = req.body.style || 'short';
    const category = req.body.category || '';
    const productName = (req.body.productName || '').trim();
    const guides = JSON.parse(settingsStore.get('ai_content_guides', 'null')) || {};
    // "Tùy chỉnh" viết theo Giọng văn AI đã lưu, không mượn guide của "Ngắn gọn".
    const isCustom = style === 'custom';
    // Yêu cầu riêng cho bài danh mục (nếu đã lưu) dùng cho mọi phong cách.
    const categoryGuide = req.body.contentType === 'category' ? String(guides[CATEGORY_GUIDE_KEY] || '').trim() : '';
    const guide = categoryGuide || guides[`${style}|${category}`]
      || guides[`${style}|`]
      || (!isCustom && (guides[`short|${category}`] || guides[`short|`]))
      || guides['']
      || settingsStore.get('ai_content_guide', '');
    if (isCustom && !String(guide || '').trim()) {
      return res.status(400).json({ error: 'Chưa có giọng văn tùy chỉnh. Vào Lấy deal → Cài đặt → Giọng văn AI để nhập và lưu trước.' });
    }
    const store = getExamplesStore();
    const examples = store[category]?.length ? store[category] : (store[''] || []);
    const examplePaths = examples
      .map(e => localUrlToPath(e.imageUrl))
      .filter(p => p && require('fs').existsSync(p));
    const imagePaths = files.map(f => f.path);
    let prices = [];
    try { prices = JSON.parse(req.body.prices || '[]'); } catch { prices = []; }
    if (!Array.isArray(prices)) prices = [];
    const priceText = String(req.body.priceText || '').trim().slice(0, 100);
    const captionContext = req.body.contentType === 'category' ? {
      type: 'category',
      categoryName: String(req.body.categoryName || '').trim().slice(0, 300),
      website: String(req.body.website || '').trim().slice(0, 200),
      prices: prices.map(p => String(p || '').trim().slice(0, 100)).filter(Boolean).slice(0, 5),
      ...(categoryGuide ? { ownGuide: true } : {}),
    } : (priceText ? { type: 'product', priceText } : req.body.noPrice === '1' ? { type: 'product', noPrice: true } : null);
    const suggestions = await suggestContent(imagePaths, guide, examplePaths, style, category, productName, captionContext);
    res.json({ suggestions });
  } catch (err) {
    logger.error('AI suggest error:', err.message);
    res.status(500).json({ error: err.message });
  } finally {
    for (const f of files) {
      fs.unlink(f.path, () => {});
    }
  }
});

const quickPostJobStore = require('./src/database/quick-post-job-store');
const { createQuickPostScanRunner } = require('./src/quick-post-scan-job');
const runQuickPostScan = createQuickPostScanRunner({
  store: quickPostJobStore, dealHistoryStore,
  getFetch, getLocalUrl, localApiKey: LOCAL_API_KEY, tempDir: TEMP_DIR, fs, path,
  settingsStore, suggestContent, localUrlToPath, persistImages,
  getExchangeRate: bassoPartnerApi.getExchangeRateForWebsite,
});

// "Đăng nhanh" chạy phần quét link/tải ảnh/AI viết caption ở ĐÂY (nền, sống
// qua reload/đóng tab trình duyệt) — khác /api/get-deal vốn chỉ proxy sang
// máy local. Bước đăng bài thật KHÔNG nằm trong job này (xem lý do trong
// quick-post-scan-job.js); client tự đăng sau khi thấy job status=success.
app.post('/api/quick-post-start', (req, res) => {
  const url = String(req.body?.url || '').trim();
  if (!url) return res.status(400).json({ error: 'Thiếu link sản phẩm/danh mục.' });
  let website = '';
  try { website = new URL(url).hostname; } catch { return res.status(400).json({ error: 'Link không hợp lệ.' }); }
  // Báo ngay khi chọn "Tùy chỉnh" mà chưa lưu giọng văn, khỏi quét xong mới lỗi.
  if (req.body?.style === 'custom') {
    const guides = JSON.parse(settingsStore.get('ai_content_guides', 'null')) || {};
    // Chưa biết link là sản phẩm hay danh mục nên có yêu cầu riêng cho danh mục cũng cho chạy.
    const voice = guides['custom|'] || guides[''] || guides[CATEGORY_GUIDE_KEY] || settingsStore.get('ai_content_guide', '');
    if (!String(voice || '').trim()) {
      return res.status(400).json({ error: 'Chưa có giọng văn tùy chỉnh. Vào Lấy deal → Cài đặt → Giọng văn AI để nhập và lưu trước.' });
    }
  }
  const jobId = crypto.randomBytes(8).toString('hex');
  // targets/profileName: client đã tự chọn profile + nơi đăng TRƯỚC khi bấm
  // "Đăng nhanh" (như luồng cũ) — lưu lại theo job để tab "Đang chạy" vẫn
  // biết đăng đi đâu dù job hoàn tất sau khi tab gốc đã reload/đóng.
  const targets = Array.isArray(req.body?.targets) ? req.body.targets : null;
  const profileName = typeof req.body?.profileName === 'string' ? req.body.profileName : '';
  quickPostJobStore.create({ id: jobId, url, website, targets: targets ? { profileName, list: targets } : null });
  runQuickPostScan(jobId, {
    url,
    engine: req.body?.engine || 'firefox',
    proxy: req.body?.proxy || undefined,
    allColors: !!req.body?.allColors,
    style: req.body?.style || 'short',
    priceMode: ['exact', 'masked'].includes(req.body?.priceMode) ? req.body.priceMode : undefined,
    rateGroup: ['retail', 'ctv'].includes(req.body?.rateGroup) ? req.body.rateGroup : undefined,
    rateBrand: typeof req.body?.rateBrand === 'string' && req.body.rateBrand.trim() ? req.body.rateBrand.trim() : undefined,
  }).catch(err => logger.error(`[quick-post-scan ${jobId}] lỗi không bắt được: ${err.message}`));
  res.json({ jobId });
});

app.get('/api/quick-post-jobs', (req, res) => {
  res.json(quickPostJobStore.list({ limit: req.query.limit, status: req.query.status || undefined }));
});

app.get('/api/quick-post-jobs/:id', (req, res) => {
  const job = quickPostJobStore.getById(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job không tồn tại hoặc đã hết hạn' });
  res.json(job);
});

// Chuyển job đã quét/viết caption xong (status=success) sang "posting" —
// NGUYÊN TỬ, chỉ 1 nơi gọi trước thì nơi đó mới được tự đăng (xem claim()).
app.post('/api/quick-post-jobs/:id/claim', (req, res) => {
  const job = quickPostJobStore.claim(req.params.id);
  if (!job) return res.status(409).json({ ok: false, error: 'Job chưa xong hoặc đã được đăng.' });
  res.json({ ok: true, job });
});

// Client gọi SAU KHI đã tự gửi bài xong (dù thành công hay lỗi) để job
// không bị kẹt mãi ở "posting" trên tab "Đang chạy" — giữ nguyên kết quả
// quét/caption cũ (results), chỉ thêm outcome của bước đăng.
app.post('/api/quick-post-jobs/:id/finish', (req, res) => {
  const job = quickPostJobStore.getById(req.params.id);
  if (!job) return res.status(404).json({ error: 'Job không tồn tại hoặc đã hết hạn' });
  const ok = !!req.body?.ok;
  const outcome = Array.isArray(req.body?.outcome) ? req.body.outcome : null;
  quickPostJobStore.update(req.params.id, {
    status: ok ? 'posted' : 'post-error',
    results: { ...(job.results || {}), postOutcome: outcome, ...(ok ? { postedAt: new Date().toISOString() } : {}) },
    error: ok ? null : String(req.body?.error || 'Lỗi không rõ khi đăng bài.'),
  });
  res.json({ ok: true });
});

// Create a passive content-library draft only; posting remains a separate user action.
const { createProductDraft } = require('./src/ai/product-draft');
// Same-origin fallback for browsers blocked by CDN CORS. Reuse the restricted
// downloader (HTTPS Macy's product images only, no redirects, 12 MB, 30 seconds).
app.get('/api/product-image', async (req, res) => {
  const fsp = require('node:fs/promises');
  const { validateImageUrl, downloadImage } = require('./src/ai/product-draft');
  let dir;
  try {
    const url = validateImageUrl(String(req.query.url || ''));
    dir = await fsp.mkdtemp(path.join(TEMP_DIR, 'product-image-'));
    const file = await downloadImage(url, path.join(dir, 'image'));
    const bytes = await fsp.readFile(file);
    res.type(path.extname(file)).send(bytes);
  } catch (error) {
    res.status(400).json({ error: 'Không tải được ảnh sản phẩm: ' + error.message });
  } finally {
    if (dir) await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

app.post('/api/product-drafts', async (req, res) => {
  try {
    const item = await createProductDraft(req.body, { persistImages, create: value => contentStore.create(value) });
    res.json({ item });
  } catch (err) {
    logger.warn('Product draft failed: ' + err.message);
    res.status(400).json({ error: err.message || 'Không tạo được bản nháp. Kiểm tra tên, nội dung và ảnh CDN Macy’s rồi thử lại.' });
  }
});

// ===== ZALO POST =====
// Metadata lưu tạm khi job Zalo đang xử lý (processing: true) để ghi log khi done
const _pendingZaloLogs = new Map(); // jobId → metadata
// Cache kết quả done để trả lại nếu poll lại sau khi local đã xóa job
const _zaloJobDoneCache = new Map(); // jobId → {status, success, error, ts}
setInterval(() => {
  const cutoff = Date.now() - 2 * 60 * 60 * 1000; // 2h TTL
  for (const [id, m] of _pendingZaloLogs) {
    if ((m.lastSeenAt || m.ts) < cutoff) _pendingZaloLogs.delete(id);
  }
  for (const [id, m] of _zaloJobDoneCache) {
    if (m.ts < cutoff) _zaloJobDoneCache.delete(id);
  }
}, 60 * 60 * 1000);

// Task nền: cloud TỰ poll local đến khi job Zalo xong, rồi lưu cache + complete
// pending row — giống FB queuePost/pollLocalJob. Trước đây việc phát hiện done chỉ
// xảy ra khi frontend poll /api/zalo/status (lazy + forward mỗi lần) → mong manh.
// Giờ cloud chủ động drive job tới hoàn thành; frontend chỉ cần đọc _zaloJobDoneCache.
async function _driveZaloJob(jobId, maxWaitMs = 10 * 60 * 1000) {
  let deadline = Date.now() + maxWaitMs;
  let uncertainAt = null;
  const fetchFn = await getFetch();
  // Keep reconciling uncertain delivery for up to two hours, without re-posting.
  while (uncertainAt === null || Date.now() - uncertainAt < 2 * 60 * 60 * 1000) {
    await new Promise(r => setTimeout(r, uncertainAt === null ? 2000 : 15000));
    if (_zaloJobDoneCache.has(jobId)) return;
    const LOCAL_URL = getLocalUrl();
    if (LOCAL_URL) {
      try {
        const resp = await fetchFn(LOCAL_URL + '/api/zalo/status/' + jobId, {
          headers: { 'x-api-key': LOCAL_API_KEY }, signal: AbortSignal.timeout(10000),
        });
        if (resp.ok) {
          const d = JSON.parse(await resp.text());
          if (d.status === 'done') {
            _completeZaloJob(jobId, { success: !!d.success, error: d.error || null });
            return;
          }
          if (d.status === 'processing') {
            const meta = _pendingZaloLogs.get(jobId);
            if (meta) meta.lastSeenAt = Date.now();
            // Queue/stagger/semaphore waiting does not spend execution time.
            if (d.queued === true) { deadline = Date.now() + maxWaitMs; uncertainAt = null; }
          }
        }
      } catch (e) {
        logger.warn('[driveZalo] ' + jobId + ' poll error: ' + e.message);
      }
    }
    if (uncertainAt === null && Date.now() >= deadline) {
      uncertainAt = Date.now();
      logger.warn('[driveZalo] ' + jobId + ' chưa xác nhận kết quả; tiếp tục đối soát, không đăng lại');
      // This exact recoverable marker can be replaced by a late result, unlike
      // cancellation or confirmed failures. Do not write a terminal done cache.
      postLogger.completePendingByJobId(jobId, {
        success: false, error: 'Timeout - không xác nhận được kết quả',
      });
    }
  }
}

// Lưu cache done + complete pending DB row (dùng chung cho cả driveZalo và frontend poll)
function _completeZaloJob(jobId, { success, error }) {
  if (_zaloJobDoneCache.has(jobId)) return;
  _zaloJobDoneCache.set(jobId, { status: 'done', success: !!success, error: error || null, ts: Date.now() });
  // Bắn SSE giống FB → frontend nhận kết quả tức thì, đánh thức poll đang sleep
  sseNotify(jobId, 'done', { success: !!success, error: error || null }, null);
  const donePayload = { success: !!success, error: error || null, postUrl: null };
  const meta = _pendingZaloLogs.get(jobId);
  try {
    if (meta) {
      _pendingZaloLogs.delete(jobId);
      if (meta.pendingLogId) {
        const r = postLogger.completePendingPost(meta.pendingLogId, donePayload);
        if (r.changes === 0) {
          const r2 = postLogger.completePendingByJobId(jobId, donePayload);
          logger.info(`[completeZalo] ${jobId} fallback job_id → ${r2.changes} row(s)`);
        } else {
          logger.info(`[completeZalo] ${jobId} completePendingPost → ${r.changes} row(s)`);
        }
      } else {
        const r = postLogger.completePendingByJobId(jobId, donePayload);
        if (r.changes === 0) {
          postLogger.logPost({
            profile: meta.profile, profileName: meta.profileName, platform: 'zalo',
            target: 'group', groupName: meta.groupName, message: meta.message,
            imageCount: meta.imageCount, success: !!success, error: error || null,
            postUrl: null, source: 'web', images: meta.images, batchId: meta.batchId,
            website: meta.website || null,
          });
        }
      }
    } else {
      const r = postLogger.completePendingByJobId(jobId, donePayload);
      logger.info(`[completeZalo] ${jobId} (no meta) job_id → ${r.changes} row(s)`);
    }
  } catch (e) {
    logger.error(`[completeZalo] ${jobId} error: ${e.message}`);
  }
}

app.post('/api/zalo/post', upload.array('images', MAX_POST_IMAGES), async (req, res) => {
  const LOCAL_URL = getLocalUrl();
  if (!LOCAL_URL) {
    // Ghi log Failed ngay — nếu không, bài biến mất hoàn toàn khỏi dashboard vì
    // chưa có dòng pending nào được tạo ở điểm này.
    const { profile, zaloAccountName, groupName, message, batchId, website } = req.body;
    postLogger.logPost({
      profile: zaloAccountName || profile || 'zalo',
      profileName: zaloAccountName || profile || 'Zalo',
      platform: 'zalo',
      target: 'group',
      groupName: groupName || '',
      message: message || '',
      imageCount: (req.files || []).length,
      success: false,
      error: 'Local server chưa kết nối',
      postUrl: null,
      source: 'web',
      images: null,
      batchId: batchId || null,
      website: website || null,
    });
    return res.status(503).json({ error: 'Local server chưa kết nối' });
  }

  const imagePaths = (req.files || []).map(f => f.path);
  // Persist ảnh trước khi proxy — đảm bảo files còn tồn tại (ReadStream chưa consume)
  const zaloImageUrls = await persistImages(imagePaths);
  try {
    const fetchFn = await getFetch();
    const FormData = (await import('form-data')).default;
    const form = new FormData();
    const { profile, zaloAccountName, groupName, message, batchId, website } = req.body;
    const accountName = zaloAccountName || profile;
    if (accountName) form.append('zaloAccountName', accountName);
    if (groupName) form.append('groupName', groupName);
    if (message) form.append('message', message);
    if (website) form.append('website', website);
    for (const p of imagePaths) {
      form.append('images', fs.createReadStream(p), {
        filename: path.basename(p),
        contentType: 'image/jpeg',
      });
    }

    // Buffer toàn bộ multipart để có Content-Length chính xác — Cloudflare Tunnel
    // truncates chunked streams without Content-Length.
    const body = await new Promise((resolve, reject) => {
      const chunks = [];
      const sink = new PassThrough();
      sink.on('data', c => chunks.push(c));
      sink.on('end', () => resolve(Buffer.concat(chunks)));
      sink.on('error', reject);
      form.on('error', reject);
      form.pipe(sink);
    });

    const response = await fetchFn(`${LOCAL_URL}/api/zalo/post`, {
      method: 'POST',
      headers: {
        ...form.getHeaders(),
        'Content-Length': String(body.length),
        'x-api-key': LOCAL_API_KEY,
      },
      body,
    });
    const text = await response.text();
    let data;
    try { data = JSON.parse(text); }
    catch { data = { error: `Local trả non-JSON (${response.status}): ${text.slice(0, 200)}` }; }

    // Pre-insert pending DB row để dashboard có source of truth ngay từ đầu
    // (giống FB flow — completePendingPost sẽ update khi job xong)
    let zaloPendingLogId = null;
    if (data.processing && data.jobId) {
      const _pendingArgs = {
        profile: accountName || 'zalo',
        profileName: accountName || 'Zalo',
        platform: 'zalo',
        target: 'group',
        groupName: groupName || '',
        message: message || '',
        imageCount: imagePaths.length,
        source: 'web',
        images: zaloImageUrls,
        batchId: batchId || null,
        jobId: data.jobId,
        website: website || null,
        ownerEmail: req.user && req.user.email,
      };
      // Retry 1 lần để qua được lỗi DB-busy tạm thời; log full stack để lần sau
      // còn truy được nguyên nhân nếu lỗi mang tính hệ thống (schema/constraint).
      for (let _try = 0; _try < 2 && !zaloPendingLogId; _try++) {
        try {
          zaloPendingLogId = postLogger.insertPendingPost(_pendingArgs);
        } catch (e) {
          logger.error(`[zalo/post] insertPendingPost lỗi (lần ${_try + 1}): ${e.stack || e.message}`);
        }
      }
      if (!zaloPendingLogId) {
        // Không tạo được pending row → vẫn giữ meta bên dưới để _completeZaloJob
        // logPost fallback khi job xong; nếu job kẹt, driveZalo timeout cũng sẽ
        // ghi dòng kết quả. Dashboard không bao giờ mất dấu bài Zalo.
        logger.warn(`[zalo/post] ${data.jobId}: không tạo được pending row, sẽ ghi log kết quả cuối khi job xong/timeout`);
      }
      _pendingZaloLogs.set(data.jobId, {
        profile: accountName || 'zalo',
        profileName: accountName || 'Zalo',
        groupName: groupName || '',
        message: message || '',
        imageCount: imagePaths.length,
        images: zaloImageUrls,
        batchId: batchId || null,
        pendingLogId: zaloPendingLogId,
        website: website || null,
        ts: Date.now(),
      });
      // Cloud tự drive job tới hoàn thành ở nền (không phụ thuộc frontend poll)
      _driveZaloJob(data.jobId).catch(e => logger.warn(`[driveZalo] spawn error: ${e.message}`));
    } else {
      // Kết quả đồng bộ (hiếm) — ghi log ngay
      postLogger.logPost({
        profile: accountName || 'zalo',
        profileName: accountName || 'Zalo',
        platform: 'zalo',
        target: 'group',
        groupName: groupName || '',
        message: message || '',
        imageCount: imagePaths.length,
        success: !!data.success,
        error: data.error || null,
        postUrl: data.postUrl || null,
        source: 'web',
        images: zaloImageUrls,
        batchId: batchId || null,
        website: website || null,
      });
    }

    // Trả pendingLogId về frontend để tracking giống FB
    const responseData = zaloPendingLogId ? { ...data, pendingLogId: zaloPendingLogId } : data;
    return res.status(response.status).json(responseData);
  } catch (e) {
    // Fetch sang local lỗi/timeout giữa đường — chưa chắc local đã nhận hay chưa,
    // nhưng vẫn phải ghi Failed để bài không biến mất khỏi dashboard.
    const { profile, zaloAccountName, groupName, message, batchId, website } = req.body;
    postLogger.logPost({
      profile: zaloAccountName || profile || 'zalo',
      profileName: zaloAccountName || profile || 'Zalo',
      platform: 'zalo',
      target: 'group',
      groupName: groupName || '',
      message: message || '',
      imageCount: imagePaths.length,
      success: false,
      error: `Lỗi proxy Zalo post: ${e.message}`,
      postUrl: null,
      source: 'web',
      images: zaloImageUrls,
      batchId: batchId || null,
      website: website || null,
    });
    return res.status(500).json({ error: `Lỗi proxy Zalo post: ${e.message}` });
  } finally {
    cleanupFiles(imagePaths);
  }
});

app.get('/api/zalo/status/:jobId', async (req, res) => {
  const jobId = req.params.jobId;

  // Trả ngay từ cache nếu job đã done (local có thể đã xóa job khỏi memory)
  const cached = _zaloJobDoneCache.get(jobId);
  if (cached) { logger.info(`[zalo/status] ${jobId} → cache hit done`); return res.json(cached); }

  const LOCAL_URL = getLocalUrl();
  if (!LOCAL_URL) return res.status(503).json({ error: 'Local server chưa kết nối' });
  try {
    const fetchFn = await getFetch();
    const response = await fetchFn(`${LOCAL_URL}/api/zalo/status/${jobId}`, {
      headers: { 'x-api-key': LOCAL_API_KEY },
      signal: AbortSignal.timeout(10000), // 10s timeout — tránh treo vô hạn
    });
    // Đọc body 1 lần duy nhất (stream không đọc lại được)
    const localText = await response.text();
    let data;
    try { data = JSON.parse(localText); } catch { data = { error: localText.slice(0, 200) }; }
    logger.info(`[zalo/status] ${jobId} → local HTTP ${response.status} status=${data?.status} success=${data?.success}`);

    // Nếu local trả 404 (job đã bị xóa) nhưng job vẫn đang pending → trả processing
    // Ngoại trừ: nếu pending row trong DB đã được complete (success != -1), job đã xong
    if (response.status === 404 && _pendingZaloLogs.has(jobId)) {
      const meta = _pendingZaloLogs.get(jobId);
      if (meta && meta.pendingLogId) {
        try {
          const rows = postLogger.getPendingPosts();
          const stillPending = rows.some(r => r.id === meta.pendingLogId);
          if (!stillPending) {
            _pendingZaloLogs.delete(jobId);
            const cached = _zaloJobDoneCache.get(jobId);
            if (cached) return res.json(cached);
            return res.json({ status: 'done', success: false, error: 'Job completed (status unknown after local restart)' });
          }
        } catch {}
      }
      return res.json({ status: 'processing' });
    }

    if (data && data.status === 'done') {
      _completeZaloJob(jobId, { success: !!data.success, error: data.error || null });
    }

    return res.status(response.status).json(data);
  } catch (e) {
    return res.status(500).json({ error: e.message });
  }
});

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// ===== Auth & Permissions API =====

// Lấy thông tin user đang login (từ basso.vn) + quyền hạn trong Xeko.
// Public endpoint — dùng để frontend biết redirect login hay không.
app.get('/api/me', async (req, res) => {
  const cookie = req.headers.cookie || '';
  const user = await auth.verifyBassoSession(cookie);
  if (!user) {
    return res.status(401).json({ success: false, code: 'NOT_LOGGED_IN' });
  }
  if (!permissions.hasAccess(user.email)) {
    return res.status(403).json({
      success: false,
      code: 'NO_XEKO_ACCESS',
      email: user.email,
      message: 'Tài khoản chưa được phân quyền sử dụng Xeko',
    });
  }
  const info = permissions.getUser(user.email);
  res.json({
    success: true,
    email: user.email,
    name: (info && info.name) || '',
    roles: user.roles,
    isXekoAdmin: permissions.isXekoAdmin(user.email),
    isSuperAdmin: permissions.isSuperAdmin(user.email),
    allProfiles: permissions.getAllowedProfileKeys(user.email) === null,
    allowedProfiles: permissions.getAllowedProfileKeys(user.email),
  });
});

// Danh sách user (admin Xeko)
app.get('/api/admin/users', auth.requireAdmin(), (req, res) => {
  res.json({ users: permissions.listUsers(), superAdmin: permissions.SUPER_ADMIN_EMAIL });
});

// Tạo / cập nhật user (admin Xeko)
app.post('/api/admin/users', auth.requireAdmin(), (req, res) => {
  try {
    const { email, name, isXekoAdmin: admin, allProfiles, profiles, note } = req.body || {};
    const u = permissions.upsertUser({ email, name, isXekoAdmin: admin, allProfiles, profiles, note });
    res.json({ success: true, user: u });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Xoá user (admin Xeko)
app.delete('/api/admin/users/:email', auth.requireAdmin(), (req, res) => {
  try {
    const ok = permissions.deleteUser(req.params.email);
    if (!ok) return res.status(404).json({ error: 'Không tìm thấy user' });
    res.json({ success: true });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// Force-sync permissions từ local server (dùng khi remote mất data sau deploy)
app.post('/api/admin/sync-permissions', auth.requireAdmin(), async (req, res) => {
  try {
    const restored = await permissions.restoreFromLocal();
    if (restored) {
      const data = permissions.load();
      return res.json({ success: true, restored: true, count: Object.keys(data.users).length });
    }
    return res.status(503).json({ error: 'Local server chưa kết nối hoặc chưa có file permissions. Hãy chạy local server trước.' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Kéo channels từ local server về remote (dùng khi remote mất data sau deploy)
async function syncChannelsFromLocal() {
  const LOCAL_URL = getLocalUrl();
  if (!LOCAL_URL) return false;
  try {
    const fetchFn = await getFetch();
    const res = await fetchFn(`${LOCAL_URL}/api/channels`, {
      headers: { 'x-api-key': LOCAL_API_KEY },
    });
    if (!res.ok) return false;
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { return false; }
    if (!data || typeof data !== 'object') return false;
    // Chỉ sync nếu local có data thực (tránh ghi đè remote bằng object rỗng)
    const hasData = (data.fbGroups?.length > 0) || (data.fbPages?.length > 0) || (data.zaloGroups?.length > 0);
    if (!hasData) return false;
    saveChannels(data);
    logger.info(`channels synced from LOCAL (fbGroups=${data.fbGroups?.length || 0}, fbPages=${data.fbPages?.length || 0}, zalo=${data.zaloGroups?.length || 0})`);
    return true;
  } catch (e) {
    logger.info(`syncChannelsFromLocal: ${e.message}`);
    return false;
  }
}

async function syncProxiesFromLocal() {
  const LOCAL_URL = getLocalUrl();
  if (!LOCAL_URL) return false;
  try {
    const fetchFn = await getFetch();
    const res = await fetchFn(`${LOCAL_URL}/api/proxies`, {
      headers: { 'x-api-key': LOCAL_API_KEY },
    });
    if (!res.ok) return false;
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { return false; }
    if (!Array.isArray(data) || data.length === 0) return false;
    saveProxyList(data);
    logger.info(`proxies synced from LOCAL (count=${data.length})`);
    return true;
  } catch (e) {
    logger.info(`syncProxiesFromLocal: ${e.message}`);
    return false;
  }
}

async function pushProxyListToLocal(list) {
  const LOCAL_URL = getLocalUrl();
  if (!LOCAL_URL) return;
  try {
    const fetchFn = await getFetch();
    await fetchFn(`${LOCAL_URL}/api/proxies/bulk`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', 'x-api-key': LOCAL_API_KEY },
      body: JSON.stringify({ proxies: list }),
    });
  } catch (e) {
    logger.info(`pushProxyListToLocal: ${e.message}`);
  }
}

app.post('/api/proxies/sync-from-local', auth.requireAdmin(), async (req, res) => {
  try {
    const ok = await syncProxiesFromLocal();
    if (ok) return res.json({ success: true, count: loadProxyList().length });
    return res.status(503).json({ error: 'Local server chưa kết nối hoặc chưa có data proxies.' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/api/channels/sync-from-local', auth.requireAdmin(), async (req, res) => {
  try {
    const ok = await syncChannelsFromLocal();
    if (ok) {
      const data = loadChannels();
      return res.json({ success: true, fbGroups: data.fbGroups?.length || 0, fbPages: data.fbPages?.length || 0, zaloGroups: data.zaloGroups?.length || 0 });
    }
    return res.status(503).json({ error: 'Local server chưa kết nối hoặc chưa có data channels. Hãy chạy local server trước.' });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Local server tự đăng ký URL tunnel mới khi khởi động
let dynamicLocalUrl = process.env.PLAYWRIGHT_LOCAL_URL || null;

const apiKeyHelper = require('./src/utils/api-key');
app.post('/api/register-local', (req, res) => {
  const { url } = req.body;
  if (!apiKeyHelper.verify(req)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  if (!url) return res.status(400).json({ error: 'Missing url' });
  dynamicLocalUrl = url;
  process.env.PLAYWRIGHT_LOCAL_URL = url; // Cập nhật để playwright-proxy đọc URL mới
  logger.info(`Local server đã đăng ký URL mới: ${url}`);
  res.json({ success: true, message: `Đã cập nhật URL: ${url}` });

  // Sync user-permissions với LOCAL. register-local là HEARTBEAT (~30s/lần), nên
  // KHÔNG được kéo-đè vô điều kiện: nếu không sẽ ghi đè phân quyền admin vừa sửa
  // trên web bằng bản cũ của LOCAL (bug "tick profile xong tự về 'chưa gán'").
  //  - REMOTE trống (chỉ còn super-admin): kéo từ LOCAL về để hồi phục sau restart.
  //  - REMOTE đã có data: chỉ ĐẨY lên LOCAL làm backup, không ghi đè bản remote.
  if (permissions.isEffectivelyEmpty()) {
    permissions.syncOnRegister().catch(e => logger.warn(`syncOnRegister: ${e.message}`));
  } else {
    permissions.syncToLocal().catch(e => logger.info(`syncToLocal: ${e.message}`));
  }
  // Sync channels từ LOCAL nếu remote chưa có data (chỉ sync khi channels.json trống).
  const existing = loadChannels();
  const remoteEmpty = !existing.fbGroups?.length && !existing.fbPages?.length && !existing.zaloGroups?.length;
  if (remoteEmpty) syncChannelsFromLocal().catch(e => logger.info(`autoSyncChannels: ${e.message}`));
  // Sync proxies từ LOCAL nếu remote chưa có data.
  const remoteProxiesEmpty = !loadProxyList().length;
  if (remoteProxiesEmpty) syncProxiesFromLocal().catch(e => logger.info(`autoSyncProxies: ${e.message}`));
});

// Override PLAYWRIGHT_LOCAL_URL bằng dynamicLocalUrl nếu có
function getLocalUrl() {
  return dynamicLocalUrl || process.env.PLAYWRIGHT_LOCAL_URL;
}

// Wire permissions module với LOCAL endpoint để sync data
permissions.configureSync({
  getLocalUrl,
  apiKey: LOCAL_API_KEY,
});

// ===== KHO BÀI (saved post templates) =====
const SAVED_POSTS_FILE = process.env.XEKO_DATA_DIR
  ? path.join(path.resolve(process.env.XEKO_DATA_DIR), 'data/saved-posts.json')
  : path.resolve(__dirname, '../data/saved-posts.json');
const SAVED_POSTS_IMG_DIR = process.env.XEKO_DATA_DIR
  ? path.join(path.resolve(process.env.XEKO_DATA_DIR), 'data/saved-posts-images')
  : path.resolve(__dirname, '../data/saved-posts-images');
if (!fs.existsSync(SAVED_POSTS_IMG_DIR)) fs.mkdirSync(SAVED_POSTS_IMG_DIR, { recursive: true });

function loadSavedPosts() {
  try { if (fs.existsSync(SAVED_POSTS_FILE)) return JSON.parse(fs.readFileSync(SAVED_POSTS_FILE, 'utf8')); } catch {}
  return [];
}
function writeSavedPosts(posts) {
  const dir = path.dirname(SAVED_POSTS_FILE);
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(SAVED_POSTS_FILE, JSON.stringify(posts, null, 2));
  scheduleDataCommit('chore: auto-save saved-posts');
}

app.get('/api/saved-posts', (req, res) => {
  res.json({ posts: loadSavedPosts() });
});

app.post('/api/saved-posts', upload.array('images', MAX_POST_IMAGES), (req, res) => {
  const { message, category, profile, channel } = req.body;
  const id = Date.now();
  const posts = loadSavedPosts();
  const imagePaths = [];
  if (req.files && req.files.length > 0) {
    const dir = path.join(SAVED_POSTS_IMG_DIR, String(id));
    fs.mkdirSync(dir, { recursive: true });
    req.files.forEach((f, i) => {
      const dest = path.join(dir, `${i}${path.extname(f.path) || '.jpg'}`);
      fs.renameSync(f.path, dest);
      imagePaths.push(dest);
    });
  }
  const post = { id, message: message || '', category: category || '', profile: profile || '', channel: channel || '', imagePaths, createdAt: new Date().toISOString() };
  posts.push(post);
  writeSavedPosts(posts);
  res.json({ success: true, post });
});

app.put('/api/saved-posts/:id', upload.array('images', MAX_POST_IMAGES), (req, res) => {
  const id = parseInt(req.params.id);
  const posts = loadSavedPosts();
  const idx = posts.findIndex(p => p.id === id);
  if (idx === -1) {
    (req.files || []).forEach(f => { try { fs.unlinkSync(f.path); } catch {} });
    return res.status(404).json({ error: 'Không tìm thấy' });
  }
  const post = posts[idx];
  const { message, category, profile, channel } = req.body;
  if (message !== undefined) post.message = message;
  if (category !== undefined) post.category = category;
  if (profile !== undefined) post.profile = profile;
  if (channel !== undefined) post.channel = channel;
  if (req.files && req.files.length > 0) {
    (post.imagePaths || []).forEach(p => { try { fs.unlinkSync(p); } catch {} });
    try { fs.rmSync(path.join(SAVED_POSTS_IMG_DIR, String(id)), { recursive: true, force: true }); } catch {}
    const dir = path.join(SAVED_POSTS_IMG_DIR, String(id));
    fs.mkdirSync(dir, { recursive: true });
    post.imagePaths = req.files.map((f, i) => {
      const dest = path.join(dir, `${i}${path.extname(f.path) || '.jpg'}`);
      fs.renameSync(f.path, dest);
      return dest;
    });
  }
  writeSavedPosts(posts);
  res.json({ success: true, post });
});

app.delete('/api/saved-posts/:id', (req, res) => {
  const id = parseInt(req.params.id);
  const posts = loadSavedPosts();
  const idx = posts.findIndex(p => p.id === id);
  if (idx === -1) return res.status(404).json({ error: 'Không tìm thấy' });
  const post = posts[idx];
  (post.imagePaths || []).forEach(p => { try { fs.unlinkSync(p); } catch {} });
  try { fs.rmSync(path.join(SAVED_POSTS_IMG_DIR, String(id)), { recursive: true, force: true }); } catch {}
  posts.splice(idx, 1);
  writeSavedPosts(posts);
  res.json({ success: true });
});

app.post('/api/saved-posts/batch-delete', (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids)) return res.status(400).json({ error: 'ids phải là mảng' });
  let posts = loadSavedPosts();
  let deleted = 0;
  for (const rawId of ids) {
    const id = parseInt(rawId);
    const idx = posts.findIndex(p => p.id === id);
    if (idx !== -1) {
      const post = posts[idx];
      (post.imagePaths || []).forEach(p => { try { fs.unlinkSync(p); } catch {} });
      try { fs.rmSync(path.join(SAVED_POSTS_IMG_DIR, String(id)), { recursive: true, force: true }); } catch {}
      posts.splice(idx, 1);
      deleted++;
    }
  }
  writeSavedPosts(posts);
  res.json({ success: true, deleted });
});

app.get('/api/saved-post-image/:id/:index', (req, res) => {
  const id = parseInt(req.params.id);
  const index = parseInt(req.params.index);
  if (isNaN(id) || isNaN(index)) return res.status(400).send('Bad request');
  const post = loadSavedPosts().find(p => p.id === id);
  if (!post || !(post.imagePaths || [])[index]) return res.status(404).send('Not found');
  const filePath = post.imagePaths[index];
  if (!path.resolve(filePath).startsWith(SAVED_POSTS_IMG_DIR)) return res.status(400).send('Bad request');
  if (fs.existsSync(filePath)) return res.sendFile(path.resolve(filePath));
  res.status(404).send('Not found');
});

// ===== SEEDING API =====

app.post('/api/seed', upload.array('images', 10), async (req, res) => {
  const { postLogId, postUrl, profile, message } = req.body;
  const imagePaths = (req.files || []).map(f => f.path);

  if (!postUrl) {
    cleanupFiles(imagePaths);
    return res.status(400).json({ error: 'Thiếu postUrl' });
  }
  if (!profile) {
    cleanupFiles(imagePaths);
    return res.status(400).json({ error: 'Thiếu profile' });
  }
  if (!playwright.profileExists(profile)) {
    cleanupFiles(imagePaths);
    return res.status(400).json({ error: `Profile "${profile}" không tồn tại` });
  }

  const imageUrls = await persistImages(imagePaths);
  const jobId = createJob();
  res.json({ jobId, status: 'pending' });

  queuePost(async () => {
    try {
      const result = await playwright.postComment({ postUrl, message, imagePaths, profile });
      const profileData = playwright.getActiveProfile();
      seedStore.logSeed({
        postLogId: postLogId ? Number(postLogId) : null,
        postUrl,
        profile,
        profileName: profileData ? profileData.name : profile,
        platform: 'facebook',
        message,
        imageCount: imagePaths.length,
        images: imageUrls,
        success: result.success,
        error: result.error,
      });
      setJobResult(jobId, result);
    } catch (e) {
      seedStore.logSeed({
        postLogId: postLogId ? Number(postLogId) : null,
        postUrl,
        profile,
        profileName: profile,
        platform: 'facebook',
        message,
        imageCount: imagePaths.length,
        images: imageUrls,
        success: false,
        error: e.message,
      });
      setJobError(jobId, e.message);
    } finally {
      cleanupFiles(imagePaths);
    }
  }, profile);
});

// Tổng hợp seeding theo post_url cho cột Seeding ở dashboard
app.get('/api/seed-logs/summary', (req, res) => {
  try {
    res.json(seedStore.getSeedSummary());
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/api/seed-logs', (req, res) => {
  const { postLogId, postUrl } = req.query;
  try {
    let rows;
    if (postLogId) rows = seedStore.getSeedLogs(Number(postLogId));
    else if (postUrl) rows = seedStore.getSeedLogsByUrl(postUrl);
    else rows = [];
    res.json(rows);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Endpoint nhẹ cho proxy: chỉ thực thi comment, không log DB, trả jobId
app.post('/api/do-comment', upload.array('images', 10), async (req, res) => {
  const { postUrl, profile, message } = req.body;
  const imagePaths = (req.files || []).map(f => f.path);
  if (!postUrl) { cleanupFiles(imagePaths); return res.status(400).json({ error: 'Thiếu postUrl' }); }
  if (!profile) { cleanupFiles(imagePaths); return res.status(400).json({ error: 'Thiếu profile' }); }

  const jobId = createJob();
  res.json({ jobId });

  queuePost(async () => {
    try {
      const result = await playwright.postComment({ postUrl, message: message || '', imagePaths, profile });
      setJobResult(jobId, result);
    } catch (e) {
      setJobError(jobId, e.message);
    } finally {
      cleanupFiles(imagePaths);
    }
  }, profile);
});

app.delete('/api/seed-logs/:id', (req, res) => {
  try {
    seedStore.deleteSeedLog(Number(req.params.id));
    res.json({ success: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Global error middleware: tra JSON ro rang thay vi plain text "Internal Server"
// (rat huu ich khi multer/playwright/db throw uncaught -> client se thay nguyen nhan that)
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);

  // Multer errors
  if (err && err.name === 'MulterError') {
    const map = {
      LIMIT_FILE_SIZE: 'Ảnh quá lớn (>25MB/ảnh). Resize trước khi upload nhé!',
      LIMIT_FILE_COUNT: `Vượt quá ${MAX_POST_IMAGES} ảnh / bài. Chia thành nhiều bài nha.`,
      LIMIT_UNEXPECTED_FILE: `Vượt quá ${MAX_POST_IMAGES} ảnh / bài.`,
      LIMIT_PART_COUNT: 'Form data quá nhiều phần.',
    };
    const msg = map[err.code] || `Upload lỗi: ${err.message}`;
    logger.warn(`Multer error: ${err.code} - ${err.message}`);
    return res.status(400).json({ error: msg, code: err.code });
  }

  // FileFilter error (custom Error throw từ fileFilter)
  if (err && err.message && err.message.startsWith('File "')) {
    logger.warn(`File filter reject: ${err.message}`);
    return res.status(400).json({ error: err.message });
  }

  // Generic uncaught error
  logger.error(`Unhandled error: ${err && err.stack || err}`);
  res.status(500).json({
    error: (err && err.message) || 'Lỗi server không xác định',
  });
});

app.listen(config.server.port, () => {
  logger.info(`Web server đang chạy: http://localhost:${config.server.port}`);
  // Khoi phuc lich tu DB: re-schedule lich tuong lai + catch-up lich qua han
  try {
    scheduler.init();
    scheduler.initSeeds();
    retryQueue.init(runRetry);
  } catch (e) {
    logger.error(`Scheduler init error: ${e.message}`);
  }
  // Direct-IP mode: PLAYWRIGHT_LOCAL_URL set static → sync permissions từ LOCAL ngay khi start.
  // (Tunnel mode dùng /api/register-local handler để trigger sync khi LOCAL phone home.)
  if (getLocalUrl()) {
    permissions.syncOnRegister({ maxRetries: 3, retryDelay: 3000 }).catch(e => logger.warn(`startup syncOnRegister: ${e.message}`));
  }
});

process.on('SIGINT', async () => {
  await playwright.closeBrowser();
  process.exit(0);
});
