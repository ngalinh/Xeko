(() => {

const BASE_URL = window.location.pathname.replace(/\/[^/]*$/, '').replace(/\/$/, '');

const root = document.querySelector('[data-deal-app]');
const $ = (id) => root.querySelector('[data-deal-id=' + id + ']');
const btn = $('go');
let currentDeal = null;
let currentDownloads = []; // hàm tải từng ảnh, dùng lại cho nút "Tải tất cả ảnh"

const quickPostBtn = $('quick-post');
function quickPostTargets(profile, selected) {
  const cfg = (_dealChannelsData.profileChannels || {})[profile] || {};
  const targets = [];
  for (const ch of selected) {
    if (ch.type === 'personal') targets.push({ label: 'Profile', path: '/api/post', fields: { target: 'personal', profile } });
    else if (ch.type === 'group' || ch.type === 'page') {
      const groups = ch.type === 'group'
        ? (_dealChannelsData.fbGroups || []).filter(g => (cfg.fbGroups || []).includes(g.key) && ((g.category || '').trim() || 'Chưa phân loại') === ch.category)
        : (_dealChannelsData.fbPages || []).filter(g => (cfg.fbPages || []).includes(g.key) && g.key === ch.key);
      if (!groups.length || groups.some(g => !g.id)) throw new Error('Nơi đăng Facebook không còn hợp lệ. Hãy tải lại danh sách kênh.');
      for (const g of groups) targets.push({ label: g.name || g.id, path: '/api/post', fields: { target: ch.type, groupId: g.id, profile } });
    } else if (ch.type === 'fbgroup') {
      const g = (_dealChannelsData.fbGroups || []).find(g => g.key === ch.key && (cfg.fbGroups || []).includes(g.key));
      if (!g || !g.id) throw new Error('Nơi đăng Facebook không còn hợp lệ. Hãy tải lại danh sách kênh.');
      targets.push({ label: g.name || g.id, path: '/api/post', fields: { target: 'group', groupId: g.id, profile } });
    } else if (ch.type === 'zalo') {
      const g = (_dealChannelsData.zaloGroups || []).find(g => g.key === ch.key && (cfg.zaloGroups || []).includes(g.key));
      if (!g || !cfg.zaloAccount) throw new Error('Chưa cấu hình tài khoản/nhóm Zalo cho profile này.');
      targets.push({ label: g.name, path: '/api/zalo/post', fields: { zaloAccountName: cfg.zaloAccount, groupName: g.name } });
    } else if (ch.type === 'instagram') {
      targets.push({ label: ch.label, path: '/api/post-instagram', fields: { profile: ch.key, profileName: ch.label } });
    } else throw new Error('Nơi đăng không được hỗ trợ.');
  }
  return targets;
}

// "Đăng nhanh" giờ chỉ XIN server mở job quét/tải ảnh/viết caption chạy nền
// (sống qua reload/đóng tab), rồi rảnh tay ngay — không khoá form, cho dán
// link khác và bấm tiếp trong lúc job cũ còn chạy. Xem thêm quick_post_jobs
// ở server và tab "Lịch sử lấy deal".
let _quickPostStarting = false;
if (quickPostBtn) quickPostBtn.addEventListener('click', async () => {
  if (_quickPostStarting) return;
  const profile = $('post-profile').value;
  const website = $('url').value.trim();
  closeDealPops();
  // Thiếu tài khoản/nơi đăng → mở bảng cài đặt Đăng nhanh đúng bước còn thiếu.
  if (!profile) openDealAccountPop();
  else if (!_dealSelectedChannels.length) openDealAddPop();
  if (!website || !profile || !_dealSelectedChannels.length) { setError('Nhập link, chọn tài khoản và ít nhất một nơi đăng trước.'); return; }
  let targets;
  try { targets = quickPostTargets(profile, _dealSelectedChannels); }
  catch (error) { setError(error.message); return; }
  const profileName = $('post-profile').selectedOptions[0].textContent;
  setError('');
  _quickPostStarting = true;
  quickPostBtn.disabled = true;
  try {
    const res = await fetch(BASE_URL + '/api/quick-post-start', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: website,
        engine: root.querySelector('input[name="engine"]:checked')?.value || 'firefox',
        proxy: $('proxy').value.trim() || undefined,
        allColors: $('all-colors')?.checked === true,
        style: _dealQuickStyle,
        priceMode: _dealQuickPrice || undefined,
        rateGroup: _dealQuickPrice ? _dealQuickGroup : undefined,
        rateBrand: (_dealQuickPrice && _dealQuickBrand) || undefined,
        targets, profileName,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.jobId) throw new Error(data.error || 'Không tạo được job đăng nhanh.');
    $('quick-jobs')?.querySelectorAll('.deal-quick-job--done').forEach(row => row.remove());
    showQuickJob({ id: data.jobId, url: website }, 'running', 'Đang đăng nhanh');
    watchQuickPostJob(data.jobId);
  } catch (error) {
    setError('Lỗi khi bắt đầu đăng nhanh: ' + error.message);
  } finally {
    _quickPostStarting = false;
    quickPostBtn.disabled = false;
  }
});

// Dòng tiến trình dưới ô link, mỗi lượt Đăng nhanh 1 dòng: đang chạy → đã đăng
// xong hoặc lỗi, giữ tới khi bấm × (dòng đã xong cũng được dọn khi đăng lượt mới). Bấm "Chi tiết" để sang tab Lịch sử lấy deal.
function quickJobName(url) {
  try {
    const slug = decodeURIComponent(new URL(url).pathname).split('/').filter(part => /[a-z]{3}.*-/i.test(part)).pop();
    return slug ? slug.replace(/\.html?$/i, '').replace(/[-_]+/g, ' ') : new URL(url).hostname.replace(/^www\./, '');
  } catch { return ''; }
}
function showQuickJob(job, tone, text, detail = '') {
  const list = $('quick-jobs');
  if (!list) { setStatus([text, detail].filter(Boolean).join(' · ')); return; } // get-deal-test.html
  let row = [...list.children].find(el => el.dataset.job === String(job.id));
  if (!row) {
    row = document.createElement('div');
    row.dataset.job = job.id;
    row.innerHTML = '<span class="deal-quick-job-icon" aria-hidden="true"></span><b></b><span class="deal-quick-job-detail"></span>'
      + '<button type="button" class="deal-quick-job-more">Chi tiết</button><button type="button" class="deal-quick-job-close" aria-label="Ẩn dòng này" title="Ẩn">×</button>';
    row.querySelector('.deal-quick-job-more').addEventListener('click', () => document.querySelector('[data-deal-tab="history"]')?.click());
    row.querySelector('.deal-quick-job-close').addEventListener('click', () => { row.hidden = true; });
    list.append(row);
  }
  if (row.dataset.tone !== tone) row.hidden = false; // đã ẩn lúc đang chạy thì vẫn báo khi có kết quả
  row.dataset.tone = tone;
  row.className = 'deal-quick-job deal-quick-job--' + tone;
  row.querySelector('.deal-quick-job-icon').textContent = { done: '✓', error: '!' }[tone] || '';
  const set = (el, value) => { if (el.textContent !== value) el.textContent = value; };
  set(row.querySelector('b'), text);
  const name = quickJobName(job.url);
  set(row.querySelector('.deal-quick-job-detail'), detail || name);
  row.title = [name, detail].filter(Boolean).join('\n');
}
function hideQuickJob(id) {
  [...($('quick-jobs')?.children || [])].find(el => el.dataset.job === String(id))?.remove();
}
const QUICK_JOB_STEPS = [[/tải ảnh\s*(.*)/i, 'Đang tải ảnh'], [/caption/i, 'AI đang viết bài'], [/giá/i, 'Đang tính giá'], [/lưu ảnh/i, 'Đang lưu ảnh']];
function quickJobStep(stage) {
  for (const [pattern, label] of QUICK_JOB_STEPS) {
    const match = String(stage || '').match(pattern);
    if (match) return label + (match[1] ? ' ' + match[1] : '');
  }
  return 'Đang mở trang sản phẩm';
}

// Theo dõi đúng 1 job vừa bấm, trong lúc tab này còn mở — xong là tự đăng
// NGAY (giữ đúng trải nghiệm "không cần duyệt" như luồng cũ). Nếu tab bị
// đóng/tải lại giữa chừng, job vẫn chạy xong ở server; quay lại tab "Đang
// chạy" bấm "Đăng ngay" để đăng tiếp — không mất việc đã quét/viết caption.
async function watchQuickPostJob(jobId) {
  for (let i = 0; i < 400; i++) {
    await new Promise(resolve => setTimeout(resolve, i === 0 ? 1500 : 3000));
    let job;
    try {
      const res = await fetch(BASE_URL + '/api/quick-post-jobs/' + jobId);
      if (!res.ok) continue;
      job = await res.json();
    } catch { continue; }
    if (job.status === 'running') { showQuickJob(job, 'running', quickJobStep(job.stage)); continue; }
    if (job.status === 'success') { if (await claimAndPost(job) === undefined) hideQuickJob(jobId); } // nơi khác đã nhận đăng
    else if (job.status === 'error') showQuickJob(job, 'error', 'Không đăng được', job.error || 'Chưa có chi tiết lỗi.');
    return;
  }
  showQuickJob({ id: jobId }, 'error', 'Chạy quá lâu, chưa có kết quả', 'Xem ở tab Lịch sử lấy deal.');
}

// Giành quyền đăng job này — NGUYÊN TỬ ở server, chỉ 1 nơi thắng (tab vừa
// bấm tự đăng lúc xong, HOẶC người dùng bấm tay "Đăng ngay" ở tab "Đang
// chạy" — không bao giờ cả 2 cùng đăng trùng 1 job).
async function claimAndPost(job) {
  let claimed;
  try {
    const res = await fetch(BASE_URL + '/api/quick-post-jobs/' + job.id + '/claim', { method: 'POST' });
    const data = await res.json();
    if (!data.ok) return undefined;
    claimed = data.job;
  } catch (error) {
    showQuickJob(job, 'error', 'Chưa gửi được bài', error.message);
    return null;
  }
  // Báo lại cho server biết kết quả đăng (dù thành công hay lỗi) để job
  // không bị kẹt mãi ở "posting" — xem /api/quick-post-jobs/:id/finish.
  const finish = outcome => fetch(BASE_URL + '/api/quick-post-jobs/' + job.id + '/finish', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(outcome),
  }).catch(() => {});
  try {
    showQuickJob(claimed, 'running', 'Đang gửi bài');
    const { results, sent } = await postQuickPostResult(claimed);
    // Có nơi chưa được server xác nhận thì báo nguyên văn, không ghi là đã gửi.
    const allSent = results.length === claimed.targets.list.length && !results.some(line => line.includes('chưa xác nhận'));
    if (allSent) showQuickJob(claimed, 'running', 'Đang đăng lên ' + sent.map(t => t.label).join(', '));
    else showQuickJob(claimed, 'error', 'Cần kiểm tra lại', results.join(' • '));
    await finish({ ok: true, outcome: results });
    if (allSent) reportQuickPostOutcome(claimed, sent, finish); // chạy nền, không giữ chân nơi gọi
    return results;
  } catch (error) {
    showQuickJob(claimed, 'error', 'Không đăng được', error.message);
    await finish({ ok: false, error: error.message });
    return null;
  } finally {
    if (document.querySelector('[data-deal-tab="history"][aria-current="page"]')) loadDealHistory();
  }
}

// Server nhận yêu cầu chưa có nghĩa là bài đã lên. Chờ kết quả thật của từng nơi
// rồi mới báo "Đã đăng xong", và ghi kết quả đó vào Lịch sử lấy deal.
const QUICK_POST_WAIT_MS = 60 * 60 * 1000; // nhiều bài cùng tài khoản phải xếp hàng
async function waitQuickPostTarget(target) {
  if (!target.jobId) return { ok: true }; // server đã báo thành công ngay
  const path = target.path === '/api/zalo/post' ? '/api/zalo/status/' : '/api/job/';
  for (const start = Date.now(); Date.now() - start < QUICK_POST_WAIT_MS;) {
    await new Promise(resolve => setTimeout(resolve, 3000));
    try {
      const res = await fetch(BASE_URL + path + encodeURIComponent(target.jobId));
      if (res.status === 404) break; // server khởi động lại, mất dấu job
      if (!res.ok) continue;
      const job = await res.json();
      if (job.status === 'failed') return { ok: false, error: job.error };
      if (job.status === 'done') {
        const result = job.result || job; // Zalo trả success/error ngay ở ngoài
        return { ok: result.success === true, error: result.error };
      }
    } catch { /* mất mạng tạm thời, thử lại */ }
  }
  return { ok: null, error: 'chưa rõ kết quả, hãy kiểm tra bài thực tế' };
}
async function reportQuickPostOutcome(job, sent, finish) {
  const outcomes = await Promise.all(sent.map(waitQuickPostTarget));
  const lines = sent.map((t, i) => t.label + ': ' + (outcomes[i].ok ? 'đã đăng xong' : outcomes[i].error || 'không rõ lý do'));
  const places = sent.map(t => t.label).join(', ');
  const toast = (text, type) => { if (typeof showXekoToast === 'function') showXekoToast(text, type, 8000); };
  const name = quickJobName(job.url);
  if (outcomes.every(o => o.ok)) {
    showQuickJob(job, 'done', 'Đã đăng xong lên ' + places);
    toast('✓ Đã đăng xong lên ' + places + (name ? ': ' + name : ''));
    await finish({ ok: true, outcome: lines });
  } else {
    const failed = outcomes.some(o => o.ok === false);
    const title = !failed ? 'Cần kiểm tra lại' : outcomes.some(o => o.ok) ? 'Có nơi không đăng được' : 'Không đăng được';
    showQuickJob(job, 'error', title, lines.join(' • '));
    toast(title + (name ? ': ' + name : ''), 'error');
    await finish(failed ? { ok: false, error: lines.join(' • '), outcome: lines } : { ok: true, outcome: lines });
  }
  if (document.querySelector('[data-deal-tab="history"][aria-current="page"]')) loadDealHistory();
}

// Tải lại ảnh đã lưu (URL cùng origin /api/image/..., không vướng CORS) rồi
// gửi bài tới từng kênh — y hệt bước cuối của luồng Đăng nhanh cũ, chỉ khác
// nguồn dữ liệu (đọc kết quả job server đã quét/viết caption sẵn).
async function postQuickPostResult(job) {
  const { message, images: imageUrls } = job.results || {};
  const { profileName, list: targets } = job.targets || {};
  if (!message || !Array.isArray(imageUrls) || !imageUrls.length || !Array.isArray(targets) || !targets.length) {
    throw new Error('Job thiếu dữ liệu để đăng (caption/ảnh/nơi đăng).');
  }
  const images = [];
  for (const item of imageUrls) {
    // Job cũ (trước khi có fallback này) lưu images dạng chuỗi URL thuần —
    // coi url=source luôn, không có gì khác để thử lại nếu bản lưu đã mất.
    const entry = typeof item === 'string' ? { url: item, source: item } : item;
    let response;
    try {
      response = await fetch(entry.url);
      if (!response.ok) throw new Error('HTTP ' + response.status);
    } catch (savedError) {
      // Ảnh đã lưu trên server có thể mất (vd ổ đĩa không bền qua redeploy)
      // — còn link gốc trên website thì thử tải lại từ đó trước khi bỏ cuộc.
      if (!entry.source || entry.source === entry.url) {
        throw new Error('Không tải lại được ảnh đã lưu (' + savedError.message + ').');
      }
      try {
        response = await fetch(entry.source);
        if (!response.ok) throw new Error('HTTP ' + response.status);
      } catch (sourceError) {
        throw new Error('Không tải lại được ảnh đã lưu (' + savedError.message + ') và cũng không tải lại được từ nguồn gốc (' + sourceError.message + ').');
      }
    }
    images.push(await response.blob());
  }
  const batchId = crypto.randomUUID();
  const results = [], sent = [];
  for (const target of targets) {
    const form = new FormData();
    for (const [key, value] of Object.entries(target.fields)) form.append(key, value);
    form.append('profileDisplayName', profileName || '');
    form.append('message', message);
    form.append('website', job.url);
    form.append('batchId', batchId);
    images.forEach((blob, i) => form.append('images', blob, 'product-' + i + '.jpg'));
    try {
      const response = await fetch(BASE_URL + target.path, { method: 'POST', body: form });
      const data = await response.json();
      if (!response.ok || data.error || data.success === false) throw new Error(data.error || 'Server không xác nhận yêu cầu');
      if (!data.jobId && !data.success) throw new Error('Phản hồi chưa xác định');
      sent.push({ label: target.label, path: target.path, jobId: data.jobId });
      results.push(target.label + ': ' + (data.jobId ? 'đã gửi yêu cầu, đang xử lý' : 'server báo thành công'));
    } catch (error) {
      results.push(target.label + ': chưa xác nhận — ' + error.message);
      // Stop on ambiguous delivery; do not risk resubmitting or hiding a partial batch.
      results.push('Đã dừng gửi các nơi còn lại. Kiểm tra Dashboard và bài thực tế trước khi thử lại.');
      break;
    }
  }
  return { results, sent };
}

// Tab "Đang chạy" — danh sách mọi lượt Đăng nhanh (đang quét / vừa quét
// xong chờ đăng / đang đăng / lỗi), tự poll khi còn job chưa xong và đang
// mở đúng tab này.
let _runningPollTimer = null;
function renderRunningStatus(job) {
  const states = {
    scanned: ['done', 'Lấy deal xong', ''],
    running: ['processing', 'Đang xử lý', job.stage || 'Đang quét dữ liệu…'],
    success: ['waiting', 'Đã quét xong', 'Đang chờ tự đăng…'],
    posting: ['posting', 'Đang đăng', 'Đang gửi tới các nơi đã chọn…'],
    posted: ['done', 'Đã đăng', Array.isArray(job.results?.postOutcome) ? job.results.postOutcome.join(' • ') : ''],
    'post-error': ['error', 'Lỗi khi đăng', job.error || 'Chưa có chi tiết lỗi.'],
    error: ['error', 'Lỗi khi quét', [job.stage, job.error].filter(Boolean).join(': ') || 'Chưa có chi tiết lỗi.'],
  };
  const [tone, label, detail] = Object.prototype.hasOwnProperty.call(states, job.status)
    ? states[job.status] : ['neutral', job.status || 'Chưa xác định', ''];
  return `<div class="deal-job-status"><span class="deal-job-badge deal-job-badge--${tone}">${escapeHtml(label)}</span>${detail ? `<div class="deal-job-detail">${escapeHtml(detail)}</div>` : ''}</div>`;
}
// updatedAt chỉ là "thời gian đăng" thật sự khi job đã ĐĂNG XONG (thành
// công hoặc lỗi) — các trạng thái trước đó (running/success/posting) updatedAt
// chỉ là mốc hoạt động gần nhất, chưa phải lúc đăng, nên không hiện.
function renderPostedAt(job) {
  if (job.status !== 'posted' && job.status !== 'post-error') return '—';
  return job.updatedAt ? escapeHtml(new Date(job.updatedAt).toLocaleString('vi-VN')) : '—';
}
// ===== Chọn trước profile + nơi đăng (tuỳ chọn) =====
// Chỉ ảnh hưởng tới nút "Dùng để đăng bài": nếu để trống thì hành vi y hệt
// trước giờ (qua tab Đăng bài rồi tự chọn kênh). Dữ liệu kênh lấy từ cùng
// nguồn với tab "Kênh" của app (/api/channels), không tạo thêm state riêng.
let _dealIgAccounts = [];
let _dealChannelsData = { fbGroups: [], fbPages: [], zaloGroups: [], profileChannels: {} };

Promise.all([
  fetch(BASE_URL + '/api/accounts').then(r => r.json()).catch(() => ({})),
  fetch(BASE_URL + '/api/channels').then(r => r.json()).catch(() => ({})),
]).then(([accounts, channels]) => {
  const profiles = (accounts && accounts.facebook) || [];
  _dealIgAccounts = (accounts && accounts.instagram) || [];
  _dealChannelsData = channels && channels.profileChannels ? channels : _dealChannelsData;
  for (const p of profiles) {
    const opt = document.createElement('option');
    opt.value = p.key;
    opt.textContent = p.name || p.key;
    $('post-profile').appendChild(opt);
  }
  if (profiles.length) restoreDealQuickDest(); // tải tài khoản lỗi → giữ nguyên lựa chọn đã lưu
  renderDealDest();
});

// Nhớ tài khoản + nơi đăng nhanh lần trước (theo trình duyệt) để dòng
// "⚡ Đăng nhanh tới" có sẵn lựa chọn, chỉ cần sửa thẻ khi muốn đăng nơi khác.
const DEAL_QUICK_DEST_KEY = 'xeko-deal-quick-dest';
let _dealQuickDestRestored = false;
function restoreDealQuickDest() {
  _dealQuickDestRestored = true;
  let saved;
  try { saved = JSON.parse(localStorage.getItem(DEAL_QUICK_DEST_KEY) || 'null'); } catch { saved = null; }
  const select = $('post-profile');
  if (!saved || !saved.profile || ![...select.options].some(o => o.value === saved.profile)) return;
  select.value = saved.profile;
  const keys = new Set(saved.channels || []);
  _dealSelectedChannels = buildDealChannelOptions(saved.profile).filter(o => keys.has(dealChannelKey(o)));
}
function saveDealQuickDest() {
  if (!_dealQuickDestRestored) return; // chưa nạp xong danh sách tài khoản → đừng ghi đè lựa chọn cũ
  try {
    localStorage.setItem(DEAL_QUICK_DEST_KEY, JSON.stringify({
      profile: $('post-profile').value,
      channels: _dealSelectedChannels.map(dealChannelKey),
    }));
  } catch {}
}

// Tài khoản + nơi đăng đang chọn ở dòng "Đăng nhanh tới", đổi sang khoá của popup Đăng bài
// (Profile = khoá tài khoản, phân loại = mọi nhóm bên trong). Popup chưa hỗ trợ Page/Zalo/Instagram.
function dealPostPreset() {
  const account = $('post-profile')?.value;
  if (!account) return null;
  const opts = buildDealChannelOptions(account);
  const keys = _dealSelectedChannels.flatMap(o => o.type === 'personal' ? [account]
    : o.type === 'fbgroup' ? [o.key]
    : o.type === 'group' ? opts.filter(g => g.type === 'fbgroup' && g.category === o.category).map(g => g.key)
    : []);
  return { account, keys: [...new Set(keys)] };
}

// Danh sách kênh có thể tick cho profile đang chọn. Nhóm FB chọn được cả
// phân loại ('group', bó chung) hoặc từng nhóm lẻ ('fbgroup'). Chọn đủ mọi
// nhóm lẻ của 1 phân loại thì tự gộp lại thành cả phân loại.
let _dealSelectedChannels = []; // [{ type: 'personal'|'group'|'fbgroup'|'page'|'zalo'|'instagram', key?, category?, label, sub, icon }]

function dealChannelKey(o) {
  return o.type === 'personal' ? 'personal' : o.type + ':' + (o.key || o.category);
}

function dealChannelToTargetVal(o) {
  if (o.type === 'personal') return 'fb:personal';
  if (o.type === 'group') return 'fb:cat:' + o.category;
  if (o.type === 'fbgroup') {
    const g = (_dealChannelsData.fbGroups || []).find(x => x.key === o.key);
    return g && g.id ? 'fb:group:' + g.id : null;
  }
  if (o.type === 'page') return 'fb:page:' + o.key;
  if (o.type === 'zalo') return 'zalo:' + o.key;
  if (o.type === 'instagram') return 'instagram:' + o.key;
  return null;
}

function buildDealChannelOptions(profileKey) {
  const cfg = (_dealChannelsData.profileChannels || {})[profileKey] || {};
  const opts = [{ type: 'personal', icon: 'home', label: 'Profile', sub: '' }];
  const fbGroupKeys = new Set(cfg.fbGroups || []);
  const catCount = new Map();
  for (const g of (_dealChannelsData.fbGroups || [])) {
    if (!fbGroupKeys.has(g.key)) continue;
    const cat = (g.category || '').trim() || 'Chưa phân loại';
    catCount.set(cat, (catCount.get(cat) || 0) + 1);
  }
  for (const [cat, count] of [...catCount.entries()].sort((a, b) => a[0].localeCompare(b[0], 'vi'))) {
    opts.push({ type: 'group', category: cat, icon: 'users', label: cat, sub: String(count) });
  }
  for (const g of (_dealChannelsData.fbGroups || [])) {
    if (!fbGroupKeys.has(g.key)) continue;
    opts.push({ type: 'fbgroup', key: g.key, category: (g.category || '').trim() || 'Chưa phân loại', icon: 'users', label: g.name || g.key, sub: '' });
  }
  const fbPageKeys = new Set(cfg.fbPages || []);
  for (const p of (_dealChannelsData.fbPages || [])) {
    if (fbPageKeys.has(p.key)) opts.push({ type: 'page', key: p.key, icon: 'file', label: p.name || p.key, sub: 'Page' });
  }
  const zaloGroupKeys = new Set(cfg.zaloGroups || []);
  for (const z of (_dealChannelsData.zaloGroups || [])) {
    if (zaloGroupKeys.has(z.key)) opts.push({ type: 'zalo', key: z.key, icon: 'chat', label: z.name || z.key, sub: 'Zalo' });
  }
  const igKeys = new Set(cfg.instagram || []);
  for (const ig of _dealIgAccounts) {
    if (igKeys.has(ig.key)) opts.push({ type: 'instagram', key: ig.key, icon: 'camera', label: ig.name || ig.key, sub: 'Instagram' });
  }
  return opts;
}

// Cài đặt Đăng nhanh: mũi tên cạnh nút (hoặc dòng tóm tắt dưới ô link) mở 1 bảng
// gồm màn chính và 2 màn con chọn tài khoản / nơi đăng. Ô <select> tài khoản vẫn là nguồn dữ liệu (ẩn), _dealSelectedChannels giữ các
// nơi đăng đã chọn.
const DEAL_AVATAR_COLORS = ['#3b82f6', '#f59e0b', '#10b981', '#8b5cf6', '#ef4444', '#0ea5e9', '#ec4899'];
const dealEsc = s => (typeof escapeHtml === 'function') ? escapeHtml(s) : String(s).replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
const dealIcon = name => (typeof xekoIcon === 'function') ? xekoIcon(name, 'xi xi-sm') : '';
const dealFold = s => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase();

function dealAvatar(key, name) {
  let h = 0;
  for (const ch of String(key)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const letter = (String(name || '?').trim()[0] || '?').toUpperCase();
  return `<span class="deal-avatar" style="background:${key ? DEAL_AVATAR_COLORS[h % DEAL_AVATAR_COLORS.length] : '#cbd5e1'}" aria-hidden="true">${dealEsc(letter)}</span>`;
}
function dealChannelSub(o) {
  return o.type === 'group' ? o.sub + ' nhóm' : (o.sub || '');
}

const DEAL_QUICK_CHEV = '<svg class="deal-quick-chev" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>';
const dealQuickRow = (icon, label, value, empty) => icon + `<span class="deal-quick-text"><small>${label}</small><b${empty ? ' class="is-empty"' : ''}>${dealEsc(value)}</b></span>` + DEAL_QUICK_CHEV;
function renderDealDest() {
  const select = $('post-profile');
  const profileKey = select.value;
  const profileName = profileKey ? select.selectedOptions[0].textContent : '';
  // 1 nơi thì ghi thẳng tên, nhiều nơi thì ghi số lượng (rê chuột xem đủ tên).
  const names = _dealSelectedChannels.map(o => o.label);
  const places = !names.length ? 'Chọn nơi đăng' : names.length === 1 ? names[0] : names.length + ' nơi đăng';
  const chip = $('account-chip');
  $('quick-who').innerHTML = profileKey
    ? dealAvatar(profileKey, profileName) + `<span class="deal-chip-name">${dealEsc(profileName)}</span><span class="deal-chip-places">${dealEsc(places)}</span>`
    : 'Chọn tài khoản và nơi đăng';
  chip.classList.toggle('is-empty', !names.length);
  chip.title = names.join(', ');
  chip.setAttribute('aria-label', 'Cài đặt Đăng nhanh. ' + (profileKey ? 'Đăng bằng ' + profileName + ', nơi đăng: ' + (names.join(', ') || 'chưa chọn') : 'Chưa chọn tài khoản'));
  $('quick-account').innerHTML = dealQuickRow(dealAvatar(profileKey, profileName || '?'), 'Tài khoản', profileName || 'Chọn tài khoản', !profileKey);
  $('quick-places').innerHTML = dealQuickRow(`<span class="deal-quick-icon">${dealIcon('send') || '↗'}</span>`, 'Nơi đăng', names.length ? names.join(', ') : 'Chọn nơi đăng', !names.length);
  $('quick-places').disabled = !profileKey;
  $('quick-go-label').textContent = names.length ? 'Đăng nhanh lên ' + names.length + ' nơi' : 'Đăng nhanh';
  $('quick-go').disabled = !names.length;
  if (!$('add-pop').hidden) renderDealAddList();
  if (!$('account-pop').hidden) renderDealAccountList();
  saveDealQuickDest();
}

function renderDealAccountList() {
  const select = $('post-profile');
  const opts = [...select.options].filter(o => o.value);
  $('account-list').innerHTML = opts.length
    ? opts.map(o => `<button type="button" class="deal-pop-item${o.value === select.value ? ' is-on' : ''}" data-profile="${dealEsc(o.value)}" role="option" aria-selected="${o.value === select.value}">`
      + dealAvatar(o.value, o.textContent) + `<span>${dealEsc(o.textContent)}</span>`
      + (o.value === select.value ? '<span class="deal-pop-check" aria-hidden="true">✓</span>' : '') + '</button>').join('')
    : '<div class="deal-pop-empty">Chưa có tài khoản nào</div>';
  $('account-note').hidden = !_dealSelectedChannels.length;
}

// Khung chọn nơi đăng chia tab theo nền tảng, mỗi dòng có ô tick và giữ
// nguyên vị trí khi đã chọn. Đang tìm kiếm thì tìm trên mọi nền tảng.
const DEAL_PLATFORMS = [
  { id: 'fb', label: 'Facebook', icon: 'fb' },
  { id: 'zalo', label: 'Zalo', icon: 'zalo' },
  { id: 'ig', label: 'Instagram', icon: 'camera' },
];
const DEAL_SEARCH_MIN = 8; // quá số này mới hiện ô tìm kiếm
let _dealPlatformTab = 'all';
function dealChannelPlatform(o) {
  return o.type === 'zalo' ? 'zalo' : o.type === 'instagram' ? 'ig' : 'fb';
}
const _dealExpandedCats = new Set(); // phân loại FB đang mở rộng để chọn nhóm lẻ

function renderDealAddList() {
  const profileKey = $('post-profile').value;
  const opts = profileKey ? buildDealChannelOptions(profileKey) : [];
  $('add-search-box').hidden = opts.length <= DEAL_SEARCH_MIN;
  const q = $('add-search-box').hidden ? '' : dealFold($('add-search').value.trim());
  const match = o => !q || dealFold(o.label + ' ' + dealChannelSub(o)).includes(q);
  const selectedKeys = new Set(_dealSelectedChannels.map(dealChannelKey));
  const isOn = o => selectedKeys.has(dealChannelKey(o));

  // Tab nền tảng: chỉ hiện nền tảng tài khoản này có; số cạnh tên là số nơi đã chọn.
  const platforms = DEAL_PLATFORMS.filter(p => opts.some(o => dealChannelPlatform(o) === p.id));
  if (!platforms.some(p => p.id === _dealPlatformTab)) _dealPlatformTab = 'all';
  const tab = q ? 'all' : _dealPlatformTab;
  $('add-tabs').hidden = platforms.length < 2;
  $('add-tabs').innerHTML = [{ id: 'all', label: 'Tất cả' }, ...platforms].map(p => {
    const n = p.id === 'all' ? 0 : _dealSelectedChannels.filter(o => dealChannelPlatform(o) === p.id).length;
    return `<button type="button" class="deal-pop-tab" data-platform-tab="${p.id}" aria-pressed="${p.id === tab}">${p.label}`
      + (n ? ` <span class="deal-pop-tab-count" aria-label="${n} đã chọn">${n}</span>` : '') + '</button>';
  }).join('');

  const box = (on, part) => `<span class="deal-pop-box${on ? ' is-on' : part ? ' is-part' : ''}" aria-hidden="true">${on ? '✓' : part ? '–' : ''}</span>`;
  // Tab "Tất cả" trộn nhiều nền tảng nên mỗi dòng cần icon nền tảng để phân biệt.
  const platIcon = o => {
    if (tab !== 'all' || platforms.length < 2) return '';
    const p = DEAL_PLATFORMS.find(x => x.id === dealChannelPlatform(o));
    return `<span class="deal-pop-plat deal-pop-plat-${p.id}" title="${p.label}">${dealIcon(p.icon)}</span>`;
  };
  const item = (o, { on = isOn(o), part = false, sub = '', child = false } = {}) =>
    `<button type="button" class="deal-pop-item${child ? ' deal-pop-subitem' : ''}${on ? ' is-on' : ''}${part ? ' is-part' : ''}" data-channel="${dealEsc(dealChannelKey(o))}" role="option" aria-selected="${on}">`
    + box(on, part) + (child ? '' : platIcon(o)) + `<span class="deal-pop-label">${dealEsc(o.label)}</span>`
    + (sub ? `<span class="deal-pop-sub">${dealEsc(sub)}</span>` : '') + '</button>';

  // Phân loại FB: bấm mũi tên để chọn nhóm lẻ. Tìm theo tên nhóm lẻ cũng hiện
  // phân loại chứa nó (mở sẵn).
  const groupsOf = cat => opts.filter(o => o.type === 'fbgroup' && o.category === cat);
  const catBlock = c => {
    const groups = groupsOf(c.category);
    const catOn = isOn(c);
    const picked = catOn ? 0 : groups.filter(isOn).length;
    const onlyHits = q && !match(c);
    const open = onlyHits || _dealExpandedCats.has(c.category);
    let h = '<div class="deal-pop-row">'
      + item(c, { part: picked > 0, sub: picked ? picked + '/' + groups.length + ' nhóm' : dealChannelSub(c) })
      + `<button type="button" class="deal-pop-expand${open ? ' is-open' : ''}" data-cat-expand="${dealEsc(c.category)}" aria-expanded="${open}" aria-label="${open ? 'Thu gọn' : 'Chọn từng nhóm trong'} ${dealEsc(c.label)}">`
      + '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></button></div>';
    if (open) h += '<div class="deal-pop-sublist">' + (onlyHits ? groups.filter(match) : groups)
      .map(g => item(g, { on: catOn || isOn(g), child: true })).join('') + '</div>';
    return h;
  };

  // Thứ tự Facebook: Profile → các phân loại nhóm → Page (theo buildDealChannelOptions).
  const html = platforms.filter(p => tab === 'all' || p.id === tab).map(p => opts
    .filter(o => o.type !== 'fbgroup' && dealChannelPlatform(o) === p.id)
    .map(o => o.type === 'group'
      ? (match(o) || groupsOf(o.category).some(match) ? catBlock(o) : '')
      : (match(o) ? item(o) : '')).join('')).join('');
  $('add-list').innerHTML = html
    || `<div class="deal-pop-empty">${q ? 'Không tìm thấy nơi đăng phù hợp' : 'Tài khoản này chưa có nơi đăng nào'}</div>`;

  const total = _dealSelectedChannels.length;
  $('add-count').textContent = total ? 'Đã chọn ' + total : 'Chưa chọn nơi nào';
  $('add-clear').hidden = !total;
}

// Giữ lựa chọn nhóm FB gọn: đã chọn cả phân loại thì bỏ các nhóm lẻ trong đó;
// chọn đủ mọi nhóm lẻ của 1 phân loại thì gộp thành cả phân loại.
function normalizeDealGroups(opts) {
  const keyOf = dealChannelKey;
  for (const cat of opts.filter(o => o.type === 'group')) {
    const groups = opts.filter(o => o.type === 'fbgroup' && o.category === cat.category);
    const sel = new Set(_dealSelectedChannels.map(keyOf));
    if (sel.has(keyOf(cat))) {
      _dealSelectedChannels = _dealSelectedChannels.filter(c => !(c.type === 'fbgroup' && c.category === cat.category));
    } else if (groups.length && groups.every(g => sel.has(keyOf(g)))) {
      const idx = _dealSelectedChannels.findIndex(c => c.type === 'fbgroup' && c.category === cat.category);
      _dealSelectedChannels = _dealSelectedChannels.filter(c => !(c.type === 'fbgroup' && c.category === cat.category));
      _dealSelectedChannels.splice(Math.max(0, Math.min(idx, _dealSelectedChannels.length)), 0, cat);
    }
  }
}

function toggleDealChannel(key) {
  const profileKey = $('post-profile').value;
  if (!profileKey) return;
  const opts = buildDealChannelOptions(profileKey);
  const o = opts.find(c => dealChannelKey(c) === key);
  const wasOn = _dealSelectedChannels.some(c => dealChannelKey(c) === key);
  if (wasOn) {
    _dealSelectedChannels = _dealSelectedChannels.filter(c => dealChannelKey(c) !== key);
  } else if (o && o.type === 'fbgroup' && _dealSelectedChannels.some(c => c.type === 'group' && c.category === o.category)) {
    // Bỏ 1 nhóm khỏi phân loại đang chọn cả → tách thành các nhóm lẻ còn lại.
    const idx = _dealSelectedChannels.findIndex(c => c.type === 'group' && c.category === o.category);
    const others = opts.filter(c => c.type === 'fbgroup' && c.category === o.category && c.key !== o.key);
    _dealSelectedChannels.splice(idx, 1, ...others);
  } else {
    if (!o) return;
    _dealSelectedChannels.push(o);
  }
  normalizeDealGroups(opts);
  renderDealDest();
}

const DEAL_QUICK_VIEWS = ['quick-main', 'account-pop', 'add-pop', 'voice-pop'].filter(id => $(id));
// Hàng ở màn chính đã mở màn con đang hiện, để quay lại đúng chỗ.
const dealQuickOrigin = () => (!$('add-pop').hidden ? 'quick-places' : $('voice-pop')?.hidden === false ? 'quick-voice' : 'quick-account');
function showDealQuick(view) {
  $('quick-pop').hidden = !view;
  for (const id of DEAL_QUICK_VIEWS) $(id).hidden = id !== view;
  for (const id of ['account-chip', 'quick-toggle']) $(id)?.setAttribute('aria-expanded', String(!!view));
  if (view) $('quick-pop').scrollIntoView?.({ block: 'nearest' }); // màn hình thấp: cuộn cho thấy đủ bảng
}
function closeDealPops() { showDealQuick(null); }
function openDealQuickMain(focusId = 'quick-account') {
  showDealQuick('quick-main');
  loadDealQuickRate();
  $(focusId).focus();
}
function openDealAccountPop() {
  renderDealAccountList();
  showDealQuick('account-pop');
  ($('account-list').querySelector('.is-on') || $('account-list').querySelector('button'))?.focus();
}
function openDealAddPop() {
  if (!$('post-profile').value) { openDealAccountPop(); return; }
  $('add-search').value = '';
  renderDealAddList();
  showDealQuick('add-pop');
  ($('add-search-box').hidden ? $('add-list').querySelector('button') : $('add-search'))?.focus();
}
for (const id of ['account-chip', 'quick-toggle']) {
  $(id)?.addEventListener('click', () => ($('quick-pop').hidden ? openDealQuickMain() : closeDealPops()));
}
$('quick-account').addEventListener('click', openDealAccountPop);
$('quick-places').addEventListener('click', openDealAddPop);
$('quick-pop').querySelectorAll('[data-quick-back]').forEach(b => b.addEventListener('click', () =>
  openDealQuickMain(dealQuickOrigin())));
$('quick-go').addEventListener('click', () => quickPostBtn?.click());

// Kiểu giá của Đăng nhanh: '' (không kèm) | 'exact' | 'masked', nhớ theo trình
// duyệt. Tách riêng _dealPriceMode vì nút đó chỉ áp dụng cho bài đang soạn.
// Hiện một ô <select> thành hàng nút liền, dùng cho mọi chỗ chọn phong cách AI, giá và
// Brand. <select> vẫn giữ giá trị và sự kiện change, chỉ ẩn đi; hàng nút tự vẽ theo nó.
function dealSegment(select) {
  const bar = document.createElement('div');
  bar.className = 'deal-quick-seg'; bar.setAttribute('role', 'group');
  const label = select.getAttribute('aria-label') || select.parentElement?.querySelector('.category-each-label')?.textContent;
  if (label) bar.setAttribute('aria-label', label);
  const mark = () => {
    for (const button of bar.children) {
      const on = button.dataset.value === select.value;
      button.classList.toggle('is-on', on); button.setAttribute('aria-pressed', String(on));
    }
  };
  const draw = () => {
    const options = [...select.options];
    if (bar.children.length !== options.length || options.some((o, i) => bar.children[i].dataset.value !== o.value || bar.children[i].textContent !== o.textContent)) {
      bar.replaceChildren(...options.map(o => {
        const button = document.createElement('button');
        button.type = 'button'; button.className = 'deal-quick-opt'; button.dataset.value = o.value; button.textContent = o.textContent;
        button.addEventListener('click', () => {
          if (select.value === o.value) return;
          select.value = o.value;
          select.dispatchEvent(new Event('change', { bubbles: true }));
        });
        return button;
      }));
    }
    options.forEach((o, i) => { bar.children[i].disabled = select.disabled || o.disabled; bar.children[i].title = o.title || o.textContent; });
    mark();
  };
  select.addEventListener('change', mark);
  select.addEventListener('segment-sync', mark);
  new MutationObserver(draw).observe(select, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'title'] });
  select.hidden = true;
  select.after(bar);
  draw();
  return select;
}
// Gán select.value bằng code không phát sự kiện nào nên phải báo cho hàng nút vẽ lại.
function setSegmentValue(select, value) {
  select.value = value;
  select.dispatchEvent(new Event('segment-sync'));
}
window.dealSegment = dealSegment;
for (const id of ['ai-style', 'price-mode', 'rate-menu-brand']) if ($(id)) dealSegment($(id));
const DEAL_QUICK_PRICE_KEY = 'xeko-deal-quick-price';
const DEAL_QUICK_PRICE_LABELS = { '': 'Không kèm giá', exact: 'Giá cụ thể', masked: 'Giá xxx' };
let _dealQuickPrice = '';
try { _dealQuickPrice = localStorage.getItem(DEAL_QUICK_PRICE_KEY) || ''; } catch {}
if (!Object.hasOwn(DEAL_QUICK_PRICE_LABELS, _dealQuickPrice)) _dealQuickPrice = '';
// Brand + Loại khách để tra tỷ giá cho giá trong bài Đăng nhanh; nhớ theo trình
// duyệt, tách riêng 2 ô ở thẻ giá vì các ô đó chỉ áp dụng cho deal đang mở.
const DEAL_QUICK_GROUP_KEY = 'xeko-deal-quick-group';
const DEAL_QUICK_BRAND_KEY = 'xeko-deal-quick-brand';
const DEAL_QUICK_GROUP_LABELS = { retail: 'Khách lẻ', ctv: 'Khách CTV' };
let _dealQuickGroup = 'ctv';
let _dealQuickBrand = '';
let _dealQuickBrands = [];
let _dealQuickRateRequest = 0;
try {
  _dealQuickGroup = localStorage.getItem(DEAL_QUICK_GROUP_KEY) || 'ctv';
  _dealQuickBrand = localStorage.getItem(DEAL_QUICK_BRAND_KEY) || '';
} catch {}
if (!Object.hasOwn(DEAL_QUICK_GROUP_LABELS, _dealQuickGroup)) _dealQuickGroup = 'ctv';
function setDealQuickBrands(brands, defaultBrand) {
  _dealQuickBrands = brands;
  // Chưa chọn (hoặc brand đã bị bỏ) → đúng brand mặc định của server.
  if (!brands.some(b => b.brand === _dealQuickBrand)) _dealQuickBrand = (brands.find(b => b.brand === defaultBrand) || brands[0]).brand;
  $('quick-brand').innerHTML = brands.map(b => `<button type="button" class="deal-quick-opt" data-quick-brand="${dealEsc(b.brand)}" title="${dealEsc(b.name)}">${dealEsc(b.name)}</button>`).join('');
  $('quick-brand-line').hidden = false;
  renderDealQuickRate();
  if (!$('quick-main').hidden) loadDealQuickRate();
}
function renderDealQuickRate() {
  $('quick-group-label').hidden = !_dealQuickPrice;
  $('quick-group-label').textContent = DEAL_QUICK_GROUP_LABELS[_dealQuickGroup];
  $('quick-rate').querySelectorAll('[data-quick-group], [data-quick-brand]').forEach(b => {
    const on = b.dataset.quickGroup ? b.dataset.quickGroup === _dealQuickGroup : b.dataset.quickBrand === _dealQuickBrand;
    b.classList.toggle('is-on', on);
    b.setAttribute('aria-pressed', String(on));
  });
}
// Tỷ giá sẽ dùng cho link đang dán, để biết trước giá tính theo số nào.
async function loadDealQuickRate() {
  const request = ++_dealQuickRateRequest;
  let hostname = '';
  try {
    const u = new URL($('url').value.trim());
    if (/^https?:$/.test(u.protocol) && u.hostname.includes('.')) hostname = u.hostname;
  } catch { /* chưa dán link */ }
  $('quick-rate-line').hidden = !_dealQuickPrice || !hostname;
  if (!_dealQuickPrice || !hostname) return;
  const show = (value, source, missing = false) => {
    $('quick-rate-value').textContent = value;
    $('quick-rate-value').classList.toggle('is-missing', missing);
    $('quick-rate-source').textContent = source;
  };
  show('…', '');
  let data = null, failed = false;
  try {
    const res = await fetch(BASE_URL + '/api/exchange-rate?website=' + encodeURIComponent(hostname) + '&group=' + _dealQuickGroup
      + (_dealQuickBrand ? '&brand=' + encodeURIComponent(_dealQuickBrand) : ''));
    data = await res.json();
  } catch { failed = true; }
  if (request !== _dealQuickRateRequest) return; // đã đổi lựa chọn/link trong lúc chờ
  if (!data?.rate) { show(failed ? 'Chưa tra được' : 'Chưa có tỷ giá', '', true); return; }
  const brandName = _dealQuickBrands.find(b => b.brand === _dealQuickBrand)?.name;
  // Website có bảng tỷ giá riêng thì đổi Brand không làm đổi số.
  show(Number(data.rate).toLocaleString('vi-VN') + 'đ', data.source === 'website' ? 'riêng của ' + (data.label || hostname) : (brandName ? 'theo ' + brandName : ''));
}
$('quick-rate').addEventListener('click', e => {
  const b = e.target.closest('[data-quick-group], [data-quick-brand]');
  if (!b) return;
  if (b.dataset.quickGroup) _dealQuickGroup = b.dataset.quickGroup; else _dealQuickBrand = b.dataset.quickBrand;
  try { localStorage.setItem(b.dataset.quickGroup ? DEAL_QUICK_GROUP_KEY : DEAL_QUICK_BRAND_KEY, b.dataset.quickGroup || b.dataset.quickBrand); } catch {}
  renderDealQuickRate();
  loadDealQuickRate();
});
const dealQuickPriceItems = $('quick-price').querySelectorAll('[data-quick-price]');
function renderDealQuickPrice() {
  $('quick-price-label').textContent = DEAL_QUICK_PRICE_LABELS[_dealQuickPrice];
  dealQuickPriceItems.forEach(b => {
    const on = b.dataset.quickPrice === _dealQuickPrice;
    b.classList.toggle('is-on', on);
    b.setAttribute('aria-pressed', String(on));
  });
  renderDealQuickRate();
}
dealQuickPriceItems.forEach(b => b.addEventListener('click', () => {
  _dealQuickPrice = b.dataset.quickPrice;
  try { localStorage.setItem(DEAL_QUICK_PRICE_KEY, _dealQuickPrice); } catch {}
  renderDealQuickPrice();
  loadDealQuickRate();
  $('quick-pop').scrollIntoView?.({ block: 'nearest' }); // bảng vừa cao thêm phần tỷ giá
}));
renderDealQuickPrice();

// Kiểu nội dung AI viết: dùng cho Đăng nhanh và là kiểu mặc định khi bấm "Viết bài"
// (sản phẩm lẫn danh mục). Nhớ theo trình duyệt.
const DEAL_QUICK_STYLE_KEY = 'xeko-deal-quick-style';
const DEAL_QUICK_STYLE_LABELS = { short: 'Ngắn gọn', detailed: 'Chi tiết', custom: 'Tùy chỉnh' };
let _dealQuickStyle = 'short';
try { _dealQuickStyle = localStorage.getItem(DEAL_QUICK_STYLE_KEY) || 'short'; } catch {}
if (!Object.hasOwn(DEAL_QUICK_STYLE_LABELS, _dealQuickStyle)) _dealQuickStyle = 'short';
window.dealDefaultStyle = () => _dealQuickStyle;
const dealQuickStyleItems = $('quick-style').querySelectorAll('[data-quick-style]');
function renderDealQuickStyle() {
  $('quick-style-label').textContent = DEAL_QUICK_STYLE_LABELS[_dealQuickStyle];
  dealQuickStyleItems.forEach(b => {
    const on = b.dataset.quickStyle === _dealQuickStyle;
    b.classList.toggle('is-on', on);
    b.setAttribute('aria-pressed', String(on));
  });
}
dealQuickStyleItems.forEach(b => b.addEventListener('click', () => {
  _dealQuickStyle = b.dataset.quickStyle;
  try { localStorage.setItem(DEAL_QUICK_STYLE_KEY, _dealQuickStyle); } catch {}
  renderDealQuickStyle();
  // Deal đang mở mà AI chưa viết gì thì đổi theo luôn; đã viết rồi thì giữ nguyên bài.
  if (!_dealAiLast && !_dealAiGenerating) { _dealAiStyle = _dealQuickStyle; markDealAiStyle(_dealAiStyle); }
}));
renderDealQuickStyle();
$('account-list').addEventListener('click', e => {
  const btn = e.target.closest('[data-profile]');
  if (!btn) return;
  const select = $('post-profile');
  if (select.value !== btn.dataset.profile) {
    select.value = btn.dataset.profile;
    select.dispatchEvent(new Event('change'));
  }
  openDealAddPop(); // chọn tài khoản xong thì sang luôn bước chọn nơi đăng
});
$('add-list').addEventListener('click', e => {
  const exp = e.target.closest('[data-cat-expand]');
  if (exp) {
    const cat = exp.dataset.catExpand;
    if (_dealExpandedCats.has(cat)) _dealExpandedCats.delete(cat); else _dealExpandedCats.add(cat);
    renderDealAddList();
    $('add-list').querySelector('[data-cat-expand="' + CSS.escape(cat) + '"]')?.focus();
    return;
  }
  const btn = e.target.closest('[data-channel]');
  if (!btn) return;
  toggleDealChannel(btn.dataset.channel);
  $('add-list').querySelector('[data-channel="' + CSS.escape(btn.dataset.channel) + '"]')?.focus();
});
$('add-search').addEventListener('input', renderDealAddList);
$('add-search').addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); $('add-list').querySelector('.deal-pop-item:not(.is-on)')?.click(); }
});
$('add-tabs').addEventListener('click', e => {
  const btn = e.target.closest('[data-platform-tab]');
  if (!btn) return;
  _dealPlatformTab = btn.dataset.platformTab;
  $('add-search').value = '';
  renderDealAddList();
  $('add-tabs').querySelector('[data-platform-tab="' + _dealPlatformTab + '"]')?.focus();
});
$('add-clear').addEventListener('click', () => {
  _dealSelectedChannels = [];
  renderDealDest();
  $('add-list').querySelector('button')?.focus();
});
document.addEventListener('click', e => {
  // composedPath: phần tử vừa bấm có thể đã bị vẽ lại (bỏ khỏi DOM) trước khi tới đây.
  if (e.composedPath().some(n => n === $('dest') || n === quickPostBtn || n === $('quick-toggle'))) return;
  if (!$('quick-pop').hidden) closeDealPops();
});
$('dest').addEventListener('keydown', e => {
  if (e.key !== 'Escape' || $('quick-pop').hidden) return;
  // Đang ở màn con thì lùi về màn chính, đang ở màn chính thì đóng bảng.
  if ($('quick-main').hidden) { openDealQuickMain(dealQuickOrigin()); return; }
  closeDealPops();
  ($('quick-toggle') || $('account-chip')).focus();
});

$('post-profile').addEventListener('change', () => {
  _dealSelectedChannels = []; // đổi profile → nơi đăng của profile cũ không còn hợp lệ
  renderDealDest();
});
renderDealDest();

// fetch() trực tiếp từ trình duyệt bị CDN chặn CORS dù <img> vẫn hiển thị
// bình thường (CORS chỉ áp cho fetch, không áp cho thẻ <img>) — thử lại qua
// proxy ảnh same-origin của server (/api/product-image) khi fetch thẳng
// thất bại, để tải được ảnh bất kể website/CDN nào chặn CORS.
async function fetchImageBlob(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    // Ép ưu tiên jpeg/png: trình duyệt tự thêm Accept có image/webp, khiến
    // một số CDN trả bản WebP (nén lại) thay vì định dạng gốc của ảnh.
    // credentials 'omit' cho ảnh CDN ngoài (tránh lộ cookie cho bên thứ ba),
    // nhưng khi url là proxy same-origin /api/product-image thì PHẢI gửi kèm
    // cookie phiên vì route đó yêu cầu đăng nhập -- thiếu cookie sẽ luôn bị
    // 401, khiến banner "Phiên đã hết hạn" hiện sai dù phiên vẫn còn hạn.
    const sameOrigin = new URL(url, window.location.origin).origin === window.location.origin;
    const response = await fetch(url, {
      credentials: sameOrigin ? 'include' : 'omit', signal: controller.signal,
      headers: { Accept: 'image/jpeg,image/png,image/*;q=0.8' },
    });
    if (!response.ok) return null;
    const blob = await response.blob();
    return blob.size && blob.type.startsWith('image/') ? blob : null;
  } catch { return null; }
  finally { clearTimeout(timer); }
}

// Một số CDN luôn trả WebP/AVIF bất kể header Accept (không tôn trọng
// content negotiation) — chuyển hẳn sang JPEG ngay trên trình duyệt bằng
// canvas trước khi lưu, đảm bảo file tải về không phải WebP/AVIF dù CDN
// trả định dạng gì. Giữ nguyên jpeg/png/gif, không convert dư.
async function toSaveableBlob(blob) {
  if (blob.type === 'image/jpeg' || blob.type === 'image/png' || blob.type === 'image/gif') return blob;
  try {
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width; canvas.height = bitmap.height;
    canvas.getContext('2d').drawImage(bitmap, 0, 0);
    bitmap.close?.();
    const converted = await new Promise(resolve => canvas.toBlob(resolve, 'image/jpeg', 0.92));
    return converted || blob;
  } catch { return blob; }
}

// Job nền + poll — tránh giới hạn ~60s của ngrok free khi quét nhiều màu hoặc
// khi bị chặn bot phải đổi engine (xem get-deal.js), chạy lâu hơn 1 request
// HTTP giữ được. Poll mỗi 3s, tối đa 10 phút.
async function pollDealJob(jobId) {
  for (let i = 0; i < 200; i++) {
    if (i > 0) await new Promise(resolve => setTimeout(resolve, 3000));
    const res = await fetch(BASE_URL + '/api/deal-job/' + encodeURIComponent(jobId));
    let job;
    try { job = await res.json(); } catch { continue; }
    if (job.status === 'done') {
      if (!job.ok) throw new Error(job.error || 'Lỗi không rõ');
      return job.result;
    }
  }
  throw new Error('Quá 10 phút chưa xong — kiểm tra log server hoặc thử lại.');
}

function waitFor(conditionFn, timeoutMs = 6000, intervalMs = 150) {
  return new Promise(resolve => {
    const start = Date.now();
    (function tick() {
      const value = conditionFn();
      if (value) return resolve(value);
      if (Date.now() - start >= timeoutMs) return resolve(null);
      setTimeout(tick, intervalMs);
    })();
  });
}

function findDealChannelCheckbox(panel, targetVal) {
  const sepIdx = targetVal.indexOf(':');
  const platform = sepIdx < 0 ? targetVal : targetVal.slice(0, sepIdx);
  const rest = sepIdx < 0 ? '' : targetVal.slice(sepIdx + 1);
  const items = panel.querySelectorAll('.channel-item');
  for (const item of items) {
    if (item.dataset.platform !== platform) continue;
    if (platform === 'fb') {
      if (rest === 'personal' && item.dataset.chid === 'personal') return item.querySelector('input');
      if (rest.startsWith('cat:') && item.dataset.chid === 'cat' && item.dataset.category === rest.slice(4)) return item.querySelector('input');
      if (rest.startsWith('page:') && item.dataset.chid === rest) return item.querySelector('input');
    } else if (item.dataset.chid === rest) {
      return item.querySelector('input');
    }
  }
  return null;
}

// Tick sẵn đúng (các) kênh đã chọn trong khung chat "Đăng bài" — dùng lại
// nguyên các hàm thật của khung chat (selectMode/onChannelChange/
// confirmChannelSelection) thay vì tự dựng lại logic chọn kênh. Panel kênh
// render bất đồng bộ (phải gọi API /api/channels, /api/accounts riêng của
// khung chat) nên phải đợi. Nếu có gì bất thường (panel không render kịp,
// không tìm thấy đúng kênh) thì bỏ qua lặng lẽ — người dùng vẫn tự chọn kênh
// như bình thường ở tab Đăng bài.
async function preselectDealChannels(targetVals) {
  if (!targetVals.length || typeof selectMode !== 'function' || typeof confirmChannelSelection !== 'function') return;
  const beforePid = (typeof channelPanelId === 'number') ? channelPanelId : 0;
  selectMode('now');
  const panel = await waitFor(() => {
    if (typeof channelPanelId !== 'number' || channelPanelId <= beforePid) return null;
    return document.getElementById('channelPanel_' + channelPanelId);
  });
  if (!panel) return;
  const pid = channelPanelId;
  let checkedAny = false;
  // Nhóm FB lẻ (fb:group:<id>) → khung chat chỉ nhận theo phân loại, nên dùng
  // mục "Group khác..." có sẵn: tick nó và điền danh sách Group ID.
  const groupIds = targetVals.filter(v => v.startsWith('fb:group:')).map(v => v.slice(9));
  for (const val of targetVals) {
    if (val.startsWith('fb:group:')) continue;
    const checkbox = findDealChannelCheckbox(panel, val);
    if (checkbox) { checkbox.checked = true; checkedAny = true; }
  }
  if (groupIds.length) {
    const customCb = panel.querySelector('.channel-item[data-chid="custom"] input');
    const customInput = document.getElementById('customGroupId_' + pid);
    if (customCb && customInput) {
      customCb.checked = true;
      customInput.value = groupIds.join(', ');
      if (typeof toggleCustomGroupInput === 'function') toggleCustomGroupInput(pid, true);
      checkedAny = true;
    }
  }
  if (!checkedAny) return;
  if (typeof onChannelChange === 'function') onChannelChange(pid);
  confirmChannelSelection(pid);
}

function setStatus(msg) { $('status').textContent = msg || ''; }
function setError(msg) { $('error').textContent = msg || ''; }
// Đang lấy deal: dòng vòng tròn xoay dưới ô link, cùng kiểu với Đăng nhanh (dùng
// chung với bước kiểm tra link ở category-deal.js). Câu mô tả đầy đủ dành cho
// trình đọc màn hình và khi rê chuột.
function setUrlProgress(on, text, label = 'Đang lấy deal') {
  const bar = root.querySelector('[data-auto-checking]');
  const sr = root.querySelector('[data-auto-status]');
  const autoGo = root.querySelector('[data-auto-go]');
  const input = root.querySelector('[data-deal-url-bar] input[type=text]');
  if (bar) {
    bar.hidden = !on;
    bar.title = on ? (text || '') : '';
    bar.querySelector('[data-auto-label]').textContent = on ? label : '';
    bar.querySelector('[data-auto-detail]').textContent = on ? quickJobName($('url').value.trim()) : '';
  }
  if (sr) sr.textContent = on ? (text || '') : '';
  if (autoGo) { autoGo.disabled = on; autoGo.setAttribute('aria-busy', String(on)); }
  if (input) input.title = on ? (text || '') : '';
}

// In đệ quy cây breakdown con của diagnoseGalleryRoots (product-images.js) —
// mỗi lớp thụt lề thêm để nhìn ra khối con lồng khối con, không chỉ 1 lớp cố định.
function printDiagTree(children, indent) {
  if (!Array.isArray(children)) return [];
  return children.flatMap(ch => [
    indent + '- ' + ch.describe + ' — ' + ch.imgCount + ' ảnh',
    ...printDiagTree(ch.children, indent + '  '),
  ]);
}

// Kết quả 1 sản phẩm chia 2 tab "Sản phẩm" (giá + ảnh) / "Nội dung" (viết
// bài, lưu nháp) giống trang danh mục, thay vì xếp dọc dài cả trang.
// get-deal-test.html không có các phần tử này nên mọi chỗ đều phải kiểm tra null.
const dealViewTabs = [...root.querySelectorAll('[data-deal-view]')];
function showDealView(view) {
  if (!dealViewTabs.length) return;
  root.querySelectorAll('[data-deal-view-panel]').forEach(panel => { panel.hidden = panel.dataset.dealViewPanel !== view; });
  for (const tab of dealViewTabs) {
    const on = tab.dataset.dealView === view;
    tab.setAttribute('aria-selected', String(on)); tab.tabIndex = on ? 0 : -1;
  }
  if (view === 'content') {
    if ($('view-dot')) $('view-dot').hidden = true;
    renderContentThumbs();
  }
}
function markDealContentReady() {
  const contentTab = dealViewTabs.find(tab => tab.dataset.dealView === 'content');
  if ($('view-dot') && contentTab && contentTab.getAttribute('aria-selected') !== 'true') $('view-dot').hidden = false;
}
dealViewTabs.forEach((tab, i) => {
  tab.addEventListener('click', () => { if (!tab.disabled) showDealView(tab.dataset.dealView); });
  tab.addEventListener('keydown', e => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    const next = dealViewTabs[(i + (e.key === 'ArrowRight' ? 1 : dealViewTabs.length - 1)) % dealViewTabs.length];
    if (next.disabled) return;
    next.focus(); showDealView(next.dataset.dealView);
  });
});
$('view-write')?.addEventListener('click', () => {
  showDealView('content');
});

// Ảnh chỉ hiển thị đầy đủ ở tab "Sản phẩm" để đỡ dài trang (xem comment ở
// showDealView) -- dải thumbnail nhỏ này lặp lại đúng ảnh đã chọn ngay trên ô
// viết nội dung, để xem lại trước khi đăng mà khỏi chuyển qua lại 2 tab.
function renderContentThumbs() {
  const box = $('content-thumbs');
  if (!box) return;
  const urls = [...root.querySelectorAll('.draft-image:checked')].map(el => el.value);
  box.innerHTML = '';
  box.hidden = urls.length === 0;
  urls.forEach((src, i) => {
    const img = document.createElement('img');
    img.src = src;
    img.alt = 'Ảnh sản phẩm ' + (i + 1);
    img.loading = 'lazy';
    img.addEventListener('error', () => img.remove());
    box.append(img);
  });
}

function updateSelectedCount() {
  const total = root.querySelectorAll('.draft-image').length;
  const checked = root.querySelectorAll('.draft-image:checked').length;
  $('images-select-all').checked = total > 0 && checked === total;
  $('images-select-all').indeterminate = checked > 0 && checked < total;
  $('images-selected-count').textContent = total ? ('Đã chọn ' + checked + '/' + total + ' ảnh') : '';
  updateDealAiRetry();
  if ($('view-write')) $('view-write').disabled = checked === 0;
  renderContentThumbs();
}
$('images').addEventListener('change', (e) => {
  if (e.target.classList.contains('draft-image')) updateSelectedCount();
});

// ===== AI viết thẳng vào ô Nội dung =====
// Thanh công cụ AI (phong cách + Viết bài) nằm trên đầu ô, không còn khung kết
// quả riêng / nút "Dùng nội dung này". Tự chứa, không đụng sheet AI Editor
// dùng chung ở tab Đăng bài.
let _dealAiStyle = _dealQuickStyle;
let _dealAiGenerating = false;
let _dealAiLast = ''; // nội dung AI ghi vào ô gần nhất, để biết người dùng đã sửa tay chưa

function setDealAiStatus(text, isError) {
  const el = $('ai-status');
  if (!el) return;
  el.textContent = text;
  el.classList.toggle('is-error', !!isError);
}
function markDealAiStyle(style) { setSegmentValue($('ai-style'), style); }
function dealAiStyleLabel(style) {
  return [...$('ai-style').options].find(o => o.value === style)?.textContent || '';
}
// AI viết từ ảnh nên cần ít nhất một ảnh đang chọn.
function updateDealAiRetry() {
  const noImage = !root.querySelector('.draft-image:checked');
  $('ai-retry').disabled = _dealAiGenerating || noImage;
  $('ai-retry').classList.toggle('is-primary', !_dealAiGenerating && !$('draft-description').value.trim());
  $('ai-retry').title = noImage ? 'Chọn ít nhất một ảnh ở tab Sản phẩm' : 'AI viết bài theo cài đặt đang chọn';
}
// Ô đã có nội dung người dùng tự gõ/sửa → hỏi trước khi AI ghi đè.
function confirmDealAiOverwrite() {
  const value = $('draft-description').value;
  return !value.trim() || value === _dealAiLast || confirm('Nội dung trong ô đã được sửa. AI viết lại sẽ ghi đè, tiếp tục?');
}
function putDealAiText(text, style) {
  $('draft-description').value = _dealAiLast = text;
  setDealAiStatus('AI vừa viết · ' + dealAiStyleLabel(style));
  markDealContentReady();
}

function resetDealAiPanel() {
  _dealAiLast = '';
  _dealAiStyle = _dealQuickStyle;
  markDealAiStyle(_dealAiStyle);
  setDealAiStatus('');
}

$('draft-description').addEventListener('input', updateDealAiRetry);
// Đổi phong cách không tự gọi AI, giống khung bài danh mục: bấm Viết bài mới viết.
$('ai-style').addEventListener('change', () => {
  _dealAiStyle = $('ai-style').value;
  if (_dealAiLast) setDealAiStatus('Đã đổi phong cách · bấm Viết bài để AI viết lại');
});

async function runDealAiGenerate() {
  if (_dealAiGenerating) return false;
  const priceText = dealPriceText();
  if (_dealPriceMode === 'final' && !priceText) {
    setDealAiStatus('Nhập giá về tay trước, hoặc đổi Giá trong bài sang Không kèm', true);
    $('final-price').focus();
    return false;
  }
  // Đang tra tỷ giá thì cứ viết, có số sẽ tự chèn vào bài.
  if (_dealPriceMode && !priceText && !$('exchange-rate').classList.contains('is-pending')) {
    setDealAiStatus('Chưa có tỷ giá · bấm ô Tỷ giá để nhập, hoặc đổi Giá trong bài sang Không kèm', true);
    return false;
  }
  if (!confirmDealAiOverwrite()) return false;
  _dealAiGenerating = true;
  const box = $('draft-description');
  const previous = box.value;
  const style = _dealAiStyle, placeholder = box.placeholder;
  const setBusy = busy => {
    updateDealAiRetry();
    $('ai-style').disabled = busy;
    box.readOnly = busy;
    box.classList.toggle('is-loading', busy);
    box.setAttribute('aria-busy', String(busy));
    box.placeholder = busy ? 'AI đang phân tích ảnh và viết nội dung…' : placeholder;
  };
  setBusy(true);
  box.value = '';
  setDealAiStatus('AI đang viết…');
  let ok = false;
  try {
    const urls = [...root.querySelectorAll('.draft-image:checked')].map(el => el.value).slice(0, 5);
    const form = new FormData();
    for (const url of urls) {
      try {
        // fetch() thẳng có thể bị CORS chặn hoặc CDN trả WebP/AVIF dù đã xin
        // jpeg/png (một số CDN không tôn trọng Accept) -- dùng lại fetchImageBlob
        // (có fallback qua proxy ảnh same-origin) rồi ép về jpeg/png/gif thật qua
        // toSaveableBlob, để đuôi file luôn khớp đúng mime thật gửi Gemini.
        let blob = (await fetchImageBlob(url)) || (await fetchImageBlob(BASE_URL + '/api/product-image?url=' + encodeURIComponent(url)));
        if (!blob) continue;
        blob = await toSaveableBlob(blob);
        const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif' }[blob.type] || 'jpg';
        form.append('images', blob, 'image.' + ext);
      } catch { /* bỏ qua ảnh lỗi */ }
    }
    form.append('style', style);
    const productName = $('draft-title').value.trim();
    if (productName) form.append('productName', productName);
    if (priceText) form.append('priceText', priceText);
    else form.append('noPrice', '1');
    const res = await fetch(BASE_URL + '/api/ai/suggest', { method: 'POST', credentials: 'include', body: form });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Lỗi không xác định');
    const text = (data.suggestions || [])[0] || '';
    if (!text) throw new Error('AI không trả về nội dung');
    // AI đôi khi bỏ sót giá: thiếu thì tự thêm.
    _dealPriceInText = '';
    const full = applyDealPrice(text, priceText, true);
    putDealAiText(full, style);
    ok = true;
  } catch (err) {
    box.value = previous;
    setDealAiStatus('Không viết được: ' + err.message, true);
  } finally {
    _dealAiGenerating = false;
    setBusy(false);
    if (dealPriceText() !== priceText) syncDealPriceToContent(true); // đổi giá trong lúc AI viết
  }
  return ok;
}

$('ai-retry').addEventListener('click', runDealAiGenerate);

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

// Tính giá VNĐ từ Giá sale (USD) và Tỷ giá nhập tay (vd "1 USD = 25.500 VND").
// Tự nhóm 3 số bằng dấu chấm (chuẩn VN) thay vì toLocaleString theo locale —
// không phụ thuộc dữ liệu ICU của máy chạy Node (có thể thiếu/khác nhau).
function groupVndDigits(amount, mask) {
  const digits = String(amount);
  const groups = [];
  for (let i = digits.length; i > 0; i -= 3) groups.unshift(digits.slice(Math.max(0, i - 3), i));
  if (!mask) return groups.join('.');
  // mask=true: giữ nhóm đầu, che các nhóm giữa thành "xxx", bỏ hẳn nhóm cuối
  // (luôn là "000" do quy đổi làm tròn nghìn, không có gì để che) — kiểu giá
  // "4.xxx" hay dùng khi bán hàng để gây tò mò, không phải lỗi hiển thị.
  if (groups.length >= 3) return groups.slice(0, -1).map((g, i) => (i === 0 ? g : 'xxx')).join('.');
  // Dưới 1 triệu chỉ có 2 nhóm, không có nhóm giữa để che — che bớt số trong
  // nhóm đầu (giữ lại chữ số đầu) để "Giá xx" vẫn có tác dụng.
  if (groups.length === 2) return groups[0][0] + 'x'.repeat(groups[0].length - 1);
  return groups.join('.');
}
// Only split explicitly labelled prices; missing values remain unknown.
function splitDealPrice(price) {
  const raw = String(price || '');
  const money = '(?:US\\$|\\$|€|£)?\\s*\\d[\\d,.]*';
  const sale = raw.match(new RegExp('(?:sale|now|giá sale)\\s*:?\\s*(' + money + ')', 'i'));
  const original = raw.match(new RegExp('(?:orig(?:inal)?\\.?|regular|was|giá gốc)\\s*:?\\s*(' + money + ')', 'i'));
  const discount = raw.match(/(\d+(?:[.,]\d+)?)\s*%\s*(?:off|giảm)/i);
  return { sale: sale ? sale[1].trim() : raw, original: original ? original[1].trim() : '', discount: discount ? discount[1] + '%' : '' };
}
function dealRate() {
  const match = ($('exchange-rate').value || '').match(/([\d.,]+)\s*(?:vnd|đ)?\s*$/i);
  return match ? parseInt(match[1].replace(/[.,]/g, ''), 10) : null;
}
// Ghi tỷ giá + giá VNĐ đang hiện vào lượt lấy deal này để bảng Lịch sử có đủ cột.
// Đổi Brand/Loại khách/tỷ giá thì ghi lại, giữ lựa chọn cuối cùng.
let _dealHistoryId = null;
let _pricingTimer = null;
function saveDealPricing(amount) {
  clearTimeout(_pricingTimer);
  if (!_dealHistoryId || amount === null) return;
  const id = _dealHistoryId;
  const body = JSON.stringify({ rate: dealRate(), amount, group: $('customer-group').value, brand: $('brand').value, brandName: $('brand').selectedOptions[0]?.textContent || '' });
  _pricingTimer = setTimeout(() => {
    fetch(BASE_URL + '/api/deal-history/' + id + '/pricing', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }).catch(() => {});
  }, 800);
}
function saleUsd() {
  const saleMatch = ($('price').textContent || '').match(/[\d.,]+/);
  return saleMatch ? parseFloat(saleMatch[0].replace(/,/g, '')) : null;
}
function vndAmount() {
  const sale = saleUsd(), rate = dealRate();
  return (sale && rate) ? Math.round(sale * rate) : null;
}
// AI có nhắc giá trong bài không, và nhắc kiểu gì: null (không) | 'final' (Giá về
// tay, số tự nhập) | 'kg' (giá VNĐ đã tính, "4.560K + kg") | 'masked' ("5.xxx").
// get-deal-test.html không có ô Giá trong bài nên phải kiểm tra null (giống
// quy ước chung của file này).
let _dealPriceMode = null;
// "4560000", "4.560.000đ", "4560", "4.560k" → "4.560K". Kiểu ghi khác ("4tr5",
// "4.5 triệu") giữ nguyên chữ người dùng nhập, không đoán.
function formatFinalPrice(raw) {
  const text = String(raw || '').trim();
  const match = text.match(/^(\d+|\d{1,3}(?:[.,]\d{3})+)\s*(k|đ|d|vnđ|vnd)?$/i);
  if (!match) return text;
  const number = parseInt(match[1].replace(/[.,]/g, ''), 10);
  if (!number) return '';
  const unit = (match[2] || '').toLowerCase();
  // Không ghi đơn vị: dưới 100.000 thì hiểu là nghìn (không có giá 4.560 đồng).
  if (unit === 'k' || (!unit && number < 100000)) return groupVndDigits(number) + 'K';
  return number % 1000 ? groupVndDigits(number) + 'đ' : groupVndDigits(number / 1000) + 'K';
}
function dealPriceText() {
  return priceTextFor(_dealPriceMode, vndAmount(), $('final-price')?.value);
}
function priceTextFor(mode, amount, finalRaw) {
  if (mode === 'final') {
    const price = formatFinalPrice(finalRaw);
    return price && price + ' về tay';
  }
  if (!mode || amount === null) return '';
  return mode === 'masked' ? groupVndDigits(amount, true) : groupVndDigits(Math.round(amount / 1000)) + 'K + kg';
}
let _dealPriceShown = '';
let _dealPriceInText = ''; // chuỗi giá đang nằm trong ô Nội dung, để đổi/bỏ đúng chỗ
const DEAL_PRICE_LABEL = '💰 Giá: ';
// Đưa giá đang chọn vào bài: đã có giá cũ thì thay tại chỗ, chưa có thì (khi
// insert) thêm một dòng ngay trên cụm hashtag cuối bài; bỏ chọn thì xoá dòng đó.
// Trả về false nếu không bỏ được giá vì AI đã viết nó liền trong câu.
function applyDealPrice(content, next, insert) {
  const result = placePrice(content, _dealPriceInText, next, insert);
  if (!result) return false;
  _dealPriceInText = result.inText;
  return result.text;
}
// Bản không giữ trạng thái, dùng chung với các thẻ "Viết từng sản phẩm" của
// danh mục (category-deal.js). prev/inText: chuỗi giá đang nằm trong bài.
function placePrice(content, prev, next, insert) {
  const at = prev ? new RegExp('(?<![\\d.,])' + prev.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '(?![\\dx])', 'g') : null;
  if (at && content.search(at) >= 0) {
    if (next) return { text: content.replace(at, () => next), inText: next };
    const lines = content.split('\n');
    const kept = lines.filter(line => line.trim() !== DEAL_PRICE_LABEL + prev);
    if (kept.length === lines.length) return false;
    return { text: kept.join('\n'), inText: '' };
  }
  if (!next || !content.trim()) return { text: content, inText: '' };
  if (content.includes(next)) return { text: content, inText: next };
  if (!insert) return { text: content, inText: '' };
  const lines = content.trimEnd().split('\n');
  let i = lines.length;
  while (i > 0 && (!lines[i - 1].trim() || /^#\S/.test(lines[i - 1].trim()))) i--;
  if (i === 0) i = lines.length; // cả bài chỉ có hashtag
  lines.splice(i, 0, DEAL_PRICE_LABEL + next);
  return { text: lines.join('\n'), inText: next };
}
window.dealPriceTools = { text: priceTextFor, place: placePrice };
function syncDealPriceToContent(insert) {
  if (_dealAiGenerating) return; // AI viết xong sẽ tự đồng bộ theo giá mới nhất
  const box = $('draft-description');
  const before = box.value;
  const next = dealPriceText();
  const after = applyDealPrice(before, next, insert);
  if (after === false) { setDealAiStatus('Giá nằm liền trong câu · sửa tay hoặc bấm Viết bài để bỏ'); return; }
  if (after === before) return;
  box.value = after;
  // Chỉ thêm giá thì chưa tính là người dùng sửa tay, không hỏi lại khi AI viết đè.
  if (before === _dealAiLast) _dealAiLast = after;
  setDealAiStatus(next ? 'Đã đưa giá vào bài' : 'Đã bỏ giá khỏi bài');
}
function updatePriceModeBar(insert = false) {
  const select = $('price-mode');
  if (!select) return;
  // Chưa có tỷ giá vẫn chọn được giá VNĐ, nhập tay ở ô Tỷ giá ngay bên dưới.
  // Giá về tay là số tự nhập nên dùng được cả khi chưa có giá sale.
  const noSale = !saleUsd();
  if (noSale && _dealPriceMode !== 'final') _dealPriceMode = null;
  setSegmentValue(select, _dealPriceMode || '');
  for (const option of select.options) {
    if (!['kg', 'masked'].includes(option.value)) continue;
    option.disabled = noSale;
    option.title = noSale ? 'Cần có giá sale' : '';
  }
  const usesRate = ['kg', 'masked'].includes(_dealPriceMode);
  $('final-price').hidden = _dealPriceMode !== 'final';
  const text = dealPriceText();
  $('price-preview').hidden = !text && !usesRate;
  $('price-preview').textContent = text || 'Chưa có tỷ giá';
  if (text === _dealPriceShown && !insert) return;
  _dealPriceShown = text;
  syncDealPriceToContent(insert);
}
$('price-mode')?.addEventListener('change', () => {
  _dealPriceMode = $('price-mode').value || null;
  updatePriceModeBar(true);
  if (_dealPriceMode === 'final') $('final-price').focus();
});
$('final-price')?.addEventListener('input', () => updatePriceModeBar(true));
$('final-price')?.addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.isComposing) {
    e.preventDefault();
    // Giá đã tự vào bài khi gõ; chỉ gọi AI nếu chưa có bài.
    if (!$('draft-description').value.trim()) runDealAiGenerate();
  }
});
// Đang tra tỷ giá mới: số cũ vẫn nằm nguyên chỗ nhưng mờ đi, để thanh giá không giật.
function setRatePending(on) {
  for (const id of ['exchange-rate', 'price-vnd']) {
    $(id).classList.toggle('is-pending', on);
    $(id).setAttribute('aria-busy', String(on));
  }
}
function computeVndPrice() {
  const amount = vndAmount();
  $('price-vnd').textContent = amount !== null ? groupVndDigits(amount) + ' VNĐ' : '—';
  setRatePending(false);
  updatePriceModeBar();
  syncRateMenu();
  saveDealPricing(amount);
}
$('exchange-rate').addEventListener('input', computeVndPrice);

// Tự fill ô Tỷ giá từ Basso Partner API (website đặt mua / fallback quốc gia
// Mỹ) theo hostname của link vừa lấy deal, Loại khách và Brand đang chọn. Lấy
// deal mới không đè giá trị nhập tay; chủ động đổi Loại khách/Brand (force) thì
// luôn tra lại. Brand chỉ ảnh hưởng khi rơi vào tỷ giá quốc gia Mỹ (website
// không có bảng tỷ giá riêng) — xem getExchangeRateForWebsite().
const RATE_PLACEHOLDER = $('exchange-rate').placeholder;
let _rateUrl = '';
let _autoRate = '';
let _rateRequest = 0;
fetch(BASE_URL + '/api/exchange-rate-brands').then(r => r.json()).then(({ brands, defaultBrand }) => {
  const select = $('brand');
  if (!Array.isArray(brands) || !brands.length) return;
  setDealQuickBrands(brands, defaultBrand);
  const optionsHtml = brands.map(b => `<option value="${b.brand}">${b.name}</option>`).join('');
  select.innerHTML = optionsHtml;
  if ($('rate-menu-brand')) { $('rate-menu-brand').innerHTML = optionsHtml; $('rate-menu-brand-field').hidden = false; }
  syncRateMenu();
  if (_rateUrl) autofillExchangeRate(_rateUrl, true);
}).catch(() => {});
// Brand, Loại khách, Tỷ giá ở thanh AI (tab Nội dung) -- đổi được mà không phải quay
// lại tab Sản phẩm. Chỉ là giao diện phụ, state thật vẫn nằm ở customer-group/brand gốc,
// hai bên đồng bộ hai chiều qua syncRateMenu().
function syncRateMenu() {
  const menu = $('rate-menu');
  if (!menu) return;
  const group = $('customer-group').value;
  $('rate-menu-group').querySelectorAll('[data-group]').forEach(b => {
    const on = b.dataset.group === group;
    b.classList.toggle('is-on', on);
    b.setAttribute('aria-pressed', String(on));
  });
  setSegmentValue($('rate-menu-brand'), $('brand').value);
  const rate = dealRate();
  const rateText = rate ? rate.toLocaleString('vi-VN') : '';
  if (document.activeElement !== $('rate-menu-rate')) $('rate-menu-rate').value = rateText;
}
$('rate-menu-group')?.querySelectorAll('[data-group]').forEach(b => {
  b.addEventListener('click', () => {
    if (b.classList.contains('is-on')) return;
    $('customer-group').value = b.dataset.group;
    $('customer-group').dispatchEvent(new Event('change'));
  });
});
$('rate-menu-brand')?.addEventListener('change', () => {
  $('brand').value = $('rate-menu-brand').value;
  $('brand').dispatchEvent(new Event('change'));
});
$('rate-menu-rate')?.addEventListener('input', () => {
  const digits = $('rate-menu-rate').value.replace(/\D/g, '');
  $('exchange-rate').value = digits ? '1 USD = ' + Number(digits).toLocaleString('en-US') + ' VND' : '';
  $('exchange-rate').dispatchEvent(new Event('input'));
});
async function autofillExchangeRate(url, force = false) {
  _rateUrl = url;
  const request = ++_rateRequest;
  const input = $('exchange-rate');
  if (!force && input.value.trim() && input.value !== _autoRate) return;
  let hostname;
  try { hostname = new URL(url).hostname; } catch { return; }
  const select = $('customer-group');
  const groupLabel = select.selectedOptions[0].textContent;
  const brand = $('brand').value;
  // Xoá tỷ giá cũ ngay để không ai dùng nhầm giá của nhóm/website trước. Khi chỉ đổi
  // Loại khách/Brand thì số cũ vẫn hiện mờ (qua placeholder) tới lúc có số mới.
  const shownRate = input.value || (input.classList.contains('is-pending') ? input.placeholder : '');
  input.value = _autoRate = '';
  input.title = '';
  if (force && shownRate) {
    input.placeholder = shownRate;
    setRatePending(true);
  } else {
    input.placeholder = 'Đang tra tỷ giá...';
    computeVndPrice();
  }
  let data = null;
  try {
    const res = await fetch(BASE_URL + '/api/exchange-rate?website=' + encodeURIComponent(hostname) + '&group=' + select.value
      + (brand ? '&brand=' + encodeURIComponent(brand) : ''));
    data = await res.json();
  } catch { /* để nhập tay */ }
  if (request !== _rateRequest) return; // đã đổi nhóm/lấy deal khác trong lúc chờ
  input.placeholder = data?.rate ? RATE_PLACEHOLDER : 'Chưa có tỷ giá ' + groupLabel + ', nhập tay';
  if (data?.rate && !input.value.trim()) {
    input.value = _autoRate = `1 USD = ${Number(data.rate).toLocaleString('en-US')} VND`;
  }
  computeVndPrice();
  syncRateMenu();
}
$('customer-group').addEventListener('change', () => { if (_rateUrl) autofillExchangeRate(_rateUrl, true); syncRateMenu(); });
$('brand').addEventListener('change', () => { if (_rateUrl) autofillExchangeRate(_rateUrl, true); syncRateMenu(); });

// Lịch sử lấy deal — tên sản phẩm/link/website đã lấy gần đây, để biết ai đã lấy gì.
const activityMode = !!root.querySelector('[data-activity-filter]');
let activityFilter = 'all';
const expandedActivities = new Set();
function activityDetails(row) {
  const log = row.log;
  const products = Array.isArray(log?.products) ? log.products : [];
  const safeUrl = value => { try { const u = new URL(value); return /^https?:$/.test(u.protocol) ? escapeHtml(u.href) : ''; } catch { return ''; } };
  const productList = products.map(p => {
    const url = safeUrl(p.url), image = safeUrl(p.thumbnail);
    return `<li>${image ? `<img src="${image}" alt="" loading="lazy">` : ''}<div>${url ? `<a href="${url}" target="_blank" rel="noopener noreferrer">${escapeHtml(p.title || p.name || p.url)}</a>` : escapeHtml(p.title || p.name || 'Sản phẩm')}<div>${escapeHtml(p.price || 'Chưa có giá')}</div></div></li>`;
  }).join('');
  const images = (row.results?.images || []).map(item => safeUrl(item.source || item.url)).filter(Boolean);
  const gallery = images.map(url => `<a href="${url}" target="_blank" rel="noopener noreferrer"><img src="${url}" alt="Ảnh sản phẩm" loading="lazy"></a>`).join('');
  const key = escapeHtml(row.activityId || String(row.id || ''));
  return `<details class="deal-history-log deal-activity-detail" data-activity-key="${key}" ${expandedActivities.has(row.activityId) ? 'open' : ''}><summary>Chi tiết${products.length ? ' · ' + products.length + ' sản phẩm' : ''}${log?.status === 'error' ? ' · Thất bại' : ''}</summary>
    <div>Thời gian đăng: <span data-posted-at>${renderPostedAt(row)}</span></div>
    ${row.price ? `<div>Giá: ${escapeHtml(row.price)}</div>` : ''}
    ${gallery ? `<div class="deal-activity-gallery">${gallery}</div>` : ''}
    ${productList ? `<ul class="deal-activity-products">${productList}</ul>` : ''}
    ${log || row.results ? `<details class="deal-activity-log"><summary>Thông tin kỹ thuật</summary><pre>${escapeHtml(JSON.stringify(log && row.results ? { ...log, results: row.results } : log || row.results, null, 2))}</pre></details>` : '<div class="status">Chưa có log</div>'}
  </details>`;
}
// Cột giá giống màn Lấy deal. Danh mục có nhiều sản phẩm nên giá nằm ở "Chi tiết".
function activityPriceCells(row) {
  const { sale, original, discount } = row.kind === 'category' ? {} : splitDealPrice(row.price);
  const pricing = row.results?.pricing || row.log?.pricing;
  const brand = pricing?.brandName || _dealQuickBrands.find(b => b.brand === pricing?.brand)?.name || pricing?.brand;
  const vnd = value => Number(value) > 0 ? Number(value).toLocaleString('vi-VN') + 'đ' : '';
  const cell = (value, cls = '') => `<td class="${value ? cls : 'is-blank'}">${escapeHtml(value || '—')}</td>`;
  return cell(sale, 'deal-activity-sale') + cell(discount) + cell(original, 'deal-activity-num') + cell(brand)
    + cell(pricing && DEAL_QUICK_GROUP_LABELS[pricing.group]) + cell(vnd(pricing?.rate), 'deal-activity-num') + cell(vnd(pricing?.amount), 'deal-activity-vnd');
}
function renderActivity(row, index) {
  const url = /^https?:\/\//i.test(row.url || '') ? row.url : '';
  const label = escapeHtml(row.title || row.url || '(không có tên)');
  const site = row.website || (url ? (() => { try { return new URL(url).hostname; } catch { return ''; } })() : '');
  // Job đăng trước khi có postedAt: lần cập nhật cuối chính là lúc đăng xong.
  const postedAt = row.results?.postedAt || (row.status === 'posted' ? row.updatedAt : '');
  return `<tr data-activity-id="${escapeHtml(row.activityId || '')}">
    <td>${(historyPage - 1) * 20 + index + 1}</td>
    <td>${url ? `<a class="deal-activity-title" title="${label}" href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${label}</a>` : `<span class="deal-activity-title" title="${label}">${label}</span>`}${activityDetails(row)}</td>
    <td class="deal-activity-website" title="${escapeHtml(site)}">${escapeHtml(site.replace(/^www\./, '') || '—')}</td>
    <td><span class="deal-activity-kind">${row.kind === 'category' ? 'Danh mục' : row.kind === 'unknown' ? 'Đang xác định' : 'Sản phẩm'}</span></td>
    ${activityPriceCells(row)}
    <td>${escapeHtml(row.targets?.profileName || '—')}</td>
    <td>${escapeHtml(row.targets?.list?.map(t => t.label).join(', ') || '—')}</td>
    <td>${renderRunningStatus(row)}</td>
    <td class="deal-activity-time">${row.createdAt ? escapeHtml(new Date(row.createdAt).toLocaleString('vi-VN')) : '—'}</td>
    <td class="deal-activity-time">${postedAt ? escapeHtml(new Date(postedAt).toLocaleString('vi-VN')) : '—'}</td>
  </tr>`;
}
for (const button of root.querySelectorAll('[data-activity-filter]')) {
  button.addEventListener('click', () => {
    activityFilter = button.dataset.activityFilter;
    root.querySelectorAll('[data-activity-filter]').forEach(b => b.setAttribute('aria-pressed', String(b === button)));
    loadDealHistory(1);
  });
}
$('history-body')?.addEventListener('toggle', event => {
  const key = event.target.dataset?.activityKey;
  if (key) { if (event.target.open) expandedActivities.add(key); else expandedActivities.delete(key); }
}, true);
let historyPage = 1;
let historyRequest = 0;
async function loadDealHistory(page = historyPage) {
  const body = $('history-body');
  if (!body) return;
  const pager = $('history-pagination');
  const request = ++historyRequest;
  clearTimeout(_runningPollTimer);
  if (pager) pager.querySelectorAll('button').forEach(button => { button.disabled = true; });
  try {
    const res = await fetch(BASE_URL + '/api/deal-history?limit=20&page=' + page + (activityMode ? '&activity=1&filter=' + activityFilter : ''));
    if (!res.ok) throw new Error('Không tải được lịch sử');
    const data = await res.json();
    if (request !== historyRequest || !document) return;
    const rows = Array.isArray(data) ? data : data.rows;
    historyPage = Array.isArray(data) ? 1 : data.page;
    clearTimeout(_runningPollTimer);
    if (activityMode && document.querySelector('[data-deal-tab="history"][aria-current="page"]')) {
      for (const job of rows || []) {
        if (job.source === 'job' && (job.status === 'success' || job.status === 'posting')) claimAndPost(job);
      }
      _runningPollTimer = setTimeout(() => loadDealHistory(), 3000);
    }
    const filterLabels = { all: 'Tất cả', processing: 'Đang xử lý', done: 'Hoàn tất', error: 'Có lỗi' };
    root.querySelectorAll('[data-activity-filter]').forEach(button => {
      const key = button.dataset.activityFilter;
      button.textContent = filterLabels[key] + (data.counts ? ' (' + data.counts[key] + ')' : '');
    });
    if (pager) {
      pager.replaceChildren();
      pager.hidden = !rows?.length;
      const pages = data.pages || 1;
      const info = document.createElement('span');
      info.textContent = `Trang ${historyPage}/${pages} · ${data.total ?? rows.length} lượt`;
      pager.appendChild(info);
      const addButton = (label, target, disabled, current = false) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = label;
        button.disabled = disabled;
        button.setAttribute('aria-label', /^\d+$/.test(label) ? 'Trang ' + label : label.replace(/[‹›]/g, '').trim());
        if (current) button.setAttribute('aria-current', 'page');
        button.addEventListener('click', () => loadDealHistory(target));
        pager.appendChild(button);
      };
      addButton('‹ Trước', historyPage - 1, historyPage === 1);
      const visible = new Set([1, pages]);
      for (let n = Math.max(1, historyPage - 2); n <= Math.min(pages, historyPage + 2); n++) visible.add(n);
      let previous = 0;
      for (const n of [...visible].sort((a, b) => a - b)) {
        if (previous && n - previous > 1) {
          const gap = document.createElement('span');
          gap.className = 'deal-page-gap';
          gap.textContent = '…';
          pager.appendChild(gap);
        }
        addButton(String(n), n, n === historyPage, n === historyPage);
        previous = n;
      }
      addButton('Sau ›', historyPage + 1, historyPage === pages);
    }
    if (!Array.isArray(rows) || !rows.length) {
      body.innerHTML = `<tr><td colspan="${activityMode ? 16 : 6}" class="deal-history-empty">${activityMode && activityFilter !== 'all' ? 'Không có lượt nào ở trạng thái này.' : 'Chưa có lịch sử lấy deal.'}</td></tr>`;
      return;
    }
    if (activityMode) {
      body.innerHTML = rows.map(renderActivity).join('');
      return;
    }
    body.innerHTML = rows.map((r, index) => {
      const title = r.title || '(không có tên)';
      const time = r.createdAt ? new Date(r.createdAt).toLocaleString('vi-VN') : '';
      const linkCell = r.url
        ? `<a href="${escapeHtml(r.url)}" target="_blank" rel="noopener noreferrer" title="${escapeHtml(r.url)}">${escapeHtml(r.url)}</a>`
        : '—';
      return `<tr>
        <td>${(historyPage - 1) * 20 + index + 1}</td>
        <td><span title="${escapeHtml(title)}">${escapeHtml(title)}</span>
          ${r.log ? `<details class="deal-history-log"><summary>Chi tiết lượt ${r.log.action === 'quick-post' ? 'đăng nhanh' : r.log.action === 'category' ? 'quét danh mục (' + (r.log.productCount || 0) + ' sản phẩm)' : 'lấy deal'} · ${r.log.status === 'error' ? 'Thất bại' : 'Thành công'}</summary><pre>${escapeHtml(JSON.stringify(r.log, null, 2))}</pre></details>` : '<div class="status">Chưa có log</div>'}
        </td>
        <td>${escapeHtml(r.brand || '—')}</td>
        <td>${linkCell}</td>
        <td>${escapeHtml(r.website || '—')}</td>
        <td>${escapeHtml(time)}</td>
      </tr>`;
    }).join('');
  } catch {
    if (request !== historyRequest || !document) return;
    if (pager) pager.hidden = true;
    body.innerHTML = `<tr><td colspan="${activityMode ? 16 : 6}" class="deal-history-empty">Không tải được lịch sử. Hãy mở lại tab để thử lại.</td></tr>`;
    if (activityMode && document.querySelector('[data-deal-tab="history"][aria-current="page"]')) {
      _runningPollTimer = setTimeout(() => loadDealHistory(), 5000);
    }
  }
}
loadDealHistory();

// Chuyển tab chỉ ẩn panel để giữ nguyên form và ảnh đang chọn.
const dealTabs = document.querySelectorAll('[data-deal-tab]');
const dealUrlBar = root.querySelector('[data-deal-url-bar]');
for (const tab of dealTabs) {
  tab.addEventListener('click', () => {
    // Tab "Lấy deal" (auto) đã lấy xong deal thì bấm lại phải quay về đúng
    // kết quả (product/category) đang có, không xoá trắng về màn hình "Chưa
    // có deal nào" — nếu không người dùng mất hết ảnh/caption đang chọn mà
    // không còn cách nào bấm lại vào tab product/category (2 nút đó luôn ẩn).
    const selected = (tab.dataset.dealTab === 'auto' && root.dataset.dealLastResult)
      ? root.dataset.dealLastResult : tab.dataset.dealTab;
    for (const button of dealTabs) {
      if (button.dataset.dealTab === selected) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
    root.querySelectorAll('[data-deal-panel]').forEach(panel => {
      panel.hidden = !panel.dataset.dealPanel.split(' ').includes(selected);
    });
    if (dealUrlBar) dealUrlBar.hidden = selected !== 'auto' && selected !== 'product' && selected !== 'category';
    if (selected === 'history') loadDealHistory();
    if (selected !== 'history') { clearTimeout(_runningPollTimer); historyRequest++; }
  });
}

// Ô link dùng chung cho cả 2 chế độ (sản phẩm/category) — Enter sẽ bấm nút
// hành động của chế độ đang chọn, vì input không còn nằm trong <form> category.
root.querySelector('[data-deal-url-bar] input')?.addEventListener('keydown', e => {
  if (e.key !== 'Enter') return;
  const active = document.querySelector('[data-deal-tab][aria-current="page"]')?.dataset.dealTab;
  const autoGo = root.querySelector('[data-auto-go]');
  if (autoGo && ['auto', 'product', 'category'].includes(active)) autoGo.click();
  else if (active === 'category') root.querySelector('[data-category="go"]')?.click();
  else if (active === 'product') btn.click();
  else if (active === 'auto') root.querySelector('[data-auto-go]')?.click();
});

// Dòng gợi ý dưới ô link: chưa có link thì liệt kê site hỗ trợ tốt (chữ sẵn
// trong HTML). Site đã kiểm chứng thì ẩn dòng này và hiện nhãn "✓ Checked"
// ở cuối ô link; site lạ thì báo ngay tại dòng này. Thêm site mới
// thì sửa cả danh sách này lẫn câu trong index.html.
const SUPPORTED_DEAL_SITES = [
  'macys.com', 'usa.tommy.com', 'belk.com', 'calvinklein.us', 'sephora.com', 'amazon.com', 'stanley1913.com',
];
const sitesHint = root.querySelector('[data-deal-sites-hint]');
if (sitesHint) {
  const defaultHint = sitesHint.textContent;
  const okBadge = root.querySelector('[data-deal-site-ok]');
  const updateSitesHint = () => {
    let host = '';
    try {
      const u = new URL($('url').value.trim());
      if (/^https?:$/.test(u.protocol) && u.hostname.includes('.')) host = u.hostname;
    } catch { /* chưa phải link hoàn chỉnh — giữ câu mặc định */ }
    const supported = !!host && SUPPORTED_DEAL_SITES.some(domain => host === domain || host.endsWith('.' + domain));
    const text = !host || supported ? defaultHint : 'Site này chưa được kiểm chứng, vẫn có thể thử';
    okBadge.hidden = !supported;
    sitesHint.hidden = supported;
    sitesHint.classList.toggle('is-unverified', !!host && !supported);
    if (sitesHint.textContent !== text) sitesHint.textContent = text;
  };
  $('url').addEventListener('input', updateSitesHint);
  updateSitesHint();
}

// Nhớ proxy + trình duyệt đã chọn lần trước — lưu trên server (không dùng
// localStorage) để mọi thiết bị đăng nhập cùng tài khoản thấy cùng cấu hình.
fetch(BASE_URL + '/api/deal-settings').then(r => r.json()).then(settings => {
  if (settings.proxy) $('proxy').value = settings.proxy;
  syncSavedProxySelect();
  if (settings.engine) {
    const radio = root.querySelector('input[name="engine"][value="' + settings.engine + '"]');
    if (radio) radio.checked = true;
  }
}).catch(() => {});

let _dealSettingsSaveTimer = null;
function saveDealSettings() {
  clearTimeout(_dealSettingsSaveTimer);
  _dealSettingsSaveTimer = setTimeout(() => {
    fetch(BASE_URL + '/api/deal-settings', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        proxy: $('proxy').value.trim(),
        engine: root.querySelector('input[name="engine"]:checked')?.value || 'firefox',
      }),
    }).catch(() => {});
  }, 500);
}
$('proxy').addEventListener('input', () => { saveDealSettings(); syncSavedProxySelect(); });

// Proxy đã lưu — dùng chung danh sách IP Proxy ở trang Tài khoản (/api/proxies).
let _savedProxies = [];
function savedProxyString(p) {
  if (!p?.host || !p?.port) return '';
  return p.user ? `${p.host}:${p.port}:${p.user}${p.pass ? ':' + p.pass : ''}` : `${p.host}:${p.port}`;
}
// Chuẩn hoá về {host, port, user, pass}; null nếu không đọc được.
function parseProxyInput(raw) {
  let str = String(raw || '').trim();
  const scheme = str.match(/^(\w+):\/\//);
  if (scheme) {
    if (!/^https?$/i.test(scheme[1])) return null;
    str = str.slice(scheme[0].length);
  }
  let user = '', pass = '', hostPort = str;
  if (str.includes('@')) {
    const at = str.lastIndexOf('@');
    [user, ...pass] = str.slice(0, at).split(':');
    pass = pass.join(':');
    hostPort = str.slice(at + 1);
    const [host, port, ...rest] = hostPort.split(':');
    return host && /^\d+$/.test(port || '') && !rest.length ? { host, port, user, pass } : null;
  }
  const [host, port, u = '', ...p] = hostPort.split(':');
  return host && /^\d+$/.test(port || '') ? { host, port, user: u, pass: p.join(':') } : null;
}
function proxyKey(raw) {
  const p = parseProxyInput(raw);
  return p ? savedProxyString(p) : String(raw || '').trim();
}
function setProxyStatus(text, tone = '') {
  const el = $('proxy-status');
  if (!el) return;
  el.textContent = text;
  el.dataset.tone = tone;
}
function syncSavedProxySelect() {
  if (!$('proxy-saved')) return;
  const key = proxyKey($('proxy').value);
  const match = key ? _savedProxies.find(p => savedProxyString(p) === key) : null;
  const badge = $('proxy-badge');
  if (badge) {
    badge.dataset.on = key ? 'true' : 'false';
    badge.textContent = !key ? 'Không dùng proxy' : match ? 'Đang dùng: ' + (match.label || match.host + ':' + match.port) : 'Đang dùng proxy nhập tay';
  }
  $('proxy-saved').value = match ? match.id : '';
  $('proxy-save').disabled = !key || !!match;
  $('proxy-save').textContent = match ? 'Đã có trong danh sách' : 'Lưu vào danh sách';
}
function renderSavedProxies() {
  const select = $('proxy-saved');
  if (!select) return;
  const today = new Date().toISOString().slice(0, 10);
  select.replaceChildren(new Option('Không dùng proxy / nhập tay', ''));
  for (const p of _savedProxies) {
    const expired = p.expirationDate && p.expirationDate < today;
    const name = (p.label ? p.label + ' — ' : '') + p.host + ':' + p.port;
    const option = new Option(name + (expired ? ' (hết hạn ' + p.expirationDate + ')' : p.expirationDate ? ' (đến ' + p.expirationDate + ')' : ''), p.id);
    select.appendChild(option);
  }
  syncSavedProxySelect();
}
async function loadSavedProxies() {
  try {
    const res = await fetch(BASE_URL + '/api/proxies?_t=' + Date.now(), { cache: 'no-store', credentials: 'include' });
    const data = await res.json();
    _savedProxies = Array.isArray(data) ? data : [];
  } catch { /* giữ danh sách cũ nếu lỗi mạng */ }
  renderSavedProxies();
}
if ($('proxy-saved')) {
$('proxy-saved').addEventListener('change', () => {
  const picked = _savedProxies.find(p => p.id === $('proxy-saved').value);
  $('proxy').value = picked ? savedProxyString(picked) : '';
  setProxyStatus('');
  saveDealSettings();
  syncSavedProxySelect();
});
$('proxy-save').addEventListener('click', async () => {
  const parsed = parseProxyInput($('proxy').value);
  if (!parsed) { setProxyStatus('Proxy không đúng định dạng host:port:user:pass hoặc user:pass@host:port.', 'error'); return; }
  const label = prompt('Tên gợi nhớ cho proxy này (có thể bỏ trống):', '');
  if (label === null) return;
  $('proxy-save').disabled = true;
  try {
    const res = await fetch(BASE_URL + '/api/proxies', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
      body: JSON.stringify({ ...parsed, label: label.trim() }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Không lưu được proxy');
    $('proxy').value = savedProxyString(data);
    saveDealSettings();
    await loadSavedProxies();
    setProxyStatus('Đã lưu proxy ✓', 'ok');
  } catch (err) {
    setProxyStatus(err.message, 'error');
    syncSavedProxySelect();
  }
});
loadSavedProxies();
}
root.querySelectorAll('input[name="engine"]').forEach(radio => radio.addEventListener('change', saveDealSettings));

// Giọng văn AI — chính là "Mô tả phong cách viết" chung trong AI Editor
// (guides[''] của /api/ai/guide), chỉnh thêm được ở đây cho tiện. Áp dụng cho
// mọi caption AI, kể cả nút AI và Đăng nhanh của trang lấy deal.
const DEAL_VOICE_PRESETS = {
  minimal: 'Thật ngắn gọn: 1 dòng tên sản phẩm + điểm nổi bật, 1 dòng giá (nếu có), 1 dòng lời mời order. Không emoji, 2 hashtag.',
  detailed: 'Giọng điệu thân thiện, nhiệt tình nhưng không hô hào, tránh sáo rỗng. Mở đầu bằng điểm nổi bật hoặc giá/khuyến mãi (nếu có). Thân bài 3-5 dòng, nêu 2-3 lợi ích chính, chỉ dùng thông tin thật từ ảnh/mô tả sản phẩm. 2-4 emoji rải đều. Kết bằng lời kêu gọi hành động rõ ràng, kèm 3-5 hashtag liên quan.',
  // "Tùy chỉnh" không có sẵn mẫu — bấm vào chỉ xoá trắng ô để tự viết.
  custom: '',
};
const voiceInput = $('ai-voice');
let _dealVoiceSaved = '';
let _voicePicked = '';
// Mẫu đang khớp với nội dung ô; đã sửa khác mẫu thì tính là "Tùy chỉnh".
function currentVoicePreset() {
  const text = voiceInput.value.trim();
  if (!text) return _voicePicked === 'custom' ? 'custom' : '';
  return Object.keys(DEAL_VOICE_PRESETS).find(key => DEAL_VOICE_PRESETS[key] === text) || 'custom';
}
function updateVoiceUi(message = '', tone = '') {
  const preset = currentVoicePreset();
  root.querySelectorAll('[data-voice-preset]').forEach(b => {
    b.classList.toggle('active', b.dataset.voicePreset === preset);
    b.setAttribute('aria-pressed', String(b.dataset.voicePreset === preset));
  });
  $('ai-voice-count').textContent = voiceInput.value.length + '/2000';
  const dirty = voiceInput.value.trim() !== _dealVoiceSaved;
  $('ai-voice-save').disabled = !dirty;
  $('ai-voice-reset').disabled = !voiceInput.value.trim() && !_dealVoiceSaved;
  const status = $('ai-voice-status');
  status.textContent = message || (dirty ? 'Chưa lưu' : _dealVoiceSaved ? 'Đang dùng giọng văn này' : 'Đang dùng phong cách mặc định');
  status.dataset.tone = message ? tone : dirty ? 'warn' : '';
}
async function loadAiGuides() {
  const res = await fetch(BASE_URL + '/api/ai/guide', { credentials: 'include' });
  if (!res.ok) throw new Error('Không tải được cài đặt AI');
  return (await res.json()).guides || {};
}
async function saveDealVoice(voice) {
  $('ai-voice-save').disabled = true;
  try {
    // Đọc lại trước khi ghi để không đè mất thay đổi vừa lưu từ AI Editor.
    const guides = { ...(await loadAiGuides()), '': voice };
    const res = await fetch(BASE_URL + '/api/ai/guide', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
      body: JSON.stringify({ guides }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Không lưu được');
    _dealVoiceSaved = voice;
    voiceInput.value = voice;
    updateVoiceUi(voice ? 'Đã lưu ✓' : 'Đã khôi phục mặc định ✓', 'ok');
  } catch (err) {
    updateVoiceUi('Lỗi: ' + err.message, 'error');
  }
}
if (voiceInput) {
  loadAiGuides().then(guides => {
    _dealVoiceSaved = (guides[''] || '').trim();
    if (!voiceInput.value.trim()) voiceInput.value = _dealVoiceSaved;
    updateVoiceUi();
  }).catch(() => {});
  voiceInput.addEventListener('input', () => updateVoiceUi());
  $('ai-voice-save').addEventListener('click', () => saveDealVoice(voiceInput.value.trim()));
  $('ai-voice-reset').addEventListener('click', () => {
    if (_dealVoiceSaved && !confirm('Xoá giọng văn đã lưu và dùng lại phong cách AI mặc định?')) return;
    voiceInput.value = _voicePicked = '';
    saveDealVoice('');
  });
  root.querySelectorAll('[data-voice-preset]').forEach(button => button.addEventListener('click', () => {
    const preset = button.dataset.voicePreset;
    // Đang ở "Tùy chỉnh" mà bấm lại thì giữ nguyên chữ đã viết, không xoá trắng.
    if (preset !== 'custom' || currentVoicePreset() !== 'custom') voiceInput.value = DEAL_VOICE_PRESETS[preset] || '';
    _voicePicked = preset;
    voiceInput.focus();
    updateVoiceUi();
  }));
  updateVoiceUi();
}

// Yêu cầu viết riêng cho bài danh mục — guides['type:category'], server dùng cho
// Đăng nhanh link danh mục và "Viết bài danh mục" ở mọi phong cách.
const CATEGORY_VOICE_KEY = 'type:category';
const CATEGORY_VOICE_SAMPLE = 'Mở đầu: 1 dòng giới thiệu danh mục và website, kèm 1 emoji.\nThân bài: 3-4 dòng ngắn, xưng "shop", gọi khách là "cả nhà", giọng vui vẻ.\nKết bài: "Inbox shop để được tư vấn và đặt hàng nhé!"\nHashtag bắt buộc: #HangMy #OrderMy #SaleMy';
const categoryVoice = $('category-voice');
if (categoryVoice) {
  let saved = '', loaded = false, busy = false;
  const icon = '<span class="deal-quick-icon"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="m13 7 4 4"/></svg></span>';
  const render = (message = '', tone = '') => {
    const text = categoryVoice.value.trim(), dirty = loaded && text !== saved;
    $('category-voice-count').textContent = categoryVoice.value.length + '/2000';
    categoryVoice.disabled = $('category-voice-sample').disabled = busy || !loaded;
    $('category-voice-save').disabled = busy || !dirty;
    $('category-voice-reset').hidden = !saved;
    $('category-voice-reset').disabled = busy;
    $('category-voice-status').textContent = message || (dirty ? 'Chưa lưu' : '');
    $('category-voice-status').dataset.tone = message ? tone : dirty ? 'warn' : '';
    $('quick-voice').innerHTML = dealQuickRow(icon, 'Bài cho link danh mục',
      !loaded ? 'Chưa tải được yêu cầu' : dirty ? 'Có thay đổi chưa lưu' : saved ? 'Theo yêu cầu riêng' : 'Theo giọng văn chung');
  };
  const load = async () => {
    try {
      saved = String((await loadAiGuides())[CATEGORY_VOICE_KEY] || '').trim();
      loaded = true;
      categoryVoice.value = saved;
      render();
    } catch (err) { render('Lỗi: ' + err.message, 'error'); }
  };
  const save = async text => {
    busy = true; render('Đang lưu…');
    let message, tone = 'ok';
    try {
      // Đọc lại trước khi ghi để không đè mất giọng văn khác vừa lưu.
      const guides = { ...(await loadAiGuides()), [CATEGORY_VOICE_KEY]: text };
      const res = await fetch(BASE_URL + '/api/ai/guide', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
        body: JSON.stringify({ guides }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Không lưu được');
      saved = text; categoryVoice.value = text;
      message = text ? 'Đã lưu ✓' : 'Đã xoá ✓';
    } catch (err) { message = 'Lỗi: ' + err.message; tone = 'error'; }
    busy = false; render(message, tone);
    // Lưu xong thì quay lại màn chính để đăng tiếp; lỗi thì ở lại để thử lại.
    if (tone === 'ok' && !$('voice-pop').hidden) openDealQuickMain('quick-voice');
  };
  const open = async () => {
    showDealQuick('voice-pop');
    if (!loaded) await load();
    if (!$('voice-pop').hidden) categoryVoice.focus();
  };
  load();
  categoryVoice.addEventListener('input', () => render());
  $('category-voice-save').addEventListener('click', () => save(categoryVoice.value.trim()));
  $('category-voice-reset').addEventListener('click', () => {
    if (saved && !confirm('Xoá yêu cầu viết cho link danh mục?')) return;
    save('');
  });
  $('category-voice-sample').addEventListener('click', () => {
    if (categoryVoice.value.trim() && !confirm('Thay nội dung đang có bằng mẫu gợi ý?')) return;
    categoryVoice.value = CATEGORY_VOICE_SAMPLE;
    categoryVoice.focus(); render();
  });
  $('quick-voice').addEventListener('click', open);
  render();
}

btn.addEventListener('click', () => { if (!_quickPostStarting) fetchDeal(); });
async function fetchDeal() {
  const url = $('url').value.trim();
  if (!url) { setError('Chưa nhập link'); return; }

  const selectedEngine = root.querySelector('input[name="engine"]:checked');
  const engine = selectedEngine.value;
  const engineLabel = selectedEngine.parentElement.textContent.trim();
  currentDeal = null;
  _dealHistoryId = null;
  $('draft-panel').hidden = true;
  resetDealAiPanel();
  if ($('view-tabs')) $('view-tabs').hidden = true;
  showDealView('product');
  $('product-info').hidden = true;
  $('draft-status').textContent = '';
  $('draft-library').hidden = true;
  $('use-for-post').hidden = true;
  btn.disabled = true;
  $('engines').disabled = true;
  setError('');
  $('price-section').hidden = true;
  $('price-section').classList.remove('no-price');
  $('price').textContent = '';
  $('price-vnd').textContent = '—';
  _dealPriceMode = null;
  if ($('price-mode')) { $('final-price').value = ''; _dealPriceInText = ''; updatePriceModeBar(); }
  $('images-section').hidden = true;
  $('images-toolbar').hidden = true;
  $('images-selected-count').textContent = '';
  $('shot').innerHTML = '';
  $('images').replaceChildren();
  $('images-status').textContent = '';
  $('gallery-diag').hidden = true;
  $('gallery-diag').textContent = '';
  $('debug').textContent = '';
  const allColors = $('all-colors')?.checked === true;
  setStatus('');
  setUrlProgress(true, 'Đang mở trang bằng ' + engineLabel + (allColors
    ? ' và lấy ảnh lần lượt từng màu (có thể mất vài phút)...'
    : ' và tự bấm ảnh thu nhỏ để gom ảnh sản phẩm...'));

  try {
    const startRes = await fetch(BASE_URL + '/api/get-deal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, proxy: $('proxy').value.trim() || undefined, engine, allColors }),
    });
    let start;
    try { start = await startRes.json(); } catch {
      throw new Error('Server phản hồi không hợp lệ. Hãy thử lại.');
    }
    if (!startRes.ok || !start.jobId) throw new Error(start.error || 'Lỗi không rõ');
    const data = await pollDealJob(start.jobId);
    _dealHistoryId = data.historyId || null;

    const colorNote = Array.isArray(data.debug?.colors) && data.debug.colors.length > 1
      ? ' Đã lấy ' + data.debug.colors.length + ' màu.'
      : '';
    setStatus(colorNote.trim());
    $('price-section').hidden = false;
    $('price-section').classList.toggle('no-price', !data.price);
    $('product-info').hidden = false;
    if ($('view-tabs')) $('view-tabs').hidden = false;
    root.dataset.dealLastResult = 'product'; // nhớ để tab "Lấy deal" quay lại đúng kết quả thay vì xoá trắng
    const parts = splitDealPrice(data.price);
    const { original, discount } = parts;
    $('price').textContent = parts.sale || 'Chưa có giá';
    $('original-price').textContent = original || '—';
    $('discount').textContent = discount || '—';
    $('original-price').classList.toggle('is-empty', !original);
    $('discount').classList.toggle('is-empty', !discount);
    await autofillExchangeRate(url);
    computeVndPrice();

    const images = (Array.isArray(data.images) ? data.images : []).filter(src => {
      try { return ['http:', 'https:'].includes(new URL(src).protocol); } catch { return false; }
    });
    $('images-section').hidden = false;
    $('images-toolbar').hidden = !images.length;
    currentDeal = { price: data.price, images };
    const irrelevantSet = new Set(Array.isArray(data.debug?.irrelevantImages) ? data.debug.irrelevantImages : []);
    // Không xem được log server trực tiếp — hiện trạng thái ngắn gọn của bước
    // AI lọc ảnh ngay trên UI để nhân viên đọc và báo lại khi cần debug, thay
    // vì chỉ im lặng không loại ảnh nào mà không rõ lý do (thiếu API key? lỗi
    // mạng? Gemini trả JSON không đọc được?).
    const aiStatus = data.debug?.irrelevantImagesStatus;
    const aiStatusText = {
      'no-api-key': 'AI lọc ảnh: chưa cấu hình GEMINI_API_KEY nên bỏ qua bước này.',
      'no-images': '',
    }[aiStatus] || (
      aiStatus && aiStatus.startsWith('ok(') ? (irrelevantSet.size ? 'AI đã tự bỏ chọn ' + irrelevantSet.size + ' ảnh có thể không liên quan (banner/icon/ảnh trống...).' : 'AI đã quét, không thấy ảnh nào cần loại.')
      : aiStatus ? 'AI lọc ảnh gặp lỗi (' + aiStatus + ') — đã giữ nguyên toàn bộ ảnh, tự kiểm tra tay.'
      : ''
    );
    $('images-status').textContent = images.length ? aiStatusText : 'Chưa tìm thấy ảnh sản phẩm trong dữ liệu trang.';
    // Site mới mà gallery không khớp pattern nào đang có thường chỉ ra 1-2
    // ảnh — in thẳng khối chứa ảnh thật (class/id + số lượng <img>) lên UI để
    // nhân viên copy gửi lại, thay vì phải tự mở DevTools xem mã nguồn trang.
    const diag = data.debug?.galleryDiag;
    const diagEl = $('gallery-diag');
    if (diag && Array.isArray(diag.candidateContainers) && diag.candidateContainers.length) {
      const lines = [
        'Chỉ thấy ' + images.length + ' ảnh — có thể site này dùng khung ảnh khác. Gửi dòng dưới đây cho người sửa code:',
        'Tổng <img> trên trang: ' + diag.totalImgOnPage,
        diag.knownRootMatches.length
          ? 'Pattern đã biết khớp: ' + diag.knownRootMatches.map(r => r.selector + ' (' + r.count + ')').join(', ')
          : 'Không pattern nào đang có khớp trang này.',
        'Khối nghi là gallery thật:',
        ...diag.candidateContainers.flatMap((c, i) => [
          '  ' + (i + 1) + '. ' + c.describe + ' — ' + c.imgCount + ' ảnh',
          ...printDiagTree(c.children, '     '),
        ]),
      ];
      diagEl.textContent = lines.join('\n');
      diagEl.hidden = false;
    } else {
      diagEl.hidden = true;
      diagEl.textContent = '';
    }
    $('draft-title').value = data.debug?.jsonLdProducts?.[0]?.name || data.debug?.pageTitle || '';
    $('draft-description').value = '';
    $('draft-panel').hidden = !images.length;
    const contentTab = dealViewTabs.find(tab => tab.dataset.dealView === 'content');
    if (contentTab) { contentTab.disabled = !images.length; contentTab.title = images.length ? '' : 'Chưa có ảnh sản phẩm để viết nội dung'; }
    if ($('view-count')) { $('view-count').textContent = images.length ? images.length + ' ảnh' : ''; $('view-count').hidden = !images.length; }
    $('create-draft').disabled = false;
    $('post-now').disabled = false;
    _dealPostItem = null;
    currentDownloads = [];
    const groups = [];
    const assigned = new Set();
    for (const color of (Array.isArray(data.debug?.colors) ? data.debug.colors : [])) {
      const sources = (Array.isArray(color.images) ? color.images : []).filter(src => {
        if (!images.includes(src) || assigned.has(src)) return false;
        assigned.add(src);
        return true;
      });
      if (!sources.length) continue;
      let label = typeof color.label === 'string' ? color.label.replace(/^Color:\s*/i, '').trim() : '';
      if (!label && groups.length === 0) {
        try { label = new URL(url).searchParams.get('swatchColor') || ''; } catch {}
      }
      groups.push({ label: label || 'Màu ban đầu', images: sources });
    }
    const remaining = images.filter(src => !assigned.has(src));
    if (remaining.length) groups.push({ label: groups.length ? 'Ảnh khác' : 'Ảnh sản phẩm', images: remaining });
    $('images').classList.toggle('has-color-groups', groups.length > 0);
    // Chỉ 1 nhóm không theo màu: tiêu đề + "Chọn màu này/Bỏ chọn" trùng với
    // thanh chọn tất cả phía trên nên ẩn đi.
    $('images').classList.toggle('single-group', groups.length === 1 && groups[0].label === 'Ảnh sản phẩm');
    if ($('images-title')) $('images-title').textContent = 'Hình ảnh sản phẩm';
    groups.forEach(group => {
      const section = document.createElement('section');
      section.className = 'deal-color-group';
      const header = document.createElement('div');
      header.className = 'deal-color-header';
      const heading = document.createElement('h3');
      heading.textContent = group.label + ' · ' + group.images.length + ' ảnh';
      header.append(heading);
      const grid = document.createElement('div');
      grid.className = 'product-images';
      for (const [text, checked] of [['Chọn màu này', true], ['Bỏ chọn', false]]) {
        const button = document.createElement('button');
        button.type = 'button';
        button.textContent = text;
        button.setAttribute('aria-label', text + ': ' + group.label);
        button.addEventListener('click', () => {
          grid.querySelectorAll('.draft-image').forEach(cb => { cb.checked = checked; });
          updateSelectedCount();
        });
        header.append(button);
      }
      section.append(header, grid);
      $('images').append(section);
      group.images.forEach(src => {
        const index = images.indexOf(src);
        const item = document.createElement('div');
        const link = document.createElement('a');
        link.href = src;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
        const img = document.createElement('img');
        img.src = src;
        img.alt = 'Ảnh sản phẩm ' + (index + 1);
        img.loading = 'lazy';
        img.addEventListener('error', () => {
          img.remove();
          link.classList.add('is-broken');
          link.innerHTML = '<svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m4 18 5-5 3 3 3.5-3.5L21 17"/></svg><span>Không tải được bản xem trước</span>';
        });
        link.append(img);
        link.setAttribute('aria-label', 'Mở ảnh ' + (index + 1) + ' trong tab mới');
        const download = document.createElement('button');
        download.type = 'button';
        download.className = 'dl-icon-btn';
        download.title = 'Tải ảnh ' + (index + 1);
        download.setAttribute('aria-label', 'Tải ảnh ' + (index + 1));
        download.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12"/><polyline points="7 11 12 16 17 11"/><path d="M4 19h16"/></svg>';
        const feedback = document.createElement('div');
        feedback.className = 'status';
        const runDownload = async () => {
          download.disabled = true;
          feedback.textContent = 'Đang tải ảnh lớn...';
          try {
            let blob = (await fetchImageBlob(src))
              || (await fetchImageBlob(BASE_URL + '/api/product-image?url=' + encodeURIComponent(src)));
            if (!blob) throw new Error('Không tải được ảnh');
            blob = await toSaveableBlob(blob);
            const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
              'image/avif': 'avif', 'image/gif': 'gif' }[blob.type] || 'img';
            const objectUrl = URL.createObjectURL(blob);
            const save = document.createElement('a');
            save.href = objectUrl;
            save.download = 'san-pham-' + (index + 1) + '.' + ext;
            document.body.append(save);
            save.click();
            save.remove();
            setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
            feedback.textContent = 'Đã gửi ảnh tới trình duyệt để lưu.';
          } catch {
            feedback.textContent = 'Không tải được dù đã thử qua server. Bấm vào ảnh, rồi chọn “Lưu hình ảnh thành…”.';
          } finally {
            download.disabled = false;
          }
        };
        download.addEventListener('click', runDownload);
        currentDownloads.push(runDownload);
        const choice = document.createElement('label');
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.className = 'draft-image';
        checkbox.value = src;
        const isAiExcluded = irrelevantSet.has(index);
        checkbox.checked = index < 30 && !isAiExcluded;
        checkbox.setAttribute('aria-label', 'Chọn ảnh ' + (index + 1));
        if (isAiExcluded) item.title = 'AI nhận diện đây có thể không phải ảnh thật sản phẩm (banner/icon/ảnh trống...) — đã tự bỏ chọn, bấm chọn lại nếu cần dùng.';
        choice.append(checkbox);
        item.className = 'deal-image';
        item.append(choice, link, download, feedback);
        grid.append(item);
      });
    });
    updateSelectedCount();

    if (data.debug) {
      $('debug').textContent = JSON.stringify(data.debug, null, 2);
    }

    if (data.screenshotFile && !$('shot').hidden) { // ô ảnh chụp đang ẩn thì khỏi tải ảnh
      const img = document.createElement('img');
      img.src = BASE_URL + '/api/get-deal-image?file=' + encodeURIComponent(data.screenshotFile);
      $('shot').append(img);
    }
    return true;
  } catch (e) {
    setStatus('');
    setError('❌ ' + e.message);
  } finally {
    setUrlProgress(false);
    loadDealHistory();
    btn.disabled = false;
    $('engines').disabled = false;
  }
}
$('images-select-all').addEventListener('change', (event) => {
  root.querySelectorAll('.draft-image').forEach(cb => { cb.checked = event.target.checked; });
  updateSelectedCount();
});
$('images-download-all').addEventListener('click', async () => {
  const allBtn = $('images-download-all');
  allBtn.disabled = true;
  for (const run of currentDownloads) await run();
  allBtn.disabled = false;
});

$('draft-library').href = BASE_URL + '/?page=drafts';
// Dùng chung cho cả 2 nút: "Lưu bản nháp" (chỉ lưu) và "Đăng bài" (lưu rồi mở
// luôn popup chọn kênh) — tránh lặp lại y nguyên phần validate/fetch/cập nhật
// trạng thái. Trả về item vừa lưu, hoặc null nếu validate/lưu thất bại (đã tự
// hiện lỗi vào draft-status).
async function saveDealDraft({ forPosting = false } = {}) {
  const images = [...root.querySelectorAll('.draft-image:checked')].map(el => el.value);
  const title = $('draft-title').value.trim();
  const description = $('draft-description').value.trim();
  if (!title || !description || !images.length || images.length > 30) {
    $('draft-status').textContent = 'Nhập tên sản phẩm, nội dung bài đăng và chọn từ 1 đến 30 ảnh.';
    return null;
  }
  $('create-draft').disabled = true;
  $('post-now').disabled = true;
  btn.disabled = true;
  $('draft-status').textContent = 'Đang tải ảnh và lưu bản nháp…';
  try {
    const response = await fetch(BASE_URL + '/api/product-drafts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, images, price: currentDeal?.price, description, url: $('url').value.trim() }),
    });
    let data;
    try { data = await response.json(); } catch {
      throw new Error('Server phản hồi không hợp lệ, có thể do quá thời gian chờ. Vui lòng thử lại.');
    }
    if (!response.ok) throw new Error(data.error || 'Không lưu được bản nháp');
    $('draft-status').textContent = 'Đã lưu bản nháp #' + data.item.id + ' với ' + data.item.images.length + ' ảnh trong Kho content. Chưa đăng bài.';
    $('draft-library').href = BASE_URL + '/?page=drafts&draft=' + encodeURIComponent(data.item.id);
    $('draft-library').hidden = forPosting;
    $('use-for-post').hidden = forPosting;
    // openContentModal() (Bản nháp) và useContent() đều đọc từ cache
    // _contentItems (chỉ được nạp khi mở trang Kho content) — nạp thẳng bản
    // nháp vừa tạo vào cache để 2 nút "Đăng bài"/"Dùng để đăng bài" dùng ngay
    // được dù chưa từng mở trang đó trong phiên này.
    if (typeof _contentItems !== 'undefined') {
      _contentItems = _contentItems.filter(c => c.id !== data.item.id);
      _contentItems.push(data.item);
    }
    $('use-for-post').onclick = async () => {
      // Đã chọn sẵn profile/nơi đăng ở 2 ô trên → chuyển luôn trước khi mở
      // bản nháp để đăng, giống hệt như tự bấm chọn trong khung chat.
      const chosenProfile = $('post-profile').value;
      const chosenTargets = _dealSelectedChannels.map(dealChannelToTargetVal).filter(Boolean);
      if (chosenProfile && typeof selectProfile === 'function') {
        selectProfile(chosenProfile);
        // selectProfile() tự set currentProfile bất đồng bộ (sau khi gọi API
        // /api/profile) — đợi nó cập nhật xong rồi mới dựng panel kênh, nếu
        // không panel sẽ dựng nhầm theo profile cũ.
        await waitFor(() => (typeof currentProfile !== 'undefined' && currentProfile === chosenProfile) || null, 4000, 100);
      }
      if (chosenProfile && chosenTargets.length) {
        try { await preselectDealChannels(chosenTargets); } catch (e) {
          console.error('[deal] Không tự chọn được kênh, bạn chọn tay ở tab Đăng bài nhé.', e);
        }
      }
      if (typeof useContent === 'function') useContent(data.item.id);
    };
    return data.item;
  } catch (error) {
    $('draft-status').textContent = error.message + ' Nếu mất kết nối, kiểm tra Kho content trước khi tạo lại để tránh trùng bài.';
    $('create-draft').disabled = false;
    $('post-now').disabled = false;
    return null;
  } finally { btn.disabled = false; }
}
$('create-draft').addEventListener('click', () => saveDealDraft());
// Bản nháp đã lưu qua nút "Đăng bài" — bấm lại "Đăng bài" khi nội dung/ảnh chưa
// đổi thì mở lại popup cho đúng bản nháp đó, không lưu trùng thêm bản mới.
let _dealPostItem = null;
const dealDraftSignature = () => JSON.stringify([
  $('draft-title').value.trim(), $('draft-description').value.trim(),
  [...root.querySelectorAll('.draft-image:checked')].map(el => el.value),
]);
$('post-now').addEventListener('click', async () => {
  const signature = dealDraftSignature();
  const reuse = _dealPostItem && _dealPostItem.signature === signature;
  const item = reuse ? _dealPostItem.item : await saveDealDraft({ forPosting: true });
  // Mở đúng popup chọn kênh/nơi đăng như ở trang Bản nháp (contentModal),
  // thay vì chuyển tab Đăng bài như nút "Dùng để đăng bài".
  if (!item) return;
  _dealPostItem = { item, signature };
  // Giữ nút "Đăng bài" bấm được để mở lại popup nếu lỡ đóng.
  $('post-now').disabled = false;
  try {
    if (typeof openContentModal !== 'function') throw new Error('Không có popup đăng bài');
    await openContentModal(item.id, true, dealPostPreset());
    $('draft-status').textContent = 'Đã lưu bản nháp #' + item.id + '. Chọn nơi đăng trong cửa sổ đăng bài; lỡ đóng thì bấm "Đăng bài" để mở lại.';
  } catch (error) {
    $('draft-status').textContent = 'Đã lưu bản nháp #' + item.id + ' nhưng chưa mở được cửa sổ đăng bài. Mở bản nháp để tiếp tục, không cần tạo lại.';
    $('draft-library').hidden = false;
    $('use-for-post').hidden = false;
  }
});

$('draft-library').addEventListener('click', async (event) => {
  if (typeof switchPage !== 'function') return;
  event.preventDefault();
  const id = Number(new URL(event.currentTarget.href).searchParams.get('draft'));
  await switchPage('drafts');
  if (Number.isSafeInteger(id) && id > 0) await openContentModal(id);
});

})();
