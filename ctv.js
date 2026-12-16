(() => {
  'use strict';
  // Keep requests inside this Xeko instance, including /b/<bot-id>/ deployments.
  const BASE_URL = window.location.pathname.replace(/\/[^/]*$/, '');
  const $ = id => document.getElementById(id);
  const sidebarMobile = window.matchMedia('(max-width: 768px)');
  function syncSidebar() {
    const open = $('xekoSidebar').classList.contains('open');
    const collapsed = document.body.classList.contains('xeko-sidebar-collapsed');
    const label = sidebarMobile.matches ? 'Đóng menu Xeko' : collapsed ? 'Mở rộng sidebar' : 'Thu gọn sidebar';
    $('xekoSidebarToggle').setAttribute('aria-expanded', String(sidebarMobile.matches ? open : !collapsed));
    $('xekoSidebarToggle').setAttribute('aria-label', label);
    $('xekoSidebarToggle').title = label;
    $('xekoSidebarToggle').querySelector('span').textContent = sidebarMobile.matches ? 'Đóng menu' : collapsed ? 'Mở rộng' : 'Thu gọn';
    $('xekoMenu').setAttribute('aria-expanded', String(open));
    $('xekoMenu').setAttribute('aria-label', open ? 'Đóng menu Xeko' : 'Mở menu Xeko');
  }
  const closeMenu = () => { const open = $('xekoSidebar').classList.contains('open'); $('xekoSidebar').classList.remove('open'); syncSidebar(); if (open && sidebarMobile.matches) $('xekoMenu').focus(); };
  $('xekoMenu').onclick = () => {
    $('xekoSidebar').classList.toggle('open'); syncSidebar();
  };
  $('xekoSidebarToggle').onclick = () => {
    if (sidebarMobile.matches) { closeMenu(); return; }
    const collapsed = document.body.classList.toggle('xeko-sidebar-collapsed');
    try { localStorage.setItem('xeko-sidebar-collapsed', String(collapsed)); } catch (_) {}
    syncSidebar();
  };
  for (const link of document.querySelectorAll('.xeko-nav-item, .xeko-logo')) {
    const label = link.textContent.trim(); link.title = label; link.setAttribute('aria-label', label);
  }
  try { document.body.classList.toggle('xeko-sidebar-collapsed', localStorage.getItem('xeko-sidebar-collapsed') === 'true'); } catch (_) {}
  sidebarMobile.addEventListener('change', () => { $('xekoSidebar').classList.remove('open'); syncSidebar(); });
  syncSidebar();
  document.addEventListener('keydown',e=>{if(e.key==='Escape'){closeMenu();}});
  const ACTIVE = ['analysis_queued','analyzing','uid_queued','resolving_uid','send_queued','sending'];
  const labels = { import_review:'Chờ duyệt danh sách',analysis_queued:'Chờ quét khách',analyzing:'Đang đánh giá',analysis_review:'Chờ duyệt kết quả',message_review:'Chờ duyệt tin nhắn',send_queued:'Chờ gửi',sending:'Đang gửi',completed:'Hoàn tất',cancelled:'Đã dừng',interrupted:'Bị gián đoạn',needs_attention:'Cần xử lý',skipped:'Đã bỏ qua',pending:'Chờ đánh giá',checking:'Đang đánh giá',qualified:'Đạt',review:'Cần kiểm tra',duplicate:'Đã liên hệ',sent:'Đã gửi',unconfirmed:'Chưa xác nhận gửi',done:'Hoàn tất',draft:'Bản cũ',failed:'Lỗi' };
  const defaultTemplate = $('template').value;
  Object.assign(labels, {uid_queued:'Chờ tìm UID',resolving_uid:'Đang tìm UID'});
  let selected = null, epoch = 0, timer = null, busy = false, uncertain = false, retries = 0;
  let picks = new Set(), accounts = [], campaigns = [], savedTemplates = [];
  let sendPicks = new Set(), bulkSending = false;
  let draftImages = [], readingImages = false;
  let prepareTimer = null;
  let myjoyLoading = false;
  let retryMyjoyLoading = false, retryBackendCampaignId = null;
  const imageSignature = images => JSON.stringify((images || []).map(image => [image.name, image.dataUrl]));
  function imageGallery(images, removable = false) {
    const gallery = element('div', undefined, 'attachment-grid');
    images.forEach((image, index) => {
      const card = element('figure', undefined, 'attachment-card'), img = element('img');
      img.src = image.dataUrl; img.alt = image.name;
      card.append(img, element('figcaption', image.name));
      if (removable) {
        const remove = element('button', 'Xóa ảnh', 'secondary'); remove.type = 'button';
        remove.disabled = busy || readingImages || uncertain || selected?.state !== 'message_review';
        remove.setAttribute('aria-label', `Xóa ảnh ${image.name}`);
        remove.onclick = () => { draftImages.splice(index, 1); $('confirmSend').checked = false; updateControls(); schedulePrepareMessages(); };
        card.append(remove);
      }
      gallery.append(card);
    });
    return gallery;
  }
  const show = (id, visible) => { $(id).hidden = !visible; };
  let viewedStep = 1;
  function viewStep(n) {
    viewedStep = n;
    for (let i=1;i<=3;i++) {
      show(`step${i}`,i===n);
      $(`nav${i}`).classList.toggle('viewing',i===n);
      $(`nav${i}`).setAttribute('aria-expanded',String(i===n));
    }
  }
  for(let n=1;n<=3;n++) {
    $(`nav${n}`).setAttribute('aria-controls',`step${n}`);
    $(`nav${n}`).onclick=e=>{e.preventDefault();viewStep(n);};
  }
  viewStep(1);
  const element = (tag, text, cls) => { const e = document.createElement(tag); if (text !== undefined) e.textContent = text; if (cls) e.className = cls; return e; };
  function renderAssessment(v, leadId) {
    if (v.provider === 'none') return element('p', 'Chế độ Chỉ gửi, không quét: không đọc caption/bio, không đánh giá nội dung. Đã lấy ID người nhận để gửi tin.', 'muted');
    if (['keywords','myjoy'].includes(v.provider)) return renderCaptionReview(v, leadId);
    const type = {personal:'Profile cá nhân',page:'Fanpage',group:'Group'}[v.type] || 'Chưa rõ loại';
    const seller = {yes:'Có',no:'Không'}[v.sellerUS] || 'Chưa rõ';
    const confidence = Number.isFinite(v.confidence) ? Math.round(v.confidence * 100) + '%' : 'Chưa đủ dữ liệu';
    const sections = [
      ['Đánh giá chung', type + ' - Bán sản phẩm có trên website Mỹ - ' + seller + ' - ' + confidence],
      ['Tên Facebook', v.name || 'Chưa đọc được tên Facebook'],
      ['Bio ở profile', v.bio || 'Chưa có dữ liệu bio'],
      ['Các thương hiệu có trên bài viết bán hàng', Array.isArray(v.brands) && v.brands.length ? v.brands.join(', ') : 'Chưa xác định được thương hiệu'],
      ['Phân tích cụ thể caption', v.captionAnalysis || v.reason || 'Chưa có phân tích caption'],
    ];
    if (v.selfDeclaredGender) { const g=v.selfDeclaredGender; sections.push(['Giới tính tự khai', [g.status === 'self_declared' ? g.value : 'Chưa xác định', g.reason, g.evidence, 'Nguồn: '+g.sourceUrl, 'Đọc lúc: '+new Date(g.checkedAt).toLocaleString('vi-VN')].filter(Boolean).join('\n')]); }
    if (v.wholesaleRecruitment) sections.push(['Dấu hiệu nguồn sỉ / tuyển mạng lưới bán hàng', [v.wholesaleRecruitment.reason, ...(v.wholesaleRecruitment.evidence || []).map(q => '“'+q+'”')].join('\n')]);
    const list = element('ol', undefined, 'assessment-sections');
    for (const [label, value] of sections) {
      const item = element('li');
      item.append(element('strong', label + ': '), element('span', value));
      list.append(item);
    }
    return list;
  }
  function renderCaptionReview(v, leadId) {
    const container = element('div', undefined, 'caption-review');
    const seller = {yes:'Có',no:'Không'}[v.sellerUS] || 'Chưa đủ bằng chứng';
    container.append(element('p', v.provider === 'myjoy' ? `MyJoy · ${v.model} · Chỉ bio/caption · Nguồn hàng Mỹ: ${seller}` : 'Quét từ khóa trên máy · Không AI · Không xác minh nguồn hàng Mỹ', 'muted'));
    container.append(element('p', v.reason));
    const rows = [{text: v.bioReview?.text || v.bio || '', spans: v.bioReview?.spans || [], bio: true}, ...(v.captionReviews || [])];
    rows.forEach((row, index) => {
      const section = element('section');
      section.append(element('strong', row.bio ? 'Bio' : 'Caption ' + index));
      const content = element('p', undefined, 'caption-source');
      let cursor = 0;
      for (const span of row.spans || []) {
        if (!Number.isInteger(span.start) || !Number.isInteger(span.end) || span.start < cursor || span.end > row.text.length || span.end <= span.start) continue;
        content.append(element('span', row.text.slice(cursor, span.start)));
        const mark = element('mark', row.text.slice(span.start, span.end), 'keyword-' + (['brand','retailer','sales','context','recruitment'].includes(span.kind) ? span.kind : 'context'));
        mark.title = (span.certainty === 'possible' ? 'Có thể là: ' : '') + span.label;
        content.append(mark); cursor = span.end;
      }
      content.append(element('span', row.text.slice(cursor) || (!row.text ? 'Chưa đọc được' : '')));
      section.append(content);
      if (v.provider === 'keywords' && leadId && !row.bio && row.text) section.append(captionBrandEditor(content, row.text, leadId));
      const names = [...new Set((row.spans || []).map(s => (s.certainty === 'possible' ? 'Có thể là: ' : '') + s.label))];
      if (names.length) section.append(element('small', names.join(' · ')));
      container.append(section);
    });
    container.append(element('p', 'Brand: vàng · Nhà bán lẻ: xanh dương · Bán hàng: xanh lá · Ngữ cảnh/tuyển CTV: tím. Ngày và link từng bài chưa được thu thập trong bản thử này.', 'muted'));
    return container;
  }
  function captionBrandEditor(content, text, leadId) {
    const box = element('div', undefined, 'caption-brand-editor');
    const open = element('button', '＋ Thêm brand từ chữ đã chọn', 'secondary'); open.type = 'button';
    const form = element('form'); form.hidden = true;
    const aliasLabel = element('label', 'Chữ trong caption');
    const alias = element('input'); alias.maxLength = 80; alias.required = true; aliasLabel.append(alias);
    const nameLabel = element('label', 'Tên brand chuẩn (ví dụ: Hermès)');
    const name = element('input'); name.maxLength = 80; name.required = true; nameLabel.append(name);
    const save = element('button', 'Lưu & highlight'); save.type = 'submit';
    const cancel = element('button', 'Hủy', 'secondary'); cancel.type = 'button';
    const status = element('p', '', 'muted'); status.setAttribute('aria-live', 'polite');
    form.append(aliasLabel, nameLabel, element('p','Áp dụng cho caption đã lưu trong chiến dịch này và các lần quét sau của tài khoản Facebook này.','muted'), save, cancel, status);
    let chosen = '';
    const remember = () => {
      const selection = window.getSelection();
      if (selection && content.contains(selection.anchorNode) && content.contains(selection.focusNode)) chosen = selection.toString().trim();
    };
    content.onmouseup = content.onkeyup = remember;
    open.onclick = () => {
      remember(); form.hidden = false; alias.value = chosen; name.value = chosen; status.textContent = '';
      (chosen ? name : alias).focus();
    };
    cancel.onclick = () => { form.hidden = true; open.focus(); };
    form.onsubmit = async event => {
      event.preventDefault();
      if (busy || uncertain || !selected || ACTIVE.includes(selected.state)) { status.textContent = 'Hãy chờ chiến dịch dừng và kết nối ổn định.'; return; }
      if (!alias.value.trim() || !text.normalize('NFC').includes(alias.value.trim().normalize('NFC'))) { status.textContent = 'Chữ cần thêm phải có nguyên văn trong caption này.'; return; }
      const campaignId = selected.id, version = epoch;
      save.disabled = cancel.disabled = true; busy = true; updateControls(); status.textContent = 'Đang lưu…';
      try {
        const updated = await api('/api/ctv/campaigns/' + campaignId + '/add-brand','POST',{leadId,alias:alias.value.trim(),name:name.value.trim()});
        if (epoch !== version || selected?.id !== campaignId) return;
        render(updated);
        for (const l of updated.leads) openAssessmentDetails.add(l.id);
        document.querySelectorAll('.assessment-details').forEach(details => { details.open = true; });
        notice('Đã lưu brand và cập nhật highlight. Không quét Facebook, không gọi AI.');
      } catch (error) { status.textContent = error.message + ' Bạn có thể thử lưu lại; biến thể trùng sẽ không bị thêm lần nữa.'; }
      finally { busy = false; save.disabled = cancel.disabled = false; updateControls(); }
    };
    box.append(open, form); return box;
  }
  function renderAssessmentPreview(v, leadId, lead) {
    const preview = element('div');
    const seller = {yes:'Có',no:'Không'}[v.sellerUS] || 'Chưa đủ dữ liệu';
    preview.append(element('p', v.provider === 'none' ? 'Chỉ gửi, không quét nội dung' : ['keywords','myjoy'].includes(v.provider) ? v.suggestion || 'Quét caption — cần kiểm tra' : 'Seller bán sản phẩm trên website Mỹ: ' + seller, 'seller-verdict'));
    if (v.wholesaleRecruitment?.excluded) preview.append(element('p','Đã loại: tuyển CTV / đại lý / người nhận hàng bán lại','warning'));
    const details = element('details', undefined, 'assessment-details');
    details.open = openAssessmentDetails.has(leadId);
    details.ontoggle = () => { if (details.open) openAssessmentDetails.add(leadId); else openAssessmentDetails.delete(leadId); };
    const summary = element('summary');
    summary.append(element('span', 'Xem chi tiết', 'expand-label'), element('span', 'Thu gọn', 'collapse-label'));
    details.append(summary, renderAssessment(v, leadId));
    if (lead) details.append(renderScanLog(lead));
    preview.append(details);
    return preview;
  }
  function renderActivityLog(lead, field, label, openSet) {
    const log = element('div', undefined, 'scan-log');
    const entries = lead[field] || [], latest = entries.at(-1);
    if (!latest) return log;
    const details = element('details');
    details.open = openSet.has(lead.id);
    details.ontoggle = () => { if (details.open) openSet.add(lead.id); else openSet.delete(lead.id); };
    details.append(element('summary', `${label} (${entries.length})`));
    const list = element('ol');
    for (const entry of entries) list.append(element('li', `${Math.round(entry.elapsedMs / 1000)}s · ${entry.message}`));
    details.append(list); log.append(details);
    return log;
  }
  function renderScanLog(lead) { return renderActivityLog(lead, 'scanLog', 'Nhật ký quét', openScanLogs); }
  function renderSendLog(lead) { return renderActivityLog(lead, 'sendLog', 'Nhật ký gửi', openSendLogs); }
  const openAssessmentDetails = new Set();
  const openScanLogs = new Set();
  const openSendLogs = new Set();
  const openSendMessages = new Set();
  function renderSendMessage(lead, c) {
    const m = c.messagePreview?.messages.find(m => m.leadId === lead.id);
    if (!m) return null;
    const details = element('details', undefined, 'send-message');
    details.open = openSendMessages.has(lead.id);
    details.ontoggle = () => { if (details.open) openSendMessages.add(lead.id); else openSendMessages.delete(lead.id); };
    details.append(element('summary', 'Xem tin nhắn đã soạn'));
    if (c.messagePreview.images?.length) details.append(element('p', `Ảnh đính kèm (${c.messagePreview.images.length} ảnh)`, 'muted'));
    details.append(element('p', m.message));
    return details;
  }
  function selectionExplanation(l) {
    const v = l.assessment;
    if (!v?.eligible && ['page','group'].includes(v?.type)) return v.type === 'page'
      ? 'Không thể chọn: đây là Fanpage. Chiến dịch hiện chỉ cho chọn profile cá nhân, dù AI xác định có bán sản phẩm trên website Mỹ.'
      : 'Không thể chọn: đây là Group. Chiến dịch hiện chỉ cho chọn profile cá nhân.';
    return l.selectionBlockedReason || l.blockedReason || v?.gateReason || 'Hồ sơ chưa đủ điều kiện để chọn.';
  }
  const urlsFrom = text => text.match(/https?:\/\/[^\s,"'<>]+/gi) || [];
  const canPick = l => l.state !== 'skipped' && (l.assessment?.criteriaVersion === 'us-website-products-v2' || l.assessment?.provider === 'none') && !(l.selectionBlockedReason ?? l.blockedReason);
  const canRetry = c => c?.workflowVersion === 2 && c.approvals?.import && c.leads.some(l => l.state !== 'skipped') && !c.approvals.send && ['analysis_review','message_review','interrupted','needs_attention'].includes(c.state);
  const canBulkSend = l => l.retryAvailable && !l.retryNeedsConfirmation;
  const accountName = key => accounts.find(a => a.key === key)?.name || key;
  function notice(message = '', error = false) { $('notice').textContent = message; $('notice').className = 'notice' + (error ? ' error' : ''); show('notice', !!message); }
  async function api(url, method = 'GET', body) {
    const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 20000);
    try {
      const response = await fetch(BASE_URL + url, { method, signal: controller.signal, headers: { 'Content-Type':'application/json' }, ...(body !== undefined ? { body:JSON.stringify(body) } : {}) });
      const data = await response.json().catch(() => null);
      if (!response.ok || !data) { const e = new Error(data?.error || `Không tải được dữ liệu (HTTP ${response.status})`); e.status = response.status; throw e; }
      return data;
    } finally { clearTimeout(timeout); }
  }
  function badge(text, style = '') { return element('span', text, `badge ${style}`); }
  function stats(id, values) { $(id).replaceChildren(...values.map(([label, count, cls]) => { const s = element('div',undefined,`stat ${cls || ''}`);s.append(element('strong',String(count)),element('span',label));return s;})); }
  let customersSnapshot = null;
  function sendOutcome(record) { if (record.sent) return 'success'; if (record.error) return 'fail'; return null; }
  function sendDayOf(record) { return record.sent ? (record.sentAt || '').slice(0, 10) : (record.updatedAt || '').slice(0, 10); }
  function renderSendDashSummary() {
    const c = customersSnapshot;
    const attempts = c ? c.filter(r => sendOutcome(r)) : null;
    const today = new Date().toISOString().slice(0, 10);
    const todayAttempts = attempts ? attempts.filter(r => sendDayOf(r) === today) : null;
    stats('sendDashSummary', [
      ['Hôm nay', todayAttempts ? todayAttempts.length : '—'],
      ['Thành công', todayAttempts ? todayAttempts.filter(r => r.sent).length : '—', 'good'],
      ['Thất bại', todayAttempts ? todayAttempts.filter(r => !r.sent).length : '—', 'warn'],
      ['Tổng cộng tất cả', attempts ? attempts.length : '—'],
    ]);
  }
  function renderSendStatByAccount() {
    const el = $('sendStatByAccount');
    if (!el) return;
    el.replaceChildren();
    const c = customersSnapshot;
    if (!c) { el.append(element('div', 'Đang tải…', 'muted')); return; }
    const byProfile = {};
    for (const r of c) {
      const outcome = sendOutcome(r);
      if (!outcome) continue;
      byProfile[r.profile] ||= { total: 0, success: 0, fail: 0 };
      byProfile[r.profile].total++;
      byProfile[r.profile][outcome]++;
    }
    const rows = Object.entries(byProfile).sort((a, b) => b[1].total - a[1].total);
    if (!rows.length) { el.append(element('div', 'Chưa có dữ liệu', 'muted')); return; }
    for (const [profile, s] of rows) {
      const row = element('div', undefined, 'send-account-row');
      const head = element('div', undefined, 'send-account-row-head');
      const nums = element('span', undefined, 'send-account-nums');
      nums.append(element('strong', String(s.total)), element('span', `✓${s.success}`, 'ok'), element('span', `✗${s.fail}`, 'bad'));
      head.append(element('span', accountName(profile)), nums);
      row.append(head);
      el.append(row);
    }
  }
  let _sendChartType = 'bar', _sendDashChart = null;
  function setSendChartType(type) {
    _sendChartType = type;
    $('sendChartTypeBar')?.classList.toggle('active', type === 'bar');
    $('sendChartTypeLine')?.classList.toggle('active', type === 'line');
    loadSendDashChart();
  }
  function sendChartDaysPreset() {
    const days = $('sendChartDays')?.value;
    if (!days) return;
    const to = new Date(), from = new Date();
    from.setDate(from.getDate() - (Number(days) - 1));
    const fmt = d => d.toISOString().slice(0, 10);
    $('sendChartFrom').value = fmt(from);
    $('sendChartTo').value = fmt(to);
    loadSendDashChart();
  }
  function loadSendDashChart() {
    const canvas = $('sendDashChart');
    if (!canvas || typeof Chart === 'undefined') return;
    const c = customersSnapshot || [];
    const fromEl = $('sendChartFrom'), toEl = $('sendChartTo');
    let from = fromEl?.value, to = toEl?.value;
    if (!from || !to) {
      const days = $('sendChartDays')?.value || 7;
      const toD = new Date(), fromD = new Date();
      fromD.setDate(fromD.getDate() - (Number(days) - 1));
      from = fromD.toISOString().slice(0, 10); to = toD.toISOString().slice(0, 10);
      if (fromEl) fromEl.value = from; if (toEl) toEl.value = to;
    }
    const dateSet = new Set();
    const cursor = new Date(from + 'T00:00:00Z'), stop = new Date(to + 'T00:00:00Z');
    while (cursor <= stop) { dateSet.add(cursor.toISOString().slice(0, 10)); cursor.setUTCDate(cursor.getUTCDate() + 1); }
    const byOutcomeDay = { success: {}, fail: {} };
    const outcomeTotal = { success: 0, fail: 0 };
    for (const r of c) {
      const outcome = sendOutcome(r);
      if (!outcome) continue;
      const day = sendDayOf(r);
      if (!day || day < from || day > to) continue;
      byOutcomeDay[outcome][day] = (byOutcomeDay[outcome][day] || 0) + 1;
      outcomeTotal[outcome]++;
    }
    const totalEl = $('sendChartTotal');
    if (totalEl) totalEl.textContent = `Tổng: ${outcomeTotal.success + outcomeTotal.fail} · ${outcomeTotal.success} thành công · ${outcomeTotal.fail} thất bại`;
    const dates = [...dateSet].sort();
    const outcomeStyle = { success: { label: 'Thành công', color: '#34d399' }, fail: { label: 'Thất bại', color: '#f87171' } };
    const datasets = ['success', 'fail'].map(outcome => ({
      label: outcomeStyle[outcome].label,
      data: dates.map(d => byOutcomeDay[outcome][d] || 0),
      backgroundColor: outcomeStyle[outcome].color + (_sendChartType === 'bar' ? 'cc' : '22'),
      borderColor: outcomeStyle[outcome].color,
      borderWidth: _sendChartType === 'line' ? 2 : 0,
      pointRadius: _sendChartType === 'line' ? 3 : 0,
      fill: _sendChartType === 'line',
      tension: 0.3,
    }));
    if (_sendDashChart) { _sendDashChart.destroy(); _sendDashChart = null; }
    _sendDashChart = new Chart(canvas, {
      type: _sendChartType === 'line' ? 'line' : 'bar',
      data: { labels: dates.map(d => d.slice(5)), datasets },
      options: {
        responsive: true, maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { position: 'bottom', labels: { boxWidth: 12, padding: 12, font: { size: 12 } } },
          tooltip: { callbacks: { title: t => dates[t[0].dataIndex] } },
        },
        scales: {
          x: { stacked: _sendChartType === 'bar', grid: { display: false }, ticks: { font: { size: 11 } } },
          y: { stacked: _sendChartType === 'bar', beginAtZero: true, ticks: { stepSize: 1, font: { size: 11 } }, grid: { color: '#f3f4f6' } },
        },
      },
    });
  }
  function link(url, name) { const a = element('a',name || url); a.href=url; a.target='_blank';a.rel='noopener noreferrer';return a; }
  function customerLabel(value) {
    try {
      const url = new URL(value);
      return url.pathname === '/profile.php' ? url.searchParams.get('id') || 'profile.php' : url.pathname.replace(/^\/+|\/+$/g, '') || value;
    } catch { return value; }
  }
  function approvalText(a, fallback) { return a ? `Đã duyệt lúc ${new Date(a.at).toLocaleString('vi-VN')}` : fallback; }
  function sendCategory(lead) {
    if (lead.state === 'sent') return 'sent';
    if (lead.state === 'duplicate') return 'duplicate';
    if (['unconfirmed','review','failed'].includes(lead.state) || lead.error) return 'attention';
    return 'pending';
  }
  function matchesSend(lead) {
    const query = $('sendSearch').value.trim().toLocaleLowerCase('vi'), filter = $('sendFilter').value;
    return (filter === 'all' || sendCategory(lead) === filter)
      && [lead.assessment?.name,lead.url,lead.assessment?.recipientId].join(' ').toLocaleLowerCase('vi').includes(query);
  }
  function cleanDiagnostic(value) {
    return String(value || '').replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '').trim();
  }
  function sendIssue(lead) {
    const raw = cleanDiagnostic(lead.error);
    if (lead.state === 'unconfirmed') return 'Chưa xác nhận được tin đã gửi. Mở Messenger kiểm tra trước khi thực hiện thêm thao tác.';
    if (/timeout|locator\.waitFor/i.test(raw)) return 'Không mở được ô soạn tin trong thời gian chờ. Kiểm tra hội thoại và trạng thái đăng nhập Facebook.';
    if (/checkpoint|đăng nhập|login|challenge/i.test(raw)) return 'Tài khoản cần đăng nhập hoặc xác minh. Hãy xử lý trong Quản lý tài khoản.';
    if (/hội thoại khác|người nhận|recipient|UID/i.test(raw)) return 'Chưa xác minh được đúng người nhận. Kiểm tra lại hồ sơ và UID trước khi gửi.';
    if (/closed|đã đóng|disconnected/i.test(raw)) return 'Kết nối trình duyệt đã đóng. Kiểm tra tài khoản Facebook và hội thoại.';
    return 'Lượt gửi đã dừng ở khách này. Mở Messenger để kiểm tra; thông tin kỹ thuật nằm bên dưới.';
  }
  const openSendDetails = new Set();
  function retryRequestId() {
    if (window.crypto.randomUUID) return window.crypto.randomUUID();
    const bytes=window.crypto.getRandomValues(new Uint8Array(16));bytes[6]=(bytes[6]&15)|64;bytes[8]=(bytes[8]&63)|128;
    const hex=[...bytes].map(b=>b.toString(16).padStart(2,'0')).join('');
    return `${hex.slice(0,8)}-${hex.slice(8,12)}-${hex.slice(12,16)}-${hex.slice(16,20)}-${hex.slice(20)}`;
  }
  function renderSendRows(c) {
    const approved = c.approvals?.analysis?.leadIds || [];
    const leads = c.leads.filter(l => approved.includes(l.id));
    const matches = leads.filter(matchesSend);
    $('sendListCount').textContent = `Hiển thị ${matches.length}/${leads.length} khách`;
    $('sendRows').replaceChildren(...matches.map(l => {
      const category = sendCategory(l), row = element('article',undefined,`send-row send-${category}`);
      const info = element('div',undefined,'send-customer'), name = l.assessment?.name || customerLabel(l.url);
      const avatar = element('span',name.trim().slice(0,1).toUpperCase(),'send-avatar'); avatar.setAttribute('aria-hidden','true');
      const heading = element('div',undefined,'send-row-heading'), identity = element('div',undefined,'send-identity');
      identity.append(link(l.url,name),element('small',l.assessment?.recipientId ? `UID ${l.assessment.recipientId}` : customerLabel(l.url)));
      heading.append(avatar,identity);
      const state = l.state === 'unconfirmed' ? (l.commentedAt ? 'Chưa xác nhận tin & đã cmt' : 'Chưa xác nhận') : category === 'attention' ? 'Cần kiểm tra' : category === 'duplicate' ? 'Đã liên hệ trước' : l.state === 'sending' ? 'Đang gửi' : category === 'sent' ? (l.commentedAt ? 'Đã gửi mess & cmt' : 'Đã gửi mess') : c.cancelled || c.state === 'needs_attention' ? 'Chưa gửi' : 'Chờ gửi';
      heading.append(badge(state,category === 'attention' ? 'warn' : category === 'sent' ? 'good' : ''));
      info.append(heading);
      if (category === 'attention') info.append(element('p',sendIssue(l),'send-explanation'));
      if (l.commentError) info.append(element('p',`Chưa bình luận được trên hồ sơ: ${l.commentError}`,'send-explanation'));
      if (l.state === 'unconfirmed' && !l.commentedAt && !l.commentError) info.append(element('p','Chưa thử bình luận nhắc khách cho lượt này. Nếu đã thấy tin trong Messenger, chọn xác nhận đã gửi bên dưới để thử lại.','send-explanation'));
      if (category === 'duplicate') info.append(element('p','Đã có lần liên hệ trước; lượt này không gửi lại.','send-explanation'));
      const sendMessage = renderSendMessage(l, c);
      if (sendMessage) info.append(sendMessage);
      const actions = element('div',undefined,'send-row-actions');
      if (/^\d+$/.test(l.assessment?.recipientId || '')) actions.append(link(`https://www.facebook.com/messages/t/${l.assessment.recipientId}`,'Mở Messenger ↗'));
      actions.append(link(l.url,'Xem hồ sơ ↗')); heading.append(actions);
      {
        const retryRow = element('div',undefined,'send-retry-row');
        if (l.retryAvailable) {
          let profilePicker = null;
          if (accounts.length > 1) {
            profilePicker = element('select',undefined,'retry-profile');
            profilePicker.setAttribute('aria-label','Tài khoản Facebook để gửi lại');
            if (!accounts.some(a => a.key === c.profile)) { const current = element('option',accountName(c.profile)); current.value = c.profile; profilePicker.append(current); }
            for (const a of accounts) { const option = element('option',a.name || a.key); option.value = a.key; profilePicker.append(option); }
            profilePicker.value = c.profile;
          }
          const retry = element('button',category === 'attention' ? '↻ Thử gửi lại' : 'Gửi khách này','secondary retry-send');
          retry.type='button';retry.dataset.retryLead=l.id;retry.disabled=busy || uncertain || ACTIVE.includes(c.state);
          if (profilePicker) profilePicker.disabled = retry.disabled;
          retry.onclick=()=>{
            if(retry.disabled || selected?.id!==c.id)return;
            if(l.retryNeedsConfirmation && !window.confirm('Bạn đã kiểm tra Messenger và xác nhận khách chưa nhận bất kỳ ảnh hay tin nhắn nào của lượt gửi này? Thử lại sẽ gửi toàn bộ ảnh và nội dung đã duyệt.'))return;
            const profile = profilePicker?.value;
            action('retry-send',{leadId:l.id,previewToken:c.messagePreview.token,requestId:retryRequestId(),confirmedNotReceived:!!l.retryNeedsConfirmation,...(profile && profile !== c.profile ? {profile} : {})});
          };
          if (profilePicker) retryRow.append(profilePicker);
          retryRow.append(retry);
        }
        // Đánh dấu thủ công không đụng tới browser automation của lead khác đang
        // chạy trong cùng chiến dịch, nên không cần chờ chiến dịch dừng hẳn
        // (khác retry-send, vốn phải chờ vì sẽ mở lại trình duyệt để gửi).
        if (['unconfirmed','review','failed','pending','qualified'].includes(l.state)) {
          const statusPicker = element('select',undefined,'mark-status');
          statusPicker.setAttribute('aria-label',`Chọn trạng thái sau khi tự kiểm tra cho ${name}`);
          statusPicker.disabled = busy || uncertain;
          const placeholder = element('option','Đổi trạng thái…'); placeholder.value=''; statusPicker.append(placeholder);
          const sentOption = element('option','✓ Đã gửi'); sentOption.value='sent'; statusPicker.append(sentOption);
          const notSentOption = element('option','✗ Chưa gửi'); notSentOption.value='failed'; statusPicker.append(notSentOption);
          const duplicateOption = element('option','Đã nhắn tin trước đó'); duplicateOption.value='duplicate'; statusPicker.append(duplicateOption);
          const blockedOption = element('option','Bị block/lỗi'); blockedOption.value='blocked'; statusPicker.append(blockedOption);
          const confirmText = {
            sent: 'Xác nhận bạn đã tự kiểm tra Messenger và thấy tin nhắn (và ảnh nếu có) đã gửi tới khách này?',
            failed: 'Xác nhận bạn đã tự kiểm tra Messenger và thấy tin nhắn (và ảnh nếu có) CHƯA gửi tới khách này? Khách sẽ chuyển về trạng thái cần kiểm tra để có thể thử gửi lại.',
            duplicate: 'Xác nhận khách này đã được nhắn tin từ trước (trùng lặp), không gửi lại lần này? Khách sẽ chuyển về trạng thái cần kiểm tra để có thể thử gửi lại.',
            blocked: 'Xác nhận việc gửi bị chặn hoặc gặp lỗi (ví dụ tài khoản bị hạn chế)? Khách sẽ chuyển về trạng thái cần kiểm tra để có thể thử gửi lại.',
          };
          const notSentReasons = {
            duplicate: 'Khách đã được nhắn tin từ trước (trùng lặp).',
            blocked: 'Tài khoản bị chặn gửi tin nhắn hoặc gặp lỗi khi gửi.',
          };
          statusPicker.onchange=()=>{
            const value = statusPicker.value; statusPicker.value='';
            if(!value || statusPicker.disabled || selected?.id!==c.id)return;
            if(!window.confirm(confirmText[value]))return;
            action('mark-sent',{leadId:l.id,state:value==='sent'?'sent':'failed',reason:notSentReasons[value]});
          };
          retryRow.append(statusPicker);
        }
        if (retryRow.childElementCount) heading.append(retryRow);
      }
      info.append(renderSendLog(l));
      if (l.error) {
        const details = element('details',undefined,'send-diagnostic');
        const key = `${c.id}:${l.id}`;
        details.open = openSendDetails.has(key);
        details.ontoggle = () => { if (!details.isConnected) return; if(details.open)openSendDetails.add(key);else openSendDetails.delete(key); };
        details.append(element('summary','Chi tiết kỹ thuật'),element('pre',cleanDiagnostic(l.error)));
        info.append(details);
      }
      if (canBulkSend(l)) {
        row.classList.add('has-pick');
        const pick = element('input'); pick.type = 'checkbox'; pick.className = 'send-pick'; pick.value = l.id;
        pick.checked = sendPicks.has(l.id);
        pick.setAttribute('aria-label', `Chọn ${name} để gửi hàng loạt`);
        pick.onchange = () => { if (pick.checked) sendPicks.add(l.id); else sendPicks.delete(l.id); updateControls(); };
        row.append(pick);
      }
      row.append(info); return row;
    }));
    if (!matches.length) $('sendRows').append(element('p','Không có khách phù hợp với bộ lọc.','send-empty'));
  }
  function renderSendSummary(c, leads) {
    const active = ['send_queued','sending'].includes(c.state), attention = leads.filter(l=>sendCategory(l)==='attention').length;
    const sent = leads.filter(l=>l.state==='sent').length, pending = leads.filter(l=>sendCategory(l)==='pending').length;
    show('sendCampaignDiagnostic',!!c.error && !leads.some(l=>cleanDiagnostic(l.error)===cleanDiagnostic(c.error)));
    $('sendCampaignError').textContent = cleanDiagnostic(c.error);
    stats('sendStats',[['Đã gửi',sent,'good'],[active?'Chờ / đang gửi':'Chưa gửi',pending],['Cần kiểm tra',attention,attention?'warn':''],['Tổng đã duyệt',leads.length]]);
    $('sendNote').textContent = 'Bạn có thể thử lại từng khách. Với lượt chưa rõ kết quả, hãy kiểm tra Messenger trước để tránh gửi trùng. Nội dung đã duyệt được lưu bên dưới.';
    renderSendRows(c);
  }
  function updateControls() {
    const c = selected, unlocked = !busy && !uncertain, modern = c?.workflowVersion === 2;
    for(const button of $('sendRows').querySelectorAll('button[data-retry-lead]'))button.disabled=!unlocked || ACTIVE.includes(c?.state);
    for(const select of $('sendRows').querySelectorAll('select.mark-status'))select.disabled=!unlocked;
    const sendEligible = (c?.approvals?.analysis?.leadIds ? c.leads.filter(l => c.approvals.analysis.leadIds.includes(l.id) && canBulkSend(l) && matchesSend(l)) : []);
    for (const box of $('sendRows').querySelectorAll('.send-pick')) box.disabled = !unlocked || bulkSending || ACTIVE.includes(c?.state);
    $('selectAllSend').checked = sendEligible.length > 0 && sendEligible.every(l => sendPicks.has(l.id));
    $('selectAllSend').indeterminate = sendEligible.some(l => sendPicks.has(l.id)) && !$('selectAllSend').checked;
    $('selectAllSend').disabled = !unlocked || bulkSending || ACTIVE.includes(c?.state) || !sendEligible.length;
    $('sendSelectionCount').textContent = `${sendPicks.size} khách được chọn`;
    $('sendSelectedButton').textContent = `Gửi đã chọn${sendPicks.size ? ' (' + sendPicks.size + ')' : ''}`;
    $('sendSelectedButton').disabled = !unlocked || bulkSending || ACTIVE.includes(c?.state) || !sendPicks.size;
    const myjoyActive = $('assessmentMode').value === 'myjoy';
    for (const id of ['campaignName','profile','assessmentMode','myjoyBackend','urls','file','testMode']) $(id).disabled = !!c || busy;
    $('myjoySettings').hidden = !myjoyActive;
    $('myjoyConnect').disabled = !!c || busy || myjoyLoading || !myjoyActive;
    $('myjoyBackend').disabled ||= myjoyLoading || !myjoyActive;
    $('importButton').disabled = !!c || busy || !accounts.length || ($('assessmentMode').value === 'myjoy' && (myjoyLoading || !$('myjoyBackend').value));
    $('newCampaign').disabled = busy;
    $('refresh').disabled = !c || busy;
    $('retryAnalysis').disabled = !unlocked || !canRetry(c);
    $('retryMyjoyBackend').disabled = !unlocked || retryMyjoyLoading;
    $('resolveUids').disabled = !unlocked || !modern || !['analysis_review','message_review'].includes(c.state) || !!c.approvals.send;
    $('approveImport').disabled = !unlocked || !modern || c.state !== 'import_review' || !c.leads.length;
    $('cancelImport').disabled = !unlocked;
    $('selectAll').disabled = !unlocked || !modern || c.state !== 'analysis_review';
    const eligible = c?.leads.filter(l => canPick(l) && matchesAnalysis(l)) || [];
    $('selectAll').checked = eligible.length > 0 && eligible.every(l => picks.has(l.id));
    $('selectAll').indeterminate = c?.state === 'analysis_review' && eligible.some(l => picks.has(l.id)) && !$('selectAll').checked;
    $('selectAll').disabled ||= !eligible.length;
    $('selectionCount').textContent = `${picks.size} khách được chọn`;
    $('approveAnalysis').textContent = `Duyệt ${picks.size} khách & sang bước 3 →`;
    $('approveAnalysis').disabled = !unlocked || !modern || c.state !== 'analysis_review' || !picks.size;
    for (const box of $('analysisRows').querySelectorAll('input')) box.disabled = !unlocked || !modern || c.state !== 'analysis_review' || !eligible.some(l => l.id === box.value);
    for (const button of $('analysisRows').querySelectorAll('button')) button.disabled = !unlocked || !modern || c.state !== 'analysis_review';
    const editing = modern && c.state === 'message_review';
    $('template').disabled = !editing || !unlocked;
    $('messageImages').disabled = !editing || !unlocked || readingImages;
    $('addMessageImages').disabled = $('messageImages').disabled;
    $('imagePreviews').replaceChildren(imageGallery(draftImages, true));
    $('prepareMessages').disabled = !editing || !unlocked || readingImages || !$('template').value.trim();
    $('reviewSelection').disabled = !editing || !unlocked;
    const fresh = editing && !readingImages && c.messagePreview && $('template').value.trim() === c.template && imageSignature(draftImages) === imageSignature(c.messagePreview.images);
    $('confirmSend').disabled = !fresh || !unlocked;
    $('sendButton').disabled = !fresh || !unlocked || !$('confirmSend').checked;
    $('sendButton').textContent = `Duyệt & gửi ${c?.messagePreview?.messages.length || 0} tin nhắn`;
    for (const id of ['stopAnalysis','stopSending']) $(id).disabled = !unlocked || !!c?.cancelled;
    $('messageLength').textContent = `${$('template').value.length}/6000`;
    if (editing) $('previewHint').textContent = !c.messagePreview ? 'Đang tạo bản xem trước để kiểm tra từng người nhận và tin nhắn…' : fresh ? 'Đây là nội dung sẽ được gửi. Duyệt bên dưới để bắt đầu.' : 'Nội dung đã thay đổi; bản xem trước đang tự cập nhật…';
    if (editing) {
      const blocked = c.leads.filter(l => c.approvals.analysis?.leadIds.includes(l.id) && l.blockedReason);
      if (blocked.length) {
        $('previewHint').textContent = blocked.map(l => `${customerLabel(l.url)}: ${l.blockedReason}`).join(' · ');
        $('prepareMessages').disabled = true;
        $('confirmSend').disabled = true;
        $('sendButton').disabled = true;
      }
    }
    else if (c?.approvals?.send) $('previewHint').textContent = 'Nội dung đã duyệt gửi được lưu cố định bên dưới.';
    for (const button of $('campaigns').querySelectorAll('button')) button.disabled = busy || (button.dataset.deleteState && ACTIVE.concat(['running','queued']).includes(button.dataset.deleteState));
  }
  function setPageView(view) {
    if (!['workflow', 'history', 'customers', 'dashboard'].includes(view)) return;
    show('workflowSteps', view === 'workflow');
    show('campaignWorkspace', view === 'workflow');
    show('campaignHistory', view === 'history');
    show('customerLibrary', view === 'customers');
    show('sendDashboard', view === 'dashboard');
    $('toggleHistory').setAttribute('aria-expanded', String(view === 'history'));
    $('toggleCustomers').setAttribute('aria-expanded', String(view === 'customers'));
    $('toggleDashboard').setAttribute('aria-expanded', String(view === 'dashboard'));
    if (view === 'dashboard') { renderSendDashSummary(); renderSendStatByAccount(); loadSendDashChart(); }
  }
  document.addEventListener('ctv:view', event => setPageView(event.detail));
  function setHistoryOpen(open) { setPageView(open ? 'history' : 'workflow'); }
  let historyPage = 0, historyPicks = new Set();
  const historyPageSize = 10;
  function historyCategory(c) {
    if (ACTIVE.concat(['running','queued']).includes(c.state)) return 'active';
    if (['completed','done'].includes(c.state)) return 'complete';
    if (['import_review','analysis_review','message_review','draft'].includes(c.state)) return 'review';
    return 'attention';
  }
  function renderHistory() {
    const query = $('historySearch').value.trim().toLocaleLowerCase('vi-VN'), filter = $('historyFilter').value;
    const dateFrom = $('historyFrom').value, dateTo = $('historyTo').value;
    const sorted = [...campaigns].sort((a,b) => b.createdAt.localeCompare(a.createdAt));
    const visible = sorted.filter(c => (!query || [c.name,c.profile,accountName(c.profile)].some(v => String(v || '').toLocaleLowerCase('vi-VN').includes(query))) && (filter === 'all' || historyCategory(c) === filter) && (!dateFrom || c.createdAt.slice(0,10) >= dateFrom) && (!dateTo || c.createdAt.slice(0,10) <= dateTo));
    historyPage = Math.min(historyPage, Math.max(0, Math.ceil(visible.length / historyPageSize) - 1));
    $('campaigns').replaceChildren();
    for (const [index,c] of visible.slice(historyPage * historyPageSize, (historyPage + 1) * historyPageSize).entries()) {
      const row = element('article', undefined, 'history-row' + (c.id === selected?.id ? ' is-selected' : ''));
      const cell = (label, child, cls = '') => { const d=element('div',undefined,cls);d.dataset.label=label;d.append(child);return d; };
      const name = element('button', c.name || 'Chiến dịch gửi tin nhắn hàng loạt', 'secondary history-name');
      name.disabled=busy;name.onclick=()=>choose(c.id);
      const identity=cell('Chiến dịch',name,'history-identity');
      const account=cell('Tài khoản đã gửi',element('span',accountName(c.profile)));
      const created = new Date(c.createdAt);
      const date=cell('Ngày tạo',element('span',created.toLocaleDateString('vi-VN')));date.append(element('small',created.toLocaleTimeString('vi-VN',{hour:'2-digit',minute:'2-digit'})));
      const sent=c.leads.filter(l=>l.state==='sent').length;
      const count=cell('Khách hàng',element('strong',String(c.leads.length)));
      const sentCell=cell('Đã gửi',element('strong',String(sent)));
      const category=historyCategory(c);
      const diagnostic=cleanDiagnostic(c.error);
      const infoText=element('span',diagnostic || '—','muted history-info-text');
      if (diagnostic) infoText.title=diagnostic;
      const info=cell('Thông tin',infoText);
      const open=element('button','Mở','secondary history-open');open.disabled=busy;open.onclick=()=>choose(c.id);open.setAttribute('aria-label','Mở chiến dịch '+c.name);
      const rename=element('button','Sửa','secondary history-rename');rename.disabled=busy;rename.type='button';rename.onclick=()=>renameCampaign(c);rename.setAttribute('aria-label','Đổi tên chiến dịch '+c.name);
      const remove=element('button','Xoá','secondary history-delete');remove.dataset.deleteState=c.state;remove.disabled=busy || category==='active';remove.onclick=()=>deleteCampaign(c);remove.setAttribute('aria-label','Xoá chiến dịch '+c.name);if(category==='active')remove.title='Dừng chiến dịch trước khi xoá';
      const actions=cell('Thao tác',open,'history-actions');actions.append(rename,remove);
      const pick=element('input');pick.type='checkbox';pick.disabled=busy||category==='active';pick.checked=historyPicks.has(c.id);
      pick.setAttribute('aria-label','Chọn chiến dịch '+c.name);
      pick.onchange=()=>{if(pick.checked)historyPicks.add(c.id);else historyPicks.delete(c.id);updateHistorySelection();};
      row.append(cell('',pick,'history-pick'),cell('STT',element('span',String(historyPage * historyPageSize+index+1)),'history-index'),date,identity,account,count,sentCell,info,actions);
      $('campaigns').append(row);
    }
    if (!visible.length) $('campaigns').append(element('p',campaigns.length?'Không có chiến dịch phù hợp. Thử đổi từ khoá hoặc bộ lọc.':'Chưa có chiến dịch. Bấm “Chiến dịch mới” để bắt đầu.','history-empty'));
    $('historyCount').textContent=visible.length+' / '+campaigns.length+' chiến dịch';
    $('historyPage').textContent='Trang '+(historyPage+1)+'/'+Math.max(1,Math.ceil(visible.length/historyPageSize));
    $('historyPrevious').disabled=historyPage===0;$('historyNext').disabled=(historyPage+1)*historyPageSize>=visible.length;
    const pageDeletable=visible.slice(historyPage*historyPageSize,(historyPage+1)*historyPageSize).filter(c=>historyCategory(c)!=='active');
    const pageSelectedCount=pageDeletable.filter(c=>historyPicks.has(c.id)).length;
    $('historySelectAll').disabled=busy||!pageDeletable.length;
    $('historySelectAll').checked=pageDeletable.length>0&&pageSelectedCount===pageDeletable.length;
    $('historySelectAll').indeterminate=pageSelectedCount>0&&pageSelectedCount<pageDeletable.length;
    $('historySelectAll').onchange=()=>{
      for(const c of pageDeletable){if($('historySelectAll').checked)historyPicks.add(c.id);else historyPicks.delete(c.id);}
      renderHistory();
    };
    updateHistorySelection();
  }
  function updateHistorySelection(){
    for(const id of [...historyPicks])if(!campaigns.some(c=>c.id===id&&historyCategory(c)!=='active'))historyPicks.delete(id);
    $('deleteSelectedHistory').disabled=busy||!historyPicks.size;
    $('deleteSelectedHistory').textContent=historyPicks.size?`Xoá đã chọn (${historyPicks.size})`:'Xoá đã chọn';
  }
  async function deleteSelectedCampaigns(){
    if(busy||!historyPicks.size)return;
    const ids=[...historyPicks];
    if(!window.confirm(`Xoá ${ids.length} chiến dịch đã chọn? Không thể khôi phục. Dữ liệu khách hàng và lịch sử chống gửi trùng vẫn được giữ.`))return;
    busy=true;clearTimeout(timer);updateControls();notice();
    const failed=[];
    for(const id of ids){
      try{await api(`/api/ctv/campaigns/${id}/delete`,'POST',{});campaigns=campaigns.filter(item=>item.id!==id);historyPicks.delete(id);}
      catch(e){failed.push(e.message);}
    }
    busy=false;updateControls();renderHistory();
    notice(failed.length?`Đã xoá ${ids.length-failed.length}/${ids.length} chiến dịch. Lỗi: ${failed[0]}`:`Đã xoá ${ids.length} chiến dịch.`,!!failed.length);
  }
  $('deleteSelectedHistory').onclick=deleteSelectedCampaigns;
  $('historySearch').oninput=$('historyFilter').onchange=$('historyFrom').onchange=$('historyTo').onchange=()=>{historyPage=0;renderHistory();};
  $('historyPrevious').onclick=()=>{historyPage--;renderHistory();};
  $('historyNext').onclick=()=>{historyPage++;renderHistory();};
  function render(c, reset = false) {
    if (reset || selected?.id !== c.id) { draftImages = (c.messagePreview?.images || []).map(image => ({ ...image })); $('messageImages').value = ''; }
    if (reset || selected?.id !== c.id) { $('analysisSearch').value=''; $('analysisFilter').value='all'; }
    if (selected?.id !== c.id || selected?.messagePreview?.token !== c.messagePreview?.token) $('confirmSend').checked = false;
    selected = c;
    $('assessmentMode').value = c.assessmentMode || 'ai';
    $('testMode').checked = !!c.testMode;
    if (c.assessmentMode === 'myjoy') {
      const option = element('option', c.myjoyBackend); option.value = c.myjoyBackend;
      $('myjoyBackend').replaceChildren(option);
    }
    if (reset) { picks = new Set(c.approvals?.analysis?.leadIds || []); $('template').value = c.template || defaultTemplate; $('confirmSend').checked = false; $('sendSearch').value='';$('sendFilter').value='all';$('sendCampaignDiagnostic').open=false; sendPicks = new Set(); schedulePrepareMessages(); }
    if (c.state === 'analysis_review') picks = new Set([...picks].filter(id => c.leads.some(l => l.id === id && canPick(l))));
    else picks = new Set(c.approvals?.analysis?.leadIds || []);
    sendPicks = new Set([...sendPicks].filter(id => c.leads.some(l => l.id === id && canBulkSend(l))));
    campaigns = [...campaigns.filter(x => x.id !== c.id), c]; renderHistory();
    $('currentName').textContent = c.name || 'Chiến dịch gửi tin nhắn hàng loạt'; $('currentProfile').textContent = `Tài khoản: ${accountName(c.profile)}`;
    $('currentState').textContent = labels[c.state] || c.state;
    const a = c.approvals || {}, modern = c.workflowVersion === 2;
    if (!modern) notice('Chiến dịch phiên bản cũ chỉ được xem. Tạo chiến dịch mới để dùng quy trình 3 bước có duyệt.',true);
    show('importForm',false);show('importResult',true);
    stats('importStats',[['Khách mới hợp lệ',c.leads.length,'good'],['Khách trùng đã gộp',c.duplicateCount || 0],['Đã có lịch sử gửi',c.previouslyContacted?.length || 0,'warn'],['Link bị loại',c.rejected?.length || 0,'warn']]);
    $('importContext').textContent = `${c.name || 'Chiến dịch gửi tin nhắn hàng loạt'} · ${accountName(c.profile)} · ${c.assessmentMode === 'none' ? 'Chỉ gửi, không quét' : c.assessmentMode === 'myjoy' ? 'MyJoy: ' + c.myjoyBackend : c.assessmentMode === 'keywords' ? 'Quét caption không AI' : 'AI đánh giá'}${c.testMode ? ' · Chế độ thử: không chặn trùng, không lưu lịch sử' : ''} · Danh sách đã lưu cố định cho chiến dịch này.`;
    $('importList').replaceChildren(...c.leads.map(l => { const li=element('li');li.append(link(l.url,customerLabel(l.url)));return li;}));
    $('rejectedList').replaceChildren(...(c.rejected || []).map(r => element('p',`${r.value} — ${r.reason}`,'warning')));
    $('rejectedList').append(...(c.previouslyContacted || []).map(url => element('p', `${url} — Đã có lịch sử gửi hoặc chưa xác nhận kết quả; tự động loại khỏi chiến dịch.`, 'warning')));
    if (reset) $('importDetails').open = c.state === 'import_review';
    $('importApproval').textContent = approvalText(a.import,'Chỉ các link hợp lệ bên trên sẽ được quét theo chế độ đã chọn.');
    show('approveImport',modern && c.state === 'import_review');
    show('cancelImport',modern && c.state === 'import_review');
    $('status1').textContent = a.import ? 'Đã duyệt' : 'Chờ duyệt'; $('status1').className = 'badge ' + (a.import ? 'good' : 'warn');
    const hasAnalysis = !!a.import || !modern;
    show('analysisEmpty',!hasAnalysis);show('analysisResult',hasAnalysis);
    const analyzing = ['analysis_queued','analyzing','uid_queued','resolving_uid'].includes(c.state);
    $('status2').textContent = a.analysis ? 'Đã duyệt' : analyzing ? 'Đang đánh giá' : hasAnalysis ? 'Chờ duyệt' : 'Đang khóa';
    $('status2').className = 'badge ' + (a.analysis ? 'good' : analyzing ? 'blue' : hasAnalysis ? 'warn' : '');
    const checked = c.leads.filter(l => l.assessment || l.error).length;
    $('analysisProgress').textContent = `${checked}/${c.leads.length} hồ sơ đã xử lý${c.cancelled && c.state === 'analysis_review' ? ' · Đã dừng theo yêu cầu' : ''}`;
    $('analysisBar').max = c.leads.length || 1; $('analysisBar').value = checked;
    stats('analysisStats',[[c.assessmentMode === 'none' ? 'Đã lấy ID người nhận' : c.assessmentMode === 'keywords' ? 'Có dấu hiệu phù hợp' : 'AI đánh giá đạt',c.leads.filter(l=>c.assessmentMode === 'keywords' ? l.assessment?.suggestion?.startsWith('Có dấu hiệu phù hợp') : l.assessment?.eligible).length,'good'],['Có thể chọn soạn tin',c.leads.filter(canPick).length],['Cần kiểm tra',c.leads.filter(l=>l.state==='review').length,'warn'],['Đã bỏ qua',c.leads.filter(l=>l.state==='skipped').length]]);
    show('analysisWarning',!!c.error && !a.analysis);$('analysisWarning').textContent = c.error || '';
    show('retryAnalysis',!!canRetry(c));
    const retryBackendVisible = canRetry(c) && c.assessmentMode === 'myjoy';
    show('retryMyjoyBackend', retryBackendVisible);
    if (retryBackendVisible) { if (retryBackendCampaignId !== c.id) { retryBackendCampaignId = c.id; loadRetryBackends(c); } }
    else retryBackendCampaignId = null;
    show('resolveUids',modern && !a.send && ['analysis_review','message_review'].includes(c.state) && c.leads.some(l=>l.state!=='skipped' && l.assessment && !l.assessment.recipientId));
    if (['uid_queued','resolving_uid'].includes(c.state)) $('analysisProgress').textContent = `${labels[c.state]} · ${c.leads.filter(l=>l.uidLookup?.state==='resolved').length} hồ sơ đã tìm được UID`;
    show('stopAnalysis',analyzing);show('approveAnalysis',modern && c.state === 'analysis_review');
    $('analysisApproval').textContent = approvalText(a.analysis,c.assessmentMode === 'none' ? 'Không quét nội dung; tick chọn khách muốn gửi. Cần xác minh người nhận trước khi gửi.' : c.assessmentMode === 'keywords' ? 'Đọc caption và từ khóa rồi tick chọn khách. Từ khóa không xác minh nguồn hàng Mỹ; cần xác minh người nhận trước khi gửi.' : 'Bạn có thể duyệt gửi khách đã chọn dù AI chưa đánh giá đạt. Cần xác minh người nhận trước khi gửi.');
    $('analysisRows').replaceChildren();
    for (const [index, l] of c.leads.entries()) {
      const row = element('tr'), chooseCell = element('td'), customer = element('td'), uidCell = element('td'), fbName = element('td'), genderCell = element('td'), analysis = element('td'), result = element('td');
      row.dataset.leadId = l.id;
      const ordinal = element('td', String(index + 1), 'row-number');
      ordinal.dataset.label = 'STT';
      customer.className = 'customer-cell';
      const cb=element('input');cb.type='checkbox';cb.value=l.id;cb.checked=picks.has(l.id);cb.setAttribute('aria-label',`Chọn ${customerLabel(l.url)}`);
      cb.onchange=()=>{if(cb.checked)picks.add(l.id);else picks.delete(l.id);updateControls();};chooseCell.append(cb);
      customer.append(link(l.url,customerLabel(l.url))); customer.dataset.label='Khách hàng';
      analysis.dataset.label='Đánh giá & bằng chứng'; result.dataset.label='Kết quả';
      const v=l.assessment;
      uidCell.dataset.label = 'UID';
      uidCell.className = 'uid-cell';
      uidCell.append(element('span', v?.recipientId || 'Chưa xác định', 'uid-value'));
      fbName.dataset.label = 'Tên FB';
      fbName.className = 'fb-name';
      fbName.textContent = v?.name || (l.state === 'checking' ? 'Đang quét…' : v || l.error ? 'Chưa đọc được tên' : 'Chưa quét');
      genderCell.dataset.label = 'Giới tính';
      genderCell.className = 'gender-cell';
      genderCell.title = 'Giới tính tự khai trên Facebook';
      genderCell.textContent = v?.selfDeclaredGender?.status === 'self_declared' && v.selfDeclaredGender.value || 'Chưa xác định';
      if (v) {
        const reason = l.uidLookup?.reason || v.uidReason;
        if (!v.recipientId && reason) uidCell.append(element('p',reason,'muted'));
        if (modern && c.state === 'analysis_review' && !a.send && l.state !== 'skipped') {
          const findUid = element('button',v.recipientId ? 'Kiểm tra lại UID' : 'Tìm UID','secondary');
          findUid.onclick=()=>action('resolve-uids',{leadId:l.id});
          uidCell.append(findUid);
        }
      }
      if(v) analysis.append(renderAssessmentPreview(v, l.id, l));
      else { analysis.append(element('p',l.error || 'Chưa có kết quả','muted')); analysis.append(renderScanLog(l)); }
      if(v && !canPick(l)) {
        const reason = selectionExplanation(l);
        const note = element('p', reason, 'selection-explanation');
        note.id = 'selection-reason-' + l.id;
        cb.setAttribute('aria-describedby', note.id);
        chooseCell.title = reason;
        analysis.append(note);
      }
      result.append(badge(l.state === 'qualified' && l.blockedReason ? 'AI đạt · Chưa sẵn sàng gửi' : labels[l.state] || l.state,canPick(l)?'good':l.state==='review'?'warn':''));
      if(canPick(l) && l.blockedReason && !a.send)result.append(element('p',l.blockedReason,'muted'));
      if(modern && c.state === 'analysis_review' && ['review','qualified'].includes(l.state) && (l.blockedReason || !v?.eligible)) {
        const skip = element('button','Bỏ qua','secondary');
        skip.setAttribute('aria-label',`Bỏ qua ${v?.name || l.url}`);
        skip.onclick=()=>action('skip-lead',{leadId:l.id});
        result.append(skip);
      }
      row.append(chooseCell,ordinal,customer,uidCell,fbName,genderCell,analysis,result);$('analysisRows').append(row);
    }
    applyAnalysisFilters();
    const hasMessages=!!a.analysis;
    show('messageEmpty',!hasMessages);show('messageResult',hasMessages);
    $('status3').textContent=a.send?(labels[c.state] || c.state):hasMessages?'Chờ duyệt gửi':'Đang khóa';
    $('status3').className='badge '+(c.state==='needs_attention'?'warn':c.state==='completed'?'good':hasMessages?'blue':'');
    show('reviewSelection',c.state==='message_review');show('prepareMessages',c.state==='message_review');
    show('messageComposer',!a.send);
    $('messageStageHint').textContent = a.send ? 'Theo dõi trạng thái và kiểm tra kết quả từng khách.' : 'Tích xác nhận bên dưới để duyệt gửi.';
    show('messageArchive', false);
    const archiveMode = a.send ? 'sent' : 'preview';
    if (reset || $('messageArchive').dataset.mode !== archiveMode) $('messageArchive').open = !a.send;
    $('messageArchive').dataset.mode = archiveMode;
    $('messageArchiveTitle').textContent = `${a.send?'Nội dung đã duyệt':'Xem trước tin nhắn'} (${c.messagePreview?.messages.length || 0})`;
    $('messagePreviews').replaceChildren(...(c.messagePreview?.messages || []).map(m=>{const d=element('article',undefined,'message-card');d.append(element('h3',m.name || customerLabel(m.url)),link(m.url,customerLabel(m.url)));if(c.messagePreview.images?.length){d.append(element('p','Ảnh đính kèm ('+c.messagePreview.images.length+' ảnh)', 'muted'),imageGallery(c.messagePreview.images),element('p','Nội dung gửi kèm ảnh:', 'muted'));}d.append(element('p',m.message));return d;}));
    show('sendApproval',c.state==='message_review' && !!c.messagePreview);
    show('sendResult',!!a.send);show('stopSending',['send_queued','sending'].includes(c.state));
    const sentLeads=c.leads.filter(l=>a.analysis?.leadIds.includes(l.id));
    if (a.send) renderSendSummary(c,sentLeads);
    for(let n=1;n<=3;n++){$(`nav${n}`).className='step-link';$(`nav${n}`).removeAttribute('aria-current');}
    const step=a.analysis?3:a.import?2:1;$(`nav${step}`).classList.add('active');$(`nav${step}`).setAttribute('aria-current','step');
    for(let n=1;n<step;n++)$(`nav${n}`).classList.add('done');
    $('navStatus1').textContent=a.import?'Đã duyệt danh sách':'Chờ bạn duyệt';
    $('navStatus2').textContent=a.analysis?'Đã duyệt kết quả':analyzing?'Đang đánh giá':hasAnalysis?'Chờ bạn duyệt':'Chờ duyệt bước 1';
    $('navStatus3').textContent=a.send?(labels[c.state] || c.state):hasMessages?'Soạn & duyệt tin nhắn':'Chờ duyệt bước 2';
    viewStep(reset ? step : viewedStep);
    updateControls(); schedule();
  }
  function schedule() {
    clearTimeout(timer);if(!selected || busy || (!ACTIVE.includes(selected.state) && !uncertain))return;
    const id=selected.id,version=epoch;
    timer=setTimeout(()=>sync(id,version),Math.min(15000,2500 * (1 + retries)));
  }
  async function sync(id=selected?.id,version=epoch) {
    if(!id)return;
    try{const c=await api(`/api/ctv/campaigns/${id}`);if(epoch!==version || selected?.id!==id)return;uncertain=false;retries=0;$('connection').textContent='Đã cập nhật '+new Date().toLocaleTimeString('vi-VN');
      const autoAdvanced = c.testMode && c.assessmentMode==='none' && c.state==='message_review' && selected?.state!=='message_review';
      render(c); if(autoAdvanced) viewStep(3);
    }
    catch(e){if(epoch!==version || selected?.id!==id)return;uncertain=true;retries++;$('connection').textContent='Mất kết nối. Đang tự thử tải lại trạng thái…';notice(e.message,true);updateControls();schedule();}
  }
  async function choose(id) {
    if(busy)return;clearTimeout(timer);const version=++epoch;busy=true;updateControls();
    try{const c=await api(`/api/ctv/campaigns/${id}`);if(epoch!==version)return;uncertain=false;notice();render(c,true);setHistoryOpen(false);$('toggleHistory').focus();}
    catch(e){notice(e.message,true);}finally{busy=false;updateControls();schedule();}
  }
  async function deleteCampaign(c) {
    if (busy || !window.confirm(`Xoá chiến dịch “${c.name}”? Không thể khôi phục. Dữ liệu khách hàng và lịch sử chống gửi trùng vẫn được giữ.`)) return;
    busy=true; clearTimeout(timer); updateControls(); notice();
    try {
      await api(`/api/ctv/campaigns/${c.id}/delete`, 'POST', {});
      campaigns=campaigns.filter(item=>item.id!==c.id);
      busy=false;
      if(selected?.id===c.id) $('newCampaign').onclick();
      else renderHistory();
      notice('Đã xoá chiến dịch.');
    } catch(e) { notice(e.message,true); }
    finally { busy=false; updateControls(); schedule(); }
  }
  async function renameCampaign(c) {
    if (busy) return;
    const name = window.prompt('Tên chiến dịch:', c.name || '');
    if (name === null || name.trim() === (c.name || '').trim()) return;
    busy=true; clearTimeout(timer); updateControls(); notice();
    try {
      const updated = await api(`/api/ctv/campaigns/${c.id}/rename`, 'POST', {name});
      const index = campaigns.findIndex(item=>item.id===c.id);
      if (index>=0) campaigns[index]=updated;
      busy=false;
      if (selected?.id===c.id) render(updated); else renderHistory();
      notice('Đã đổi tên chiến dịch.');
    } catch(e) { notice(e.message,true); }
    finally { busy=false; updateControls(); schedule(); }
  }
  async function action(name,body={}) {
    if(!selected || busy || uncertain)return;
    const id=selected.id,version=epoch;busy=true;clearTimeout(timer);updateControls();notice();
    try{const c=await api(`/api/ctv/campaigns/${id}/${name}`,'POST',body);if(epoch!==version)return;uncertain=false;$('confirmSend').checked=false;render(c);
      // Chiến dịch tự cập nhật qua render(c); nhưng panel Dữ liệu khách hàng là
      // module riêng với snapshot khách hàng tải sẵn, phải báo riêng để không
      // hiển thị trạng thái cũ sau khi đổi tay Đã gửi/Chưa gửi ở đây.
      if(name==='mark-sent')document.dispatchEvent(new CustomEvent('ctv:customers-changed'));
      const skipStep2=name==='approve-import' && c.testMode && c.assessmentMode==='none';
      if(!skipStep2 && (name==='approve-import'||name==='review-analysis'||name==='retry-analysis'||name==='resolve-uids'))viewStep(2);
      if(name==='approve-analysis')viewStep(3);
    }
    catch(e){if(epoch!==version)return;notice(e.message,true);uncertain=true;await sync(id,version);}
    finally{busy=false;updateControls();schedule();}
  }
  $('assessmentMode').onchange = () => updateControls();
  $('myjoyBackend').onchange = () => updateControls();
  $('myjoyConnect').onclick = async () => {
    if (selected || busy || myjoyLoading) return;
    const version = epoch;
    myjoyLoading = true; updateControls();
    $('myjoyStatus').textContent = 'Đang kết nối MyJoy…';
    const connecting = element('option', 'Đang kết nối MyJoy…'); connecting.value = '';
    $('myjoyBackend').replaceChildren(connecting);
    try {
      const result = await api('/api/ctv/myjoy/backends');
      if (epoch !== version || selected) return;
      if (!Array.isArray(result.backends)) throw new Error('Worker chưa hỗ trợ danh sách AI MyJoy');
      const options = result.backends.map(backend => {
        const option = element('option', backend.label + (backend.available ? '' : ' — ' + backend.reason));
        option.value = backend.id; option.disabled = !backend.available; return option;
      });
      const firstAvailable = options.find(o => !o.disabled);
      if (firstAvailable) {
        $('myjoyBackend').replaceChildren(...options);
        $('myjoyBackend').value = firstAvailable.value;
      } else {
        const empty = element('option', 'Chọn AI MyJoy'); empty.value = '';
        $('myjoyBackend').replaceChildren(empty, ...options);
      }
      $('myjoyStatus').textContent = firstAvailable
        ? 'Đã kết nối. Quét qua MyJoy dùng hạn mức của AI đã chọn; không tự chuyển sang Gemini API.'
        : 'Đã kết nối nhưng chưa có AI hỗ trợ. Kiểm tra cấu hình MyJoy hoặc chọn chế độ từ khoá.';
    } catch (error) {
      if (epoch === version && !selected) $('myjoyStatus').textContent = error.message;
    } finally { myjoyLoading = false; updateControls(); }
  };
  $('urls').oninput=()=>{$('count').textContent=`${urlsFrom($('urls').value).length} link tìm thấy`;};
  $('file').onchange=async()=>{try{const f=$('file').files[0];if(!f)return;if(f.size>1000000)throw new Error('File vượt quá 1 MB');$('urls').value=await f.text();$('fileName').textContent=f.name;$('urls').oninput();}catch(e){notice(e.message,true);}};
  $('importButton').onclick=async()=>{
    if(busy)return;const urls=urlsFrom($('urls').value),testMode=$('testMode').checked;
    if(!$('profile').value || !urls.length || urls.length>100){notice('Chọn tài khoản và nhập từ 1 đến 100 link http/https để kiểm tra.',true);return;}
    if(testMode && urls.length!==1){notice('Chế độ thử chỉ nhận đúng 1 link.',true);return;}
    busy=true;updateControls();notice();
    try{const requestedMode=$('assessmentMode').value;const c=await api('/api/ctv/campaigns','POST',{name:$('campaignName').value,profile:$('profile').value,assessmentMode:requestedMode,myjoyBackend:$('myjoyBackend').value,urls,testMode});if(requestedMode !== 'ai' && c.assessmentMode !== requestedMode)throw new Error('Worker chưa hỗ trợ chế độ đã chọn. Hãy cập nhật worker trước; danh sách vừa tạo chưa được duyệt chạy.');epoch++;uncertain=false;render(c,true);}
    catch(e){notice(e.message,true);}finally{busy=false;updateControls();schedule();}
  };
  async function loadRetryBackends(c) {
    const id = c.id, version = epoch;
    retryMyjoyLoading = true; updateControls();
    const connecting = element('option', 'Đang tải danh sách AI…'); connecting.value = c.myjoyBackend || '';
    $('retryMyjoyBackend').replaceChildren(connecting);
    try {
      const result = await api('/api/ctv/myjoy/backends');
      if (epoch !== version || selected?.id !== id) return;
      if (!Array.isArray(result.backends)) throw new Error('Worker chưa hỗ trợ danh sách AI MyJoy');
      const options = result.backends.map(backend => {
        const option = element('option', backend.label + (backend.available ? '' : ' — ' + backend.reason));
        option.value = backend.id; option.disabled = !backend.available; return option;
      });
      if (!options.some(o => o.value === c.myjoyBackend)) {
        const current = element('option', c.myjoyBackend); current.value = c.myjoyBackend;
        options.unshift(current);
      }
      $('retryMyjoyBackend').replaceChildren(...options);
      $('retryMyjoyBackend').value = c.myjoyBackend || options.find(o => !o.disabled)?.value || '';
    } catch {
      if (epoch === version && selected?.id === id) {
        const current = element('option', c.myjoyBackend); current.value = c.myjoyBackend;
        $('retryMyjoyBackend').replaceChildren(current);
      }
    } finally { if (epoch === version) { retryMyjoyLoading = false; updateControls(); } }
  }
  $('retryAnalysis').onclick=()=>{if(canRetry(selected) && window.confirm('Đọc lại các profile chưa bỏ qua và đánh giá lại theo chế độ đã chọn? Kết quả cũ và bản duyệt tin nhắn sẽ được bỏ; bạn cần duyệt lại trước khi gửi.')){picks.clear();const backend=selected.assessmentMode==='myjoy' && $('retryMyjoyBackend').value;action('retry-analysis', backend ? {myjoyBackend: backend} : undefined);}};
  $('approveImport').onclick=()=>action('approve-import');
  $('cancelImport').onclick=()=>{if(selected)deleteCampaign(selected);};
  $('resolveUids').onclick=()=>action('resolve-uids');
  $('selectAll').onchange=()=>{for(const l of selected.leads.filter(l=>canPick(l)&&matchesAnalysis(l))){if($('selectAll').checked)picks.add(l.id);else picks.delete(l.id);}for(const box of $('analysisRows').querySelectorAll('input'))box.checked=picks.has(box.value);updateControls();};
  const searchText = value => String(value || '').normalize('NFD').replace(/\p{M}/gu,'').replace(/[đĐ]/g,'d').toLowerCase();
  function matchesAnalysis(lead) {
    const filter=$('analysisFilter').value;
    const category=lead.state==='skipped'?'skipped':lead.assessment?.eligible?'qualified':lead.assessment||lead.error?'review':'pending';
    return (filter==='all'||filter===category) && searchText([lead.assessment?.name,lead.url,lead.assessment?.recipientId].join(' ')).includes(searchText($('analysisSearch').value.trim()));
  }
  function applyAnalysisFilters() {
    if(!selected)return;
    const visible=new Set(selected.leads.filter(matchesAnalysis).map(l=>l.id));
    for(const row of $('analysisRows').children) row.hidden=!visible.has(row.dataset.leadId);
    show('analysisFilterEmpty',visible.size===0);
  }
  $('analysisSearch').oninput=$('analysisFilter').onchange=()=>{applyAnalysisFilters();updateControls();};
  $('approveAnalysis').onclick=()=>action('approve-analysis',{leadIds:[...picks]});
  $('reviewSelection').onclick=()=>action('review-analysis');
  $('template').oninput=()=>{$('confirmSend').checked=false;updateControls();schedulePrepareMessages();};
  function renderTemplatePicker() {
    const sel = $('templatePicker');
    const cur = sel.value;
    sel.replaceChildren(element('option', '— Chọn mẫu đã lưu —'));
    sel.firstChild.value = '';
    for (const tpl of savedTemplates) { const o = element('option', tpl.name); o.value = tpl.id; sel.append(o); }
    sel.value = savedTemplates.some(tpl => String(tpl.id) === cur) ? cur : '';
    $('deleteTemplateBtn').disabled = !sel.value;
  }
  async function loadTemplates() {
    try { savedTemplates = await api('/api/message-templates'); renderTemplatePicker(); } catch (e) { /* khong lam gian doan luong soan tin */ }
  }
  $('templatePicker').onchange = () => {
    const tpl = savedTemplates.find(tpl => String(tpl.id) === $('templatePicker').value);
    $('deleteTemplateBtn').disabled = !tpl;
    if (!tpl) return;
    $('template').value = tpl.content;
    $('template').oninput();
  };
  $('saveTemplateBtn').onclick = async () => {
    const content = $('template').value.trim();
    if (!content) { notice('Chưa có nội dung để lưu thành mẫu.', true); return; }
    const picked = savedTemplates.find(tpl => String(tpl.id) === $('templatePicker').value);
    const name = window.prompt('Đặt tên cho mẫu tin nhắn:', picked ? picked.name : '');
    if (!name || !name.trim()) return;
    try {
      let id = picked ? picked.id : null;
      if (picked) await api('/api/message-templates/' + picked.id, 'PUT', { name: name.trim(), content });
      else { const created = await api('/api/message-templates', 'POST', { name: name.trim(), content }); id = created.id; }
      await loadTemplates();
      $('templatePicker').value = id;
      $('deleteTemplateBtn').disabled = false;
      notice('Đã lưu mẫu tin nhắn.');
    } catch (e) { notice('Lưu mẫu thất bại: ' + e.message, true); }
  };
  $('deleteTemplateBtn').onclick = async () => {
    const tpl = savedTemplates.find(tpl => String(tpl.id) === $('templatePicker').value);
    if (!tpl || !window.confirm(`Xoá mẫu "${tpl.name}"?`)) return;
    try { await api('/api/message-templates/' + tpl.id, 'DELETE'); await loadTemplates(); } catch (e) { notice('Xoá mẫu thất bại: ' + e.message, true); }
  };
  $('addMessageImages').onclick = () => $('messageImages').click();
  async function addImageFiles(files) {
    const version = epoch;
    if (!files.length || busy || uncertain || readingImages || selected?.state !== 'message_review') return;
    readingImages = true; $('confirmSend').checked = false; updateControls();
    try {
      if (draftImages.length + files.length > 5) throw new Error('Chỉ đính kèm tối đa 5 ảnh');
      if (files.some(file => !['image/jpeg','image/png','image/webp'].includes(file.type) || file.size > 2 * 1024 * 1024 || !file.size)) throw new Error('Chọn ảnh JPG, PNG hoặc WebP, tối đa 2 MB mỗi ảnh');
      const added = await Promise.all(files.map(file => new Promise((resolve, reject) => {
        const reader = new FileReader(); reader.onload = () => resolve({ name: file.name.replace(/[\\/\x00-\x1f]/g,'_').slice(0,120) || 'image', dataUrl: reader.result }); reader.onerror = () => reject(new Error('Không đọc được ảnh '+file.name)); reader.readAsDataURL(file);
      })));
      if (epoch !== version) return;
      const all = [...draftImages, ...added];
      if (all.reduce((sum, image) => sum + atob(image.dataUrl.split(',')[1]).length, 0) > 4 * 1024 * 1024) throw new Error('Tổng ảnh đính kèm tối đa 4 MB');
      draftImages = all; notice();
    } catch (error) { if (epoch === version) notice(error.message, true); }
    finally { readingImages = false; $('messageImages').value = ''; updateControls(); schedulePrepareMessages(); }
  }
  $('messageImages').onchange = () => addImageFiles([...$('messageImages').files]);
  $('messageComposer').addEventListener('paste', event => {
    const files = [...(event.clipboardData?.items || [])].filter(item => item.kind === 'file' && item.type.startsWith('image/')).map(item => item.getAsFile()).filter(Boolean);
    if (!files.length) return;
    event.preventDefault();
    addImageFiles(files);
  });
  function schedulePrepareMessages() {
    clearTimeout(prepareTimer);
    prepareTimer = setTimeout(() => {
      const c = selected;
      if (!c || $('prepareMessages').disabled) return;
      const fresh = c.messagePreview && $('template').value.trim() === c.template && imageSignature(draftImages) === imageSignature(c.messagePreview.images);
      if (fresh) return;
      action('prepare-messages', { template: $('template').value, images: draftImages });
    }, 700);
  }
  $('confirmSend').onchange=updateControls;
  $('sendButton').onclick=()=>{if(!$('sendButton').disabled)action('send',{previewToken:selected.messagePreview.token});};
  $('stopAnalysis').onclick=$('stopSending').onclick=()=>action('stop');
  $('refresh').onclick=()=>sync();
  $('sendSearch').oninput=$('sendFilter').onchange=()=>{if(selected){renderSendRows(selected);updateControls();}};
  $('selectAllSend').onchange=()=>{
    if(!selected)return;
    const leads=selected.leads.filter(l=>selected.approvals?.analysis?.leadIds.includes(l.id) && canBulkSend(l) && matchesSend(l));
    for(const l of leads){if($('selectAllSend').checked)sendPicks.add(l.id);else sendPicks.delete(l.id);}
    for(const box of $('sendRows').querySelectorAll('.send-pick'))box.checked=sendPicks.has(box.value);
    updateControls();
  };
  async function sendSelectedBulk() {
    if (!selected || busy || uncertain || bulkSending || ACTIVE.includes(selected.state) || !sendPicks.size) return;
    const campaignId = selected.id;
    bulkSending = true; updateControls();
    // Một chiến dịch "Đã dừng" từ trước giữ cờ cancelled=true cho tới khi có lượt
    // gửi/thử lại đầu tiên thực sự chạy (server mới reset về false). Nếu kiểm tra
    // cancelled ngay từ khách đầu tiên, lượt gửi hàng loạt mới sẽ luôn bị chặn dù
    // người dùng chưa hề bấm Dừng ở lượt này. Chỉ coi cancelled là tín hiệu "vừa
    // bị dừng giữa chừng" sau khi đã thực sự gửi được ít nhất 1 khách trong lượt này.
    let started = false;
    try {
      for (const id of [...sendPicks]) {
        if (!selected || selected.id !== campaignId || uncertain || (started && selected.cancelled)) break;
        while (selected && selected.id === campaignId && !uncertain && (busy || ACTIVE.includes(selected.state))) await new Promise(r => setTimeout(r, 1000));
        // Nút Dừng chỉ chặn lượt gửi đang chạy; nếu không kiểm tra cancelled ở đây,
        // vòng lặp vẫn tiếp tục gửi cho khách kế tiếp (và server tự bật lại cancelled=false).
        if (!selected || selected.id !== campaignId || uncertain || (started && selected.cancelled)) break;
        const lead = selected.leads.find(l => l.id === id);
        if (!lead || !canBulkSend(lead)) { sendPicks.delete(id); continue; }
        sendPicks.delete(id);
        started = true;
        await action('retry-send', { leadId: id, previewToken: selected.messagePreview.token, requestId: retryRequestId() });
      }
    } finally { bulkSending = false; updateControls(); }
  }
  $('sendSelectedButton').onclick = () => sendSelectedBulk();
  $('toggleHistory').onclick=()=>setHistoryOpen($('campaignHistory').hidden);
  $('closeHistory').onclick=()=>{setHistoryOpen(false);$('toggleHistory').focus();};
  $('toggleDashboard').onclick=()=>setPageView($('sendDashboard').hidden ? 'dashboard' : 'workflow');
  $('sendChartTypeBar').onclick=()=>setSendChartType('bar');
  $('sendChartTypeLine').onclick=()=>setSendChartType('line');
  $('sendChartFrom').onchange=loadSendDashChart;
  $('sendChartTo').onchange=loadSendDashChart;
  $('sendChartDays').onchange=sendChartDaysPreset;
  $('newCampaign').onclick=()=>{if(busy)return;setHistoryOpen(false);epoch++;clearTimeout(timer);selected=null;uncertain=false;picks.clear();notice();viewStep(1);
    show('importForm',true);show('importResult',false);show('analysisEmpty',true);show('analysisResult',false);show('retryAnalysis',false);show('resolveUids',false);show('messageEmpty',true);show('messageResult',false);
    draftImages=[];$('messageImages').value='';
    $('campaignName').value='';$('urls').value='';$('file').value='';$('fileName').textContent='';$('urls').oninput();$('template').value=defaultTemplate;$('confirmSend').checked=false;
    const myjoyPlaceholder = element('option', 'Kết nối MyJoy để chọn AI'); myjoyPlaceholder.value = '';
    $('myjoyBackend').replaceChildren(myjoyPlaceholder);
    $('myjoyStatus').textContent = 'Kết nối MyJoy để tải danh sách AI cho chiến dịch mới.';
    $('currentName').textContent='Chưa có chiến dịch';$('currentProfile').textContent='Chọn tài khoản ở bước 1.';$('currentState').textContent='Chờ nhập dữ liệu';$('connection').textContent='';
    for(let n=1;n<=3;n++){$(`status${n}`).textContent=n===1?'Chưa nhập':'Đang khóa';$(`status${n}`).className='badge';$(`nav${n}`).className='step-link'+(n===1?' active':'');$(`nav${n}`).removeAttribute('aria-current');}
    $('nav1').setAttribute('aria-current','step');$('navStatus1').textContent='Chờ nhập dữ liệu';$('navStatus2').textContent='Chờ duyệt bước 1';$('navStatus3').textContent='Chờ duyệt bước 2';renderHistory();updateControls();viewStep(1);$('step1').scrollIntoView({behavior:'smooth'});
  };
  document.addEventListener('ctv:use-customers', event => {
    const detail = event.detail, rows = detail.customers;
    if (busy) { detail.error = 'Đang xử lý chiến dịch. Vui lòng thử lại khi hoàn tất.'; return; }
    if (!Array.isArray(rows) || !rows.length || rows.length > 100 || new Set(rows.map(r => r.profile)).size !== 1) {
      detail.error = 'Chọn từ 1 đến 100 khách cùng tài khoản gửi.'; return;
    }
    const profile = rows[0].profile;
    if (!accounts.some(a => a.key === profile)) { detail.error = 'Tài khoản gửi chưa sẵn sàng hoặc bạn không còn quyền sử dụng. Hãy tải lại trang và kiểm tra tài khoản.'; return; }
    if (!selected && ($('urls').value.trim() || $('campaignName').value.trim()) && !window.confirm('Thay bản nháp chưa lưu bằng danh sách khách đã chọn?')) {
      detail.error = 'Đã giữ lại bản nháp hiện tại và các khách đã chọn.'; return;
    }
    $('newCampaign').onclick();
    $('profile').value = profile;
    $('urls').value = rows.map(r => r.url).join('\n'); $('urls').oninput();
    detail.accepted = true;
    notice(`Đã đưa ${rows.length} khách vào chiến dịch mới. Kiểm tra danh sách rồi bấm Kiểm tra danh sách.`);
    $('campaignName').focus();
  });
  (async()=>{
    const results=await Promise.allSettled([api('/api/accounts'),api('/api/ctv/campaigns'),api('/api/ctv/customers'),api('/api/message-templates')]);
    if(results[0].status==='fulfilled'){
      const data=results[0].value;accounts=data.facebook || [];$('profile').replaceChildren(element('option',accounts.length?'Chọn Facebook cá nhân':'Chưa có tài khoản Facebook'));$('profile').firstChild.value='';
      for(const a of accounts){const option=element('option',a.name || a.key);option.value=a.key;$('profile').append(option);}show('demoBanner',data.demo===true);
    }else notice('Không tải được tài khoản. '+results[0].reason.message,true);
    if(results[1].status==='fulfilled'){campaigns=results[1].value;renderHistory();}else{$('campaigns').textContent='Chưa tải được lịch sử. Hãy tải lại trang.';notice(results[1].reason.message,true);}
    if(results[2].status==='fulfilled'){customersSnapshot=results[2].value;renderSendDashSummary();renderSendStatByAccount();}
    if(results[3].status==='fulfilled'){savedTemplates=results[3].value;renderTemplatePicker();}
    updateControls();
  })();
})();



