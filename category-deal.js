(() => {
  const root = document.querySelector('[data-deal-app]');
  const $ = key => root?.querySelector('[data-category="' + key + '"]');
  if (!$('form')) return;
  const base = window.location.pathname.replace(/\/[^/]*$/, '').replace(/\/$/, '');
  let products = [], nextUrl = null, busy = false, downloading = false, batchRunning = false, batchCancelled = false, loadAbort = null;
  let batchCurrent = 0, batchTotal = 0;
  let eachBusy = false, eachEntries = [];
  // Mỗi lúc viết một kiểu: 'category' = một bài chung, 'each' = mỗi sản phẩm một bài.
  let mode = 'category';
  const eachCache = new Map(); // bài của mọi sản phẩm từng mở, bỏ tích rồi tích lại vẫn còn
  const cards = new Map(); // id sản phẩm -> thẻ trong danh sách bên trái
  const selected = new Set(), visited = new Set();
  let lastCategoryAiImages = [], lastCategoryAiTitle = '';
  let categoryContext = null, categoryUrl = '';
  // Suy luận tên danh mục + website từ link category (vd macys.com/shop/womens/
  // clothing/blazers -> "Womens Clothing Blazers trên Macys") để AI viết bài
  // danh mục có ngữ cảnh đúng sản phẩm/website thay vì chỉ liệt kê tên từng
  // sản phẩm. Chỉ suy luận từ URL (không gọi thêm API), không hardcode theo
  // site cụ thể — khớp hướng tổng quát hoá category đã có sẵn trong file này.
  function describeCategoryUrl(url) {
    try {
      const u = new URL(url);
      const hostParts = u.hostname.replace(/^www\./, '').split('.');
      const website = hostParts.length >= 2 ? hostParts[hostParts.length - 2] : hostParts[0];
      const skip = new Set(['shop', 'shop-all', 'c', 'category', 'categories', 'collections', 'collection', 'products', 'product', 'sale', 'clearance', 'deals', 'browse', 'by-category', 'en', 'en-us', 'us']);
      const category = u.pathname.split('/')
        .filter(Boolean)
        .filter(seg => !/^\d+$/.test(seg) && !skip.has(seg.toLowerCase()))
        .map(seg => seg.replace(/[-_]+/g, ' ').trim())
        .filter(Boolean)
        .map(seg => seg.replace(/\b\w/g, c => c.toUpperCase()))
        .join(' ');
      const websiteLabel = website ? website.charAt(0).toUpperCase() + website.slice(1) : '';
      return { category, website: websiteLabel, label: [category, websiteLabel && ('trên ' + websiteLabel)].filter(Boolean).join(' ') };
    } catch { return null; }
  }
  // Job nền + poll — tránh giới hạn ~60s của ngrok free khi quét nhiều màu/
  // nhiều trang hoặc khi bị chặn bot phải đổi engine. Poll mỗi 3s, tối đa 10 phút.
  async function pollDealJob(jobId, signal) {
    for (let i = 0; i < 200; i++) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      // Bấm Dừng giữa lúc chờ thì thoát ngay, không đợi hết 3 giây.
      if (i > 0) await new Promise(resolve => {
        const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
        const timer = setTimeout(done, 3000);
        signal?.addEventListener('abort', done);
      });
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const res = await fetch(base + '/api/deal-job/' + encodeURIComponent(jobId), { signal });
      let job;
      try { job = await res.json(); } catch { continue; }
      if (job.status === 'done') {
        if (!job.ok) {
          const err = new Error(job.error || 'Lỗi không rõ');
          err.diag = job.diag;
          throw err;
        }
        return job.result;
      }
    }
    throw new Error('Quá 10 phút chưa xong — kiểm tra log server hoặc thử lại.');
  }

  // CDN chặn CORS thì tải lại qua proxy ảnh của server, để bản nháp không thiếu ảnh.
  async function fetchDraftImage(url) {
    try {
      const direct = await fetch(url);
      if (direct.ok !== false) return await direct.blob();
    } catch { /* thử qua server bên dưới */ }
    const proxied = await fetch(base + '/api/product-image?url=' + encodeURIComponent(url));
    if (!proxied.ok) throw new Error('Không tải được ảnh.');
    return proxied.blob();
  }

  async function saveDraft({ title, body, images, link, price }, statusEl) {
    if (!body) return;
    statusEl.textContent = 'Đang lưu…';
    try {
      const form = new FormData();
      form.append('title', title || '');
      form.append('body', body);
      if (link) form.append('link', link);
      if (price) form.append('price', price);
      for (const url of (images || []).slice(0, 30)) {
        try { form.append('images', await fetchDraftImage(url), 'image.jpg'); } catch { /* bỏ qua ảnh lỗi */ }
      }
      const response = await fetch(base + '/api/contents', { method: 'POST', body: form });
      let data;
      try { data = await response.json(); } catch { throw new Error('Server phản hồi không hợp lệ.'); }
      if (!response.ok) throw new Error(data.error || 'Không lưu được bản nháp.');
      statusEl.textContent = 'Đã lưu bản nháp #' + data.id + '.';
      return data;
    } catch (e) {
      statusEl.textContent = '❌ ' + e.message;
      return null;
    }
  }
  function renderImages(container, items) {
    container.replaceChildren();
    for (const item of items) {
      const link = document.createElement('a');
      link.href = item.src; link.target = '_blank'; link.rel = 'noopener noreferrer';
      link.title = item.title + ' — Mở ảnh';
      const img = document.createElement('img');
      img.src = item.src; img.alt = item.title; img.loading = 'lazy';
      img.addEventListener('error', () => { img.hidden = true; });
      const caption = document.createElement('span'); caption.textContent = item.title;
      link.append(img, caption); container.append(link);
    }
  }
  let statusTimer = null;
  // Thông báo ngắn cạnh "Đã chọn…" — tự xoá sau vài giây để không đọng lại.
  function flashStatus(text) {
    clearTimeout(statusTimer);
    $('status').textContent = text;
    statusTimer = setTimeout(() => { $('status').textContent = ''; }, 4000);
  }
  function update() {
    $('count').textContent = 'Đã chọn ' + selected.size + '/' + products.length;
    $('all').checked = products.length > 0 && selected.size === products.length;
    $('all').indeterminate = selected.size > 0 && selected.size < products.length;
    $('download').disabled = busy || downloading || batchRunning || !selected.size;
    $('editor-retry').disabled = editorBusy || busy || !selected.size;
    $('ai-each-count').textContent = batchRunning ? batchCurrent + '/' + batchTotal : selected.size;
    updateEachBar();
    $('go').disabled = busy || downloading || batchRunning;
    $('cancel-load').hidden = !busy;
    $('more').disabled = busy || downloading || batchRunning;
    $('more').hidden = !nextUrl;
    $('more').textContent = busy && nextUrl ? 'Đang tải trang tiếp…' : 'Tải trang tiếp';
    $('end').hidden = busy || !!nextUrl || !products.length;
    const emptyState = busy ? 'loading' : 'idle';
    if (!products.length && $('empty').dataset.state !== emptyState) {
      $('empty').dataset.state = emptyState;
      if (busy) $('empty').innerHTML = '<span class="ai-spinner"></span>Đang tải danh sách và thumbnail…';
      else $('empty').textContent = 'Dán link danh mục ở trên và bấm “Lấy danh sách” để bắt đầu.';
    }
    $('toolbar').hidden = !products.length;
    $('content').hidden = !products.length;
  }
  // Tên chung chung ("Sản phẩm", "Product"…) khi site không cho đọc tên thật
  // → lấy tạm từ slug của link sản phẩm cho dễ phân biệt các thẻ.
  const GENERIC_TITLES = /^(sản phẩm|san pham|product|item|untitled)?$/i;
  function productDisplayTitle(product) {
    const raw = String(product.title || '').trim();
    if (!GENERIC_TITLES.test(raw)) return raw;
    try {
      const slug = new URL(product.url).pathname.split('/').map(seg => { try { return decodeURIComponent(seg); } catch { return seg; } })
        .filter(seg => /[a-z]{2,}.*-.*[a-z]/i.test(seg)).sort((x, y) => y.length - x.length)[0];
      if (slug) {
        const words = slug.replace(/\.(html?|aspx?|php)$/i, '').split(/[-_+]+/).filter(w => w && !/^\d{4,}$/.test(w));
        if (words.length) { const text = words.join(' '); return text.charAt(0).toUpperCase() + text.slice(1); }
      }
    } catch {}
    return raw || 'Sản phẩm';
  }
  // Chuỗi giá thô kiểu "$179.00 $69.99 60% off" → giá bán (thấp nhất), giá
  // gốc (cao nhất) và % giảm để hiển thị gọn gàng như trang 1 sản phẩm.
  function parseCategoryPrice(text) {
    const str = String(text || '');
    // category-products.js luôn nối "<sale> · Giá gốc <gốc>" khi có giá gốc —
    // tách thẳng theo dấu này trước, vì sale có thể TỰ LÀ một khoảng giá (vd
    // "$31.50 - $41.99 · Giá gốc $70.00") mà nhánh bailout khoảng giá bên
    // dưới sẽ vô tình nuốt mất, hiện nguyên chuỗi thô thay vì sale/gốc có màu.
    const gocMatch = str.match(/^(.*?)\s*·\s*Giá gốc\s*(.+)$/);
    if (gocMatch) {
      const offMatch = str.match(/(\d{1,2})\s?%/);
      const sale = gocMatch[1].replace(/\s*\(-?\d{1,2}\s?%[^)]*\)\s*/i, ' ').trim();
      return { sale, original: gocMatch[2].trim(), off: offMatch ? offMatch[1] : '' };
    }
    // Khoảng giá "$20 – $40" không phải giá gốc/giá sale → giữ nguyên chuỗi.
    if (/\d\s*[-–—]\s*(?:[$€£¥]|US\$)?\s?\d/.test(str)) return { sale: '', original: '', off: '' };
    const amounts = [];
    const re = /(?:([$€£¥₫]|US\$|USD|VND|EUR)\s?)?(\d{1,3}(?:[.,]\d{3})*(?:[.,]\d{1,2})?|\d+(?:[.,]\d{1,2})?)(?:\s?(₫|đ|VND|USD))?/gi;
    let m;
    while ((m = re.exec(str))) {
      const cur = m[1] || m[3];
      if (!cur) continue;
      const after = str.slice(re.lastIndex, re.lastIndex + 2);
      if (/^\s?%/.test(after)) continue;
      let num = m[2];
      if (/[.,]\d{3}$/.test(num) && !/[.,]\d{1,2}$/.test(num.replace(/[.,]\d{3}$/, ''))) num = num.replace(/[.,]/g, '');
      else num = num.replace(/,(?=\d{3}\b)/g, '').replace(',', '.');
      const value = parseFloat(num);
      if (Number.isFinite(value) && value > 0) amounts.push({ value, label: m[0].trim() });
    }
    const offMatch = str.match(/(\d{1,2})\s?%/);
    if (!amounts.length) return { sale: '', original: '', off: offMatch ? offMatch[1] : '' };
    const sorted = [...amounts].sort((a, b) => a.value - b.value);
    const sale = sorted[0], original = sorted[sorted.length - 1];
    let off = offMatch ? offMatch[1] : '';
    if (!off && original.value > sale.value) off = String(Math.round((1 - sale.value / original.value) * 100));
    return { sale: sale.label, original: original.value > sale.value ? original.label : '', off: off && off !== '0' ? off : '' };
  }
  function render() {
    // Nhớ để tab "Lấy deal" quay lại đúng kết quả category thay vì xoá
    // trắng — xem product-deal.js (dealLastResult).
    if (products.length) root.dataset.dealLastResult = 'category';
    $('grid').replaceChildren(); cards.clear();
    for (const product of products) {
      const card = document.createElement('article');
      card.className = 'category-product';
      card.classList.toggle('is-selected', selected.has(product.id));
      const displayTitle = eachCache.get(product.id)?.title || productDisplayTitle(product);
      const media = document.createElement('div'); media.className = 'category-media';
      const choice = document.createElement('label'); choice.className = 'category-check';
      choice.title = 'Chọn ảnh sản phẩm này';
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox'; checkbox.checked = selected.has(product.id);
      checkbox.setAttribute('aria-label', 'Chọn ' + displayTitle);
      checkbox.addEventListener('change', () => {
        toggleProduct(product, checkbox.checked);
      });
      choice.append(checkbox);
      const link = document.createElement('a'); link.className = 'category-thumb';
      link.href = product.thumbnail; link.target = '_blank'; link.rel = 'noopener noreferrer';
      link.title = 'Mở ảnh gốc';
      // Đang viết từng sản phẩm thì bấm vào ảnh là mở bài của sản phẩm đó.
      link.addEventListener('click', event => {
        if (mode !== 'each') return;
        event.preventDefault();
        if (!selected.has(product.id)) toggleProduct(product, true);
        const entry = eachEntries.find(e => e.product.id === product.id);
        if (entry) { showEachEntry(entry); revealContent(); }
      });
      const img = document.createElement('img');
      img.src = product.thumbnail; img.alt = displayTitle; img.loading = 'lazy';
      img.addEventListener('error', () => {
        // CDN đôi khi chặn thẳng kích thước đã ép to (thực tế gặp trên
        // calvinklein.scene7.com: lỗi "illegal image size" cho wid=2000) dù
        // URL gốc (nhỏ hơn, trước khi upsize) vẫn tải được bình thường — thử
        // lại 1 lần bằng URL gốc trước khi báo lỗi hẳn.
        if (product.thumbnailFallback && img.src !== product.thumbnailFallback) {
          img.src = product.thumbnailFallback;
          link.href = product.thumbnailFallback;
          return;
        }
        link.textContent = 'Không tải được thumbnail — mở ảnh';
      });
      link.append(img);
      const parsed = parseCategoryPrice(product.price);
      media.append(link, choice);
      if (parsed.off) {
        const badge = document.createElement('span'); badge.className = 'category-off';
        badge.textContent = '-' + parsed.off + '%'; media.append(badge);
      }
      const state = document.createElement('span'); state.className = 'category-ai-each-badge category-card-state'; state.hidden = true;
      media.append(state);
      const title = document.createElement('a');
      title.className = 'category-title'; title.textContent = displayTitle; title.title = displayTitle;
      title.href = product.url; title.target = '_blank'; title.rel = 'noopener noreferrer';
      const price = document.createElement('div'); price.className = 'category-price';
      price.title = product.price || '';
      if (parsed.sale) {
        const sale = document.createElement('span'); sale.className = 'category-sale'; sale.textContent = parsed.sale;
        price.append(sale);
        if (parsed.original) {
          const orig = document.createElement('s'); orig.className = 'category-original'; orig.textContent = parsed.original;
          price.append(orig);
        }
      } else {
        price.textContent = product.price || 'Chưa đọc được giá';
      }
      const go = document.createElement('button'); go.type = 'button'; go.className = 'category-go';
      go.innerHTML = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M5 12h14M13 6l6 6-6 6"/></svg>';
      const goLabel = document.createElement('span'); goLabel.textContent = 'Lấy deal'; go.prepend(goLabel);
      go.setAttribute('aria-label', 'Lấy deal ' + displayTitle);
      go.addEventListener('click', () => {
        const button = root.querySelector('[data-deal-id="go"]');
        if (button.disabled) { $('error').textContent = 'Đang lấy một sản phẩm khác. Vui lòng đợi hoàn tất.'; return; }
        openProduct(product, button);
      });
      card.append(media, title, price, go); $('grid').append(card);
      cards.set(product.id, { card, checkbox, link, state, title, go });
    }
    markFetching();
    $('back-list').hidden = products.length < 2;
    $('back-list-label').textContent = 'Danh sách ' + products.length + ' sản phẩm';
    syncPosts();
    update();
  }
  // Lấy deal một sản phẩm ngay trong danh sách: vẫn ở lại danh sách, thẻ đó báo đang
  // lấy; có kết quả mới chuyển sang trang sản phẩm. Lỗi thì báo tại chỗ.
  let fetchingId = null, listScroll = 0;
  function markFetching() {
    for (const [id, { card, go }] of cards) {
      const on = id === fetchingId;
      card.classList.toggle('is-fetching', on);
      go.setAttribute('aria-busy', String(on));
      go.firstChild.textContent = on ? 'Đang lấy' : 'Lấy deal';
    }
  }
  function pageScroller() {
    for (let el = root; el; el = el.parentElement) {
      if (el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY)) return el;
    }
    return document.scrollingElement;
  }
  const scrollPage = top => { const el = pageScroller(); if (el) el.scrollTop = top; };
  function openProduct(product, button) {
    $('url').value = product.url;
    $('error').textContent = '';
    fetchingId = product.id; markFetching();
    root.addEventListener('deal:fetched', e => {
      fetchingId = null; markFetching();
      if (!e.detail.ok) {
        $('error').textContent = 'Không lấy được deal “' + product.title + '”. ' + root.querySelector('[data-deal-id="error"]').textContent.replace(/^❌\s*/, '');
        $('url').value = categoryUrl;
        return;
      }
      // Đã sang Lịch sử / Cài đặt thì không kéo về; tab "Lấy deal" sẽ mở đúng sản phẩm này.
      if (root.querySelector('#deal-category-panel').hidden) return;
      listScroll = pageScroller()?.scrollTop || 0;
      document.querySelector('[data-deal-tab="product"]').click();
      scrollPage(0);
    }, { once: true });
    button.click();
  }
  $('back-list').addEventListener('click', () => {
    $('url').value = categoryUrl;
    $('url').dispatchEvent(new Event('input'));
    root.dataset.dealLastResult = 'category';
    document.querySelector('[data-deal-tab="category"]').click();
    scrollPage(listScroll);
  });
  function toggleProduct(product, on) {
    if (on) selected.add(product.id); else selected.delete(product.id);
    const { card, checkbox } = cards.get(product.id);
    checkbox.checked = on; card.classList.toggle('is-selected', on);
    syncPosts();
    update();
  }
  function validProduct(p) {
    try {
      const u = new URL(p.url), img = new URL(p.thumbnail);
      // Từ khi quét tổng quát sang site khác (không còn khoá domain), banner/
      // ảnh lookbook quảng cáo đôi khi lẫn vào do cũng có link + ảnh lớn đi
      // kèm — nhưng luôn thiếu giá, khác hẳn sản phẩm thật. Yêu cầu có giá
      // đọc được là tín hiệu đơn giản để loại bớt banner này.
      return !!(p.id && u.protocol === 'https:' && img.protocol === 'https:' && String(p.price || '').trim());
    } catch { return false; }
  }
  // Vài site có URL sản phẩm rõ ràng (vd Macy's /shop/product/...) nhưng
  // trang sản phẩm lại có carousel gợi ý đủ 2+ sản phẩm kèm ảnh/giá — khiến
  // bước tự nhận diện bên dưới hiểu nhầm là category. Nhận ra thẳng từ URL,
  // tránh phải quét trang rồi suy luận sai.
  function isExplicitProductUrl(url) {
    try {
      const u = new URL(url);
      if (/(^|\.)macys\.com$/.test(u.hostname) && /^\/shop\/product\//i.test(u.pathname)) return true;
      // Tommy PDP URLs always end in /<slug>/<SKU-CODE>.html (vd
      // .../fair-isle-mockneck-sweater/XW10403-YA6.html) — trang này thường
      // có carousel "Complete the Look" đủ 2+ sản phẩm kèm giá, khiến bước tự
      // nhận diện bên dưới hiểu nhầm cả trang sản phẩm là 1 category.
      if (/(^|\.)tommy\.com$/.test(u.hostname) && /\/[a-z0-9]+-[a-z0-9]+\.html$/i.test(u.pathname)) return true;
      // Calvin Klein PDPs end in a SKU .html; recommendation cards must
      // not turn these product pages into categories.
      if (/(^|\.)calvinklein\.us$/.test(u.hostname) && /\/[a-z0-9]+(?:-[a-z0-9]+)*\.html$/i.test(u.pathname)) return true;
      // Belk PDP URLs always look like /p/<slug>/<SKU-CODE>.html (vd
      // /p/belk-beauty-must-have-scent-discovery-for-her/5900516BLKFL26WMUSTHAVS.html)
      // — trang này có khối "Frequently bought together"/gợi ý kèm giá đủ 2+
      // sản phẩm, khiến bước tự nhận diện bên dưới hiểu nhầm cả trang sản
      // phẩm là 1 category (thực tế gặp: link discovery set bị lấy nhầm
      // thành danh mục 2 "sản phẩm").
      if (/(^|\.)belk\.com$/.test(u.hostname) && /^\/p\/[^/]+\/[a-z0-9]+\.html$/i.test(u.pathname)) return true;
      return false;
    } catch { return false; }
  }
  // Read fresh data without rendering the manual category picker.
  window.extractQuickPostCategory = async function(url) {
    if (busy || downloading || batchRunning) throw new Error('Đang xử lý danh mục khác. Hãy đợi hoàn tất.');
    const parsed = new URL(url);
    // Macy’s product URLs are explicit; do not confuse recommendation cards with a category.
    if (isExplicitProductUrl(url)) return null;
    const knownCategory = /(^|\.)macys\.com$/.test(parsed.hostname) && /^\/shop\//i.test(parsed.pathname);
    const response = await fetch(base + '/api/get-category', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url,
        engine: root.querySelector('input[name="engine"]:checked')?.value || 'firefox',
        proxy: root.querySelector('[data-deal-id="proxy"]')?.value.trim() || undefined }),
    });
    const start = await response.json();
    if (!response.ok || !start.jobId) throw new Error(start.error || 'Không kiểm tra được danh mục.');
    const data = await pollDealJob(start.jobId);
    if (!Array.isArray(data.products)) throw new Error('Danh sách sản phẩm không hợp lệ.');
    const items = data.products.filter(validProduct);
    if (!knownCategory && items.length < 2) return null;
    if (!items.length) throw new Error('Danh mục chưa có sản phẩm hợp lệ. Chưa gửi bài.');
    const context = describeCategoryUrl(url);
    return { images: [...new Set(items.map(p => p.thumbnail))],
      title: context?.label || 'Danh mục sản phẩm',
      categoryName: context?.category || '', website: context?.website || '' };
  };
  // Quét link khác thì các bài đang có bị bỏ: đang viết dở thì chặn, chưa lưu thì hỏi trước.
  function canLeavePosts(url) {
    if (batchRunning || eachBusy || editorBusy) {
      $('error').textContent = 'AI đang viết bài. Hãy đợi viết xong hoặc bấm Dừng rồi quét link mới.';
      return false;
    }
    const unsaved = url === categoryUrl ? 0 : unsavedPosts();
    return !unsaved || confirm('Có ' + unsaved + ' bài chưa lưu của danh mục trước. Quét link mới sẽ bỏ các bài này, tiếp tục?');
  }
  async function load(append, confirmed = false) {
    if (busy || downloading) return;
    const url = append ? nextUrl : $('url').value.trim();
    if (!url) { if (!append) $('error').textContent = 'Chưa nhập link'; return; }
    if (!append && !confirmed && !canLeavePosts(url)) return;
    // Nút Dừng nằm cạnh chỗ đang báo tiến độ: dòng dưới ô link, hoặc nút "Tải trang tiếp".
    if (append) $('more').after($('cancel-load')); else autoChecking?.append($('cancel-load'));
    busy = true; loadAbort = new AbortController(); $('error').textContent = ''; if ($('diag')) { $('diag').hidden = true; $('diag').textContent = ''; } $('status').textContent = ''; update();
    try {
      const startRes = await fetch(base + '/api/get-category', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url, engine: root.querySelector('input[name="engine"]:checked')?.value || 'firefox', proxy: root.querySelector('[data-deal-id="proxy"]')?.value.trim() || undefined }),
        signal: loadAbort.signal,
      });
      let start;
      try { start = await startRes.json(); } catch { throw new Error('Server phản hồi không hợp lệ. Hãy thử lại sau.'); }
      if (!startRes.ok || !start.jobId) throw new Error(start.error || 'Không tải được category.');
      const data = await pollDealJob(start.jobId, loadAbort.signal);
      if (!Array.isArray(data.products)) throw new Error('Danh sách sản phẩm không hợp lệ.');
      const incoming = data.products.filter(validProduct);
      if (!incoming.length) {
        const err = new Error('Chưa tìm thấy sản phẩm có thumbnail.');
        // Server CÓ tìm được sản phẩm thô, nhưng bộ lọc validProduct (đòi hỏi
        // đọc được giá) loại hết — khác hẳn nguyên nhân 'server không thấy gì'
        // (đã có diag riêng ở nhánh job.ok=false). In mẫu vài sản phẩm thô bị
        // loại để biết ngay là do thiếu giá hay lý do khác.
        if (data.products.length) {
          err.diag = {
            rawProductsFound: data.products.length,
            note: 'Server tìm được sản phẩm nhưng bị loại ở bước lọc phía trình duyệt (yêu cầu đọc được giá) — xem field price bên dưới có rỗng không.',
            samples: data.products.slice(0, 5).map(p => ({ id: p.id, title: p.title, price: p.price, thumbnail: p.thumbnail, cardHtml: p._cardHtml || '' })),
          };
        }
        throw err;
      }
      if (!append && url !== categoryUrl) { clearPosts(); mode = 'category'; }
      if (!append) { products = []; selected.clear(); visited.clear(); categoryUrl = url; categoryContext = describeCategoryUrl(url); prepareEachSettings(incoming[0].url); }
      const ids = new Set(products.map(p => p.id));
      for (const p of incoming) if (!ids.has(p.id)) { products.push(p); ids.add(p.id); selected.add(p.id); }
      visited.add(url);
      nextUrl = data.nextUrl && !visited.has(data.nextUrl) ? data.nextUrl : null;
      render();
    } catch (e) {
      if (e.name === 'AbortError') { $('error').textContent = ''; return false; }
      $('status').textContent = ''; $('error').textContent = e.message;
      // Không tìm thấy sản phẩm nào trên site mới — in luôn lý do từng link bị
      // loại (quá nhỏ, khác origin, hay không đọc được URL ảnh lazy-load) để
      // nhân viên copy gửi lại, thay vì chỉ thấy mỗi câu lỗi chung chung.
      const diagEl = $('diag');
      if (e.diag && e.diag.totalAnchors !== undefined) {
        const d = e.diag;
        const lines = [
          'Tổng <a href>: ' + d.totalAnchors + ' (bỏ qua ' + (d.skippedNav || 0) + ' link trong nav/header/footer), có <img> bên trong: ' + d.anchorsWithImg,
          'Bị loại vì ảnh quá nhỏ (<150px): ' + d.rejectedTooSmall,
          'Bị loại vì link khác domain/không hợp lệ: ' + d.rejectedCrossOriginOrInvalid,
          'Bị loại vì không đọc được URL ảnh (lazy-load dùng attribute khác): ' + d.rejectedNoThumbnailUrl,
        ];
        if (Array.isArray(d.samples) && d.samples.length) {
          lines.push('Mẫu link bị loại (xem thẻ <img> dùng attribute nào chứa URL ảnh):');
          d.samples.forEach((s, i) => {
            lines.push('  ' + (i + 1) + '. ' + s.href);
            lines.push('     class="' + s.imgClass + '"');
            lines.push('     attrs: ' + JSON.stringify(s.attrs));
          });
        }
        diagEl.textContent = lines.join('\n');
        diagEl.hidden = false;
      } else if (e.diag && e.diag.rawProductsFound !== undefined) {
        const d = e.diag;
        const lines = [
          d.note,
          'Số sản phẩm thô tìm được: ' + d.rawProductsFound,
          'Mẫu:',
          ...d.samples.flatMap((s, i) => [
            '  ' + (i + 1) + '. ' + (s.title || s.id) + ' — price=' + JSON.stringify(s.price) + ' — ' + s.thumbnail,
            ...(s.cardHtml ? ['       card html: ' + s.cardHtml] : []),
          ]),
        ];
        diagEl.textContent = lines.join('\n');
        diagEl.hidden = false;
      } else if (diagEl) {
        diagEl.hidden = true; diagEl.textContent = '';
      }
    } finally { busy = false; loadAbort = null; update(); }
  }
  $('form').addEventListener('submit', e => { e.preventDefault(); load(false); });

  // Chế độ "Tự động" (mặc định): không biết link là sản phẩm hay category nên
  // thử lấy danh sách category trước — tìm được >=2 sản phẩm thì coi là
  // category, ngược lại chuyển sang chạy lấy 1 sản phẩm (link sản phẩm chạy
  // nhầm bên category chỉ ra danh sách rỗng, dễ nhận biết hơn chiều ngược lại).
  const autoGoBtn = root.querySelector('[data-auto-go]');
  const autoStatus = root.querySelector('[data-auto-status]');
  // Trạng thái "đang kiểm tra" hiện thành dòng vòng tròn xoay dưới ô link,
  // cùng chỗ với "Đang lấy deal" (setUrlProgress ở product-deal.js).
  const autoChecking = root.querySelector('[data-auto-checking]');
  function setAutoChecking(on) {
    autoGoBtn.disabled = on;
    autoGoBtn.setAttribute('aria-busy', String(on));
    if (autoChecking) {
      autoChecking.hidden = !on;
      autoChecking.querySelector('[data-auto-label]').textContent = on ? 'Đang kiểm tra link' : '';
      autoChecking.querySelector('[data-auto-detail]').textContent = '';
    }
    if (autoStatus) autoStatus.textContent = on ? 'Đang kiểm tra link…' : '';
  }
  autoGoBtn?.addEventListener('click', async () => {
    if (busy || downloading) return;
    const autoUrl = $('url').value.trim();
    if (isExplicitProductUrl(autoUrl)) {
      document.querySelector('[data-deal-tab="product"]')?.click();
      root.querySelector('[data-deal-id="go"]')?.click();
      return;
    }
    if (autoUrl && !canLeavePosts(autoUrl)) return;
    setAutoChecking(true);
    let finished;
    try { finished = await load(false, true); } finally { setAutoChecking(false); }
    if (finished === false) return; // đã bấm Dừng thì không chuyển sang lấy một sản phẩm
    if (products.length >= 2) {
      document.querySelector('[data-deal-tab="category"]')?.click();
    } else {
      document.querySelector('[data-deal-tab="product"]')?.click();
      root.querySelector('[data-deal-id="go"]')?.click();
    }
  });
  // Thanh tiến độ của "Từng sản phẩm": đang viết đến đâu, Dừng, lưu hàng loạt. Phong
  // cách AI và giá nằm trong khung soạn của từng bài, giống bài danh mục.
  function updateEachSettings() {
    const useful = batchRunning || $('ai-each-status').textContent || !$('ai-each-save-all').hidden;
    $('each-settings').hidden = mode !== 'each' || eachEntries.length < 2 || !useful;
  }
  // Danh sách bên trái và khung viết bên phải nằm trên một trang: sản phẩm đang tích
  // đổi thì bài bên phải đổi theo, không cần bấm thêm nút nào.
  function syncPosts() {
    if (!products.length) return;
    $('workbench').dataset.mode = mode;
    $('ai-content').setAttribute('aria-pressed', String(mode === 'category'));
    $('ai-each').setAttribute('aria-pressed', String(mode === 'each'));
    $('ai-result').hidden = mode !== 'category';
    $('ai-each-list').hidden = mode !== 'each';
    $('content-empty').hidden = mode !== 'each' || selected.size > 0;
    if (mode === 'category') syncCategoryPost(); else syncEachPosts();
  }
  function setMode(next) {
    mode = next;
    syncPosts();
    update();
  }
  // Điện thoại xếp dọc: chọn sản phẩm ở trên thì cuộn xuống bài ở dưới.
  function revealContent() {
    const content = $('content');
    if (content.getBoundingClientRect().top >= root.querySelector('.category-catalog').getBoundingClientRect().bottom - 2) content.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }
  $('more').addEventListener('click', () => load(true));
  $('alert-close').addEventListener('click', () => { $('error').textContent = ''; $('diag').hidden = true; $('diag').textContent = ''; });
  $('cancel-load').addEventListener('click', () => loadAbort?.abort());
  $('all').addEventListener('change', () => {
    selected.clear(); if ($('all').checked) products.forEach(p => selected.add(p.id)); render();
  });
  // AI viết thẳng vào ô nội dung: thanh công cụ (phong cách + Viết bài) nằm
  // trên đầu ô, không còn khung kết quả riêng / nút "Dùng nội dung này".
  let editorBusy = false, editorContext = null, lastAiText = '', editorSaved = '';
  let editorStyle = 'short', editorStylePicked = false;
  const EDITOR_PLACEHOLDER = 'Chọn phong cách và giá trong bài ở trên rồi bấm Viết bài, hoặc tự nhập nội dung.';
  // usd: AI nhắc giá USD đã quét · kg/masked: khoảng giá VNĐ · final: tự nhập · '': không nhắc giá
  let editorPriceMode = 'usd', editorPriceInText = '';
  const mark = style => { $('editor-style').value = style; };
  const setEditorStatus = (text, isError) => {
    $('editor-status').textContent = text;
    $('editor-status').classList.toggle('is-error', !!isError);
  };
  // Bài đang nằm trong ô được viết với cài đặt nào. Đổi phong cách, giá USD hay sản
  // phẩm thì chỉ nhắc bấm "Viết bài", không tự gọi AI.
  let editorWritten = null;
  const editorItemsKey = () => (editorContext?.priceItems || []).map(p => p.id).join('|');
  function noteEditorChange() {
    if (editorBusy || !editorWritten) return;
    const stale = editorWritten.style !== editorStyle || editorWritten.usd !== (editorPriceMode === 'usd') || editorWritten.items !== editorItemsKey();
    setEditorStatus(stale ? 'Đã đổi lựa chọn · bấm Viết bài để áp dụng' : 'AI vừa viết · ' + ($('editor-style').selectedOptions[0]?.textContent || ''));
  }
  function updateEditorActions() {
    $('ai-result-save').disabled = $('ai-result-post').disabled = editorBusy || !$('ai-result-text').value.trim();
    $('editor-retry').classList.toggle('is-primary', !$('ai-result-text').value.trim());
  }
  $('ai-result-text').addEventListener('input', updateEditorActions);
  let openEntry = null; // bài sản phẩm đang mở
  // Ảnh, tiêu đề đi kèm bài khi lưu nháp/đăng: theo đúng các sản phẩm đã dùng để viết.
  function showEditorProducts() {
    lastCategoryAiImages = editorContext.allImages;
    lastCategoryAiTitle = editorContext.title;
    renderImages($('ai-result-images'), editorContext.items.map(p => ({ src: p.thumbnail, title: p.title })));
    $('ai-result-images-label').textContent = editorContext.label;
  }
  // Quét link danh mục khác: bài danh mục và các bài sản phẩm của link trước không còn
  // khớp danh sách mới nên bỏ hết.
  function unsavedPosts() {
    const text = $('ai-result-text').value;
    return [...eachCache.values()].filter(isUnsaved).length + (text.trim() && text !== editorSaved ? 1 : 0);
  }
  function clearPosts() {
    eachEntries = []; eachCache.clear(); dealCache.clear(); openEntry = null; editorStylePicked = false;
    $('ai-each-list').replaceChildren();
    $('ai-each-status').textContent = '';
    $('ai-result-text').value = lastAiText = editorSaved = editorPriceInText = '';
    setEditorStatus('');
    editorContext = editorWritten = null;
    $('ai-result-save-status').textContent = '';
    $('ai-result-draft-library').hidden = $('ai-result-use-for-post').hidden = true;
  }
  async function generateCategoryContent() {
    if (editorBusy || busy || !selected.size || !editorContext) return false; // đang quét link thì bài sắp bị thay
    const box = $('ai-result-text');
    const previous = box.value;
    // Người dùng đã sửa tay nội dung → hỏi trước khi AI ghi đè.
    if (previous.trim() && previous !== lastAiText && !confirm('Nội dung trong ô đã được sửa. AI viết lại sẽ ghi đè, tiếp tục?')) return false;
    editorBusy = true;
    $('editor-retry').disabled = true;
    $('editor-style').disabled = editorPrice.select.disabled = true;
    updateEditorActions();
    const written = { style: editorStyle, usd: editorPriceMode === 'usd', items: editorItemsKey() };
    box.readOnly = true;
    box.value = '';
    box.placeholder = 'AI đang viết nội dung danh mục…';
    box.classList.add('is-loading');
    box.setAttribute('aria-busy', 'true');
    setEditorStatus('AI đang viết…');
    let ok = false;
    try {
      if (usesRate(editorPriceMode)) await eachRatePending;
      // Chỉ "Giá USD" mới để AI tự nhắc giá; giá VNĐ do app tính và chèn một dòng riêng.
      const prices = editorPriceMode === 'usd' ? editorContext.captionContext.prices : [];
      const text = await window.aiSuggestFromUrls(editorContext.images, editorStyle, '', editorContext.productName, { ...editorContext.captionContext, prices });
      if (!text) throw new Error('AI không trả về nội dung');
      const placed = window.dealPriceTools?.place(text, '', editorPriceText(), true) || { text, inText: '' };
      editorPriceInText = placed.inText;
      box.value = lastAiText = placed.text;
      editorWritten = written;
      showEditorProducts();
      $('ai-result-save-status').textContent = '';
      $('ai-result-draft-library').hidden = $('ai-result-use-for-post').hidden = true;
      const styleLabel = $('editor-style').selectedOptions[0]?.textContent || '';
      setEditorStatus('AI vừa viết · ' + styleLabel);
      ok = true;
    } catch (error) {
      box.value = previous;
      setEditorStatus('Không tạo được nội dung: ' + error.message, true);
    } finally {
      editorBusy = false;
      box.readOnly = false;
      updateEditorActions();
      box.placeholder = EDITOR_PLACEHOLDER;
      box.classList.remove('is-loading');
      box.setAttribute('aria-busy', 'false');
      $('editor-retry').disabled = false;
      $('editor-style').disabled = editorPrice.select.disabled = false;
      // Đổi sản phẩm trong lúc AI viết; không đổi thì giữ thông báo xong/lỗi vừa hiện.
      if (products.filter(p => selected.has(p.id)).map(p => p.id).join('|') !== written.items) syncPosts();
      update();
    }
    return ok;
  }
  $('editor-style').addEventListener('change', () => {
    editorStyle = $('editor-style').value; editorStylePicked = true;
    noteEditorChange();
  });
  $('editor-retry').addEventListener('click', generateCategoryContent);
  $('ai-content').addEventListener('click', () => setMode('category'));
  $('ai-each').addEventListener('click', () => setMode('each'));
  function syncCategoryPost() {
    if (editorBusy) return;
    const items = products.filter(p => selected.has(p.id));
    // Lần viết đầu dùng kiểu đã chọn ở dòng "Đăng nhanh tới"; sau đó theo ô chọn trong khung soạn.
    if (!lastAiText && !editorStylePicked) { editorStyle = window.dealDefaultStyle?.() || 'short'; mark(editorStyle); }
    const images = items.map(p => p.thumbnail).slice(0, 5);
    const names = items.slice(0, 5).map(p => p.title);
    const contextLabel = categoryContext?.label ? categoryContext.label + ' — ' : '';
    const productName = contextLabel + 'Danh mục gồm ' + items.length + ' sản phẩm: ' + names.join('; ') + (items.length > names.length ? '…' : '');
    editorContext = {
      images, productName, items: items.slice(0, 5), priceItems: items,
      captionContext: {
        type: 'category', categoryName: categoryContext?.category || '', website: categoryContext?.website || '',
        // Giá thật đã quét được của các sản phẩm dùng để viết bài (vd "$36.00 (-25%) ·
        // Giá gốc $48.00") — cho AI dữ liệu thật để nhắc mức giá/sale, không phải bịa.
        prices: items.slice(0, 5).map(p => p.price).filter(Boolean),
      },
      // AI chỉ cần xem 5 ảnh đại diện để viết nội dung, nhưng bài đăng/bản
      // nháp lưu lại nên có đủ ảnh của các sản phẩm đã chọn — giới hạn 30 cho
      // khớp với giới hạn upload hiện có của /api/contents (server/index.js).
      allImages: items.map(p => p.thumbnail).slice(0, 30),
      title: 'Nội dung danh mục (' + items.length + ' sản phẩm)',
      label: 'Ảnh gửi AI: ' + images.length + '/' + items.length + ' sản phẩm đã chọn',
    };
    if (editorWritten) noteEditorChange();
    else {
      showEditorProducts();
      $('ai-result-text').placeholder = EDITOR_PLACEHOLDER;
      setEditorStatus('');
    }
    updateEditorActions();
    updateEditorPriceBar();
  }
  // Lưu bản nháp + hiện 2 lối tắt sau đó, giống trang "Lấy deal" từng sản
  // phẩm — cần nạp item vừa lưu vào cache _contentItems thì openContentModal
  // mới tìm thấy (hàm đó no-op âm thầm nếu item chưa có trong cache).
  function cacheDraft(data) {
    if (typeof _contentItems === 'undefined') return;
    _contentItems = _contentItems.filter(c => c.id !== data.id);
    _contentItems.push(data);
  }
  async function saveCategoryDraft() {
    const body = $('ai-result-text').value;
    const data = await saveDraft({ title: lastCategoryAiTitle, body, images: lastCategoryAiImages },
      $('ai-result-save-status'));
    if (!data) return null;
    editorSaved = body;
    cacheDraft(data);
    $('ai-result-draft-library').href = base + '/?page=drafts&draft=' + encodeURIComponent(data.id);
    $('ai-result-draft-library').hidden = false;
    $('ai-result-use-for-post').hidden = false;
    $('ai-result-use-for-post').onclick = () => { if (typeof useContent === 'function') useContent(data.id); };
    return data;
  }
  $('ai-result-save').addEventListener('click', saveCategoryDraft);
  $('ai-result-post').addEventListener('click', async () => {
    const data = await saveCategoryDraft();
    if (!data) return;
    try {
      if (typeof openContentModal !== 'function') throw new Error('Không có popup đăng bài');
      await openContentModal(data.id, true);
    } catch {
      $('ai-result-save-status').textContent = 'Đã lưu bản nháp #' + data.id + ' nhưng chưa mở được cửa sổ đăng bài. Bấm "Mở bản nháp" để tiếp tục.';
    }
  });
  async function openDraftLink(event) {
    if (typeof switchPage !== 'function') return;
    event.preventDefault();
    const id = Number(new URL(event.currentTarget.href).searchParams.get('draft'));
    await switchPage('drafts');
    if (Number.isSafeInteger(id) && id > 0 && typeof openContentModal === 'function') await openContentModal(id);
  }
  $('ai-result-draft-library').addEventListener('click', openDraftLink);
  function validDealImages(list) {
    return (Array.isArray(list) ? list : []).filter(src => {
      try { return ['http:', 'https:'].includes(new URL(src).protocol); } catch { return false; }
    });
  }
  // Mỗi sản phẩm là 1 thẻ: ảnh bên trái, tên/giá/bài viết/nút bên phải. Trạng
  // thái (ready | waiting | loading | done | error | stopped) nằm ở data-state của thẻ.
  const EACH_STATES = { ready: 'Chưa viết', waiting: 'Đang chờ', loading: 'Đang viết', done: 'Đã viết', saved: 'Đã lưu', error: 'Bị lỗi', stopped: 'Đã dừng' };
  const el = (tag, className, text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    if (tag === 'button') node.type = 'button';
    return node;
  };
  // ===== Phong cách AI + giá trong bài cho "Viết từng sản phẩm" =====
  const STYLE_OPTIONS = [['short', 'Ngắn gọn', 'Vài dòng, vào thẳng ý chính'], ['detailed', 'Chi tiết', 'Nêu lợi ích, kêu gọi mua hàng'], ['custom', 'Tùy chỉnh', 'Viết theo Giọng văn AI đã lưu trong Cài đặt']];
  const RATE_PRICES = [['kg', 'Giá + kg', 'Ví dụ: 4.560K + kg'], ['masked', 'Giá xxx', 'Ví dụ: 4.xxx']];
  const EACH_SETTINGS_KEY = 'xeko-category-each-settings';
  let eachStyle = 'short', eachStylePicked = false, eachPrice = '', eachGroup = 'ctv', eachBrand = '';
  let eachRate = null, eachRateUrl = '', eachRateRequest = 0, eachRatePending = Promise.resolve();
  try {
    const saved = JSON.parse(localStorage.getItem(EACH_SETTINGS_KEY)) || {};
    if (['kg', 'masked'].includes(saved.price)) eachPrice = saved.price;
    if (saved.group === 'retail') eachGroup = 'retail';
    eachBrand = String(saved.brand || '');
  } catch { /* dùng mặc định */ }
  function saveEachSettings() {
    try { localStorage.setItem(EACH_SETTINGS_KEY, JSON.stringify({ price: eachPrice, group: eachGroup, brand: eachBrand })); } catch {}
  }
  function choiceGroup(label, options, onPick) {
    const group = el('div', 'ai-inline-styles');
    group.setAttribute('role', 'group'); group.setAttribute('aria-label', label);
    for (const [value, text, title] of options) {
      const button = el('button', 'ai-inline-style', text);
      button.dataset.value = value; button.title = title;
      button.addEventListener('click', () => onPick(value));
      group.append(button);
    }
    return group;
  }
  function markChoice(group, value) {
    for (const button of group.children) {
      button.classList.toggle('active', button.dataset.value === value);
      button.setAttribute('aria-pressed', String(button.dataset.value === value));
    }
  }
  function settingField(label, control, parent) {
    const wrap = el(control.matches('select, input') ? 'label' : 'div', 'category-each-field');
    wrap.append(el('span', 'category-each-label', label), control);
    parent.append(wrap);
    return control;
  }
  function choiceSelect(label, options, onPick, parent) {
    const select = el('select');
    for (const [value, text, title] of options) {
      const option = el('option', '', text); option.value = value; option.title = title || '';
      select.append(option);
    }
    select.addEventListener('change', () => onPick(select.value));
    return settingField(label, select, parent);
  }
  // Loại khách + Brand + Tỷ giá gom vào một ô, luôn hiện cạnh Giá trong bài. Bài
  // danh mục và bài từng sản phẩm dùng chung một tỷ giá nên phải đồng bộ với nhau.
  const usesRate = mode => ['kg', 'masked'].includes(mode);
  const rateMenus = [];
  const CUSTOMER_GROUPS = [['retail', 'Khách lẻ', ''], ['ctv', 'Khách CTV', '']];
  const pickGroup = value => { eachGroup = value; saveEachSettings(); loadEachRate(); update(); };
  function brandControl(parent) {
    const brand = settingField('Brand', el('select'), parent);
    brand.addEventListener('change', () => { eachBrand = brand.value; saveEachSettings(); loadEachRate(); });
    return brand;
  }
  function rateControl(parent) {
    const rate = settingField('1 USD =', el('input'), parent); rate.type = 'text'; rate.inputMode = 'numeric'; rate.autocomplete = 'off';
    rate.addEventListener('input', () => {
      eachRateRequest++; // số nhập tay được ưu tiên hơn kết quả đang tra
      setRateInputs(rate.value, 'Nhập tỷ giá', rate);
      setEachRate(parseInt(rate.value.replace(/\D/g, ''), 10) || null);
    });
    return rate;
  }
  function createRateMenu() {
    const menu = el('details', 'category-each-rate'), summary = el('summary'), panel = el('div', 'category-each-pop');
    menu.append(summary, panel);
    const group = settingField('Loại khách', choiceGroup('Loại khách tính tỷ giá', CUSTOMER_GROUPS, pickGroup), panel);
    group.parentElement.classList.add('ai-inline-bar');
    const brand = brandControl(panel), rate = rateControl(panel);
    document.addEventListener('click', event => { if (!menu.contains(event.target)) menu.open = false; });
    menu.addEventListener('keydown', event => { if (event.key === 'Escape') { menu.open = false; summary.focus(); } });
    rateMenus.push({ brand, rate, markGroup: () => markChoice(group, eachGroup), summary });
    return menu;
  }
  function setRateInputs(value, placeholder, typing) {
    for (const { rate } of rateMenus) { rate.placeholder = placeholder; if (rate !== typing) rate.value = value; }
  }
  // Các bài sản phẩm dùng chung một ô Tỷ giá, đặt vào khung soạn của bài đang mở.
  const eachRateMenu = createRateMenu();
  // ===== Giá trong bài danh mục: khoảng giá của các sản phẩm đã chọn =====
  const editorPrice = (() => {
    const fields = $('editor-fields');
    const select = choiceSelect('Giá trong bài', [['', 'Không kèm', 'Bài không nhắc giá'], ['usd', 'Giá USD', 'AI nhắc giá USD và mức giảm đã quét được'],
      ...RATE_PRICES, ['final', 'Giá về tay', 'Tự nhập con số']], pickEditorPrice, fields);
    const input = el('input', 'deal-final-price');
    input.type = 'text'; input.autocomplete = 'off'; input.maxLength = 30;
    input.placeholder = 'Ví dụ: từ 490K'; input.setAttribute('aria-label', 'Giá về tay cho bài danh mục');
    input.addEventListener('input', () => { syncEditorPrice(); updateEditorPriceBar(); });
    const preview = el('span', 'deal-price-preview'); preview.setAttribute('aria-live', 'polite');
    fields.append(input);
    const menu = createRateMenu();
    fields.append(menu);
    fields.after(preview);
    return { select, input, preview };
  })();
  // Mọi giá USD bán ra của một sản phẩm, kể cả khi là khoảng "$20 - $40"; tiền tệ khác thì bỏ qua.
  function usdPrices(text) {
    const sale = parseCategoryPrice(text).sale || (String(text || '').includes('Giá gốc') ? '' : String(text || '').replace(/\(?-?\d+\s?%[^)]*\)?/g, ''));
    if (/[€£¥₫đ]|vnd|eur/i.test(sale)) return [];
    return (sale.match(/\d[\d.,]*/g) || []).map(n => parseFloat(n.replace(/,/g, ''))).filter(n => n > 0);
  }
  function editorPriceText() {
    const tools = window.dealPriceTools;
    if (!tools || !editorPriceMode || editorPriceMode === 'usd') return '';
    if (editorPriceMode === 'final') return tools.text('final', null, editorPrice.input.value) || '';
    const usd = (editorContext?.priceItems || []).flatMap(p => usdPrices(p.price));
    if (!usd.length || !eachRate) return '';
    const [low, high] = [Math.min(...usd), Math.max(...usd)].map(n => tools.text(editorPriceMode, Math.round(n * eachRate), ''));
    return low === high ? low : low.replace(' + kg', '') + ' - ' + high;
  }
  function syncEditorPrice() {
    // Bài có giá USD nằm trong câu thì phải viết lại mới thay được, không chèn thêm giá VNĐ.
    if (editorBusy || !lastAiText || editorPriceMode === 'usd' || editorWritten?.usd || !window.dealPriceTools) return;
    const box = $('ai-result-text'), before = box.value;
    const result = window.dealPriceTools.place(before, editorPriceInText, editorPriceText(), true);
    if (!result) { setEditorStatus('Giá nằm liền trong câu · sửa tay hoặc bấm Viết bài để bỏ'); return; }
    editorPriceInText = result.inText;
    if (result.text === before) return;
    box.value = result.text;
    if (lastAiText === before) lastAiText = result.text; // chỉ đổi giá thì chưa tính là sửa tay
  }
  function pickEditorPrice(value) {
    if (editorBusy || value === editorPriceMode) return;
    editorPriceMode = value;
    noteEditorChange();
    syncEditorPrice(); // các kiểu giá VNĐ đổi ngay trong bài, không cần gọi AI
    updateEditorPriceBar();
    if (value === 'final') editorPrice.input.focus();
  }
  function updateEditorPriceBar() {
    const { select, input, preview } = editorPrice;
    const text = editorPriceText();
    select.value = editorPriceMode;
    input.hidden = editorPriceMode !== 'final';
    preview.hidden = !usesRate(editorPriceMode); // giá về tay đã thấy ngay ở ô nhập
    preview.textContent = text || (eachRate ? 'Không đọc được giá' : 'Chưa có tỷ giá');
  }
  function setEachRate(value) {
    eachRate = value;
    for (const entry of eachEntries) syncEachPrice(entry);
    syncEditorPrice();
    updateEachBar();
  }
  function prepareEachSettings(url) {
    if (!eachStylePicked) eachStyle = window.dealDefaultStyle?.() || 'short';
    eachRateUrl = url;
    // Danh sách Brand do product-deal.js nạp sẵn vào ô Brand của trang sản phẩm.
    const source = root.querySelector('[data-deal-id="brand"]');
    if (source?.options.length) {
      for (const { brand } of rateMenus) {
        brand.replaceChildren(...[...source.options].map(option => option.cloneNode(true)));
        brand.value = eachBrand;
        if (!brand.value) brand.value = source.value;
      }
      eachBrand = rateMenus[0].brand.value;
    }
    for (const { brand } of rateMenus) brand.parentElement.hidden = !brand.options.length;
    loadEachRate();
  }
  function loadEachRate() {
    const request = ++eachRateRequest;
    setRateInputs('', 'Đang tra…');
    setEachRate(null);
    eachRatePending = (async () => {
      let rate = null;
      try {
        const response = await fetch(base + '/api/exchange-rate?website=' + encodeURIComponent(new URL(eachRateUrl).hostname)
          + '&group=' + eachGroup + (eachBrand ? '&brand=' + encodeURIComponent(eachBrand) : ''));
        rate = Number((await response.json())?.rate) || null;
      } catch { /* để nhập tay */ }
      if (request !== eachRateRequest) return;
      setRateInputs(rate ? rate.toLocaleString('vi-VN') : '', 'Nhập tỷ giá');
      setEachRate(rate);
    })();
  }
  // Giá USD để quy đổi: giá ở danh sách, không có số rõ ràng thì lấy giá ở trang
  // sản phẩm. Khoảng giá hoặc tiền tệ khác thì bỏ qua, không đoán.
  function usdPrice(text) {
    const sale = parseCategoryPrice(text).sale;
    if (!sale || /[€£¥₫đ]|vnd|eur/i.test(sale)) return null;
    const numbers = sale.match(/\d[\d.,]*/g) || [];
    return numbers.length === 1 ? parseFloat(numbers[0].replace(/,/g, '')) || null : null;
  }
  const eachUsd = entry => usdPrice(entry.product.price) ?? usdPrice(entry.dealPrice);
  function eachAmount(entry) {
    const usd = eachUsd(entry);
    return usd && eachRate ? Math.round(usd * eachRate) : null;
  }
  // Giá VNĐ hiện cạnh giá USD, luôn có dù bài không kèm giá. Khoảng giá thì hiện cả hai đầu.
  function eachVndText(entry) {
    const listed = usdPrices(entry.product.price), usd = listed.length ? listed : [eachUsd(entry)].filter(Boolean);
    if (!usd.length || !eachRate) return '';
    const [low, high] = [Math.min(...usd), Math.max(...usd)].map(n => Math.round(n * eachRate).toLocaleString('vi-VN'));
    return (low === high ? low : low + ' - ' + high) + ' VNĐ';
  }
  const eachPriceText = entry => window.dealPriceTools?.text(entry.priceMode, eachAmount(entry), entry.finalInput.value) || '';
  // Đưa giá đang chọn vào bài đã viết ngay, không cần gọi lại AI.
  function syncEachPrice(entry) {
    if (entry.state !== 'done' || !window.dealPriceTools) return;
    const before = entry.textarea.value;
    const result = window.dealPriceTools.place(before, entry.priceInText, eachPriceText(entry), true);
    if (!result) { entry.saveStatus.textContent = 'Giá nằm liền trong câu · sửa tay hoặc bấm Viết bài để bỏ.'; return; }
    entry.priceInText = result.inText;
    if (result.text === before) return;
    entry.textarea.value = result.text;
    if (entry.aiText === before) entry.aiText = result.text; // chỉ đổi giá thì chưa tính là sửa tay
    entry.saveStatus.textContent = '';
  }
  function updateEachChoices(entry) {
    entry.styleSelect.value = entry.style;
    entry.priceSelect.value = entry.priceMode;
    // Chưa có tỷ giá vẫn chọn được, vì chọn rồi ô Tỷ giá mới hiện ra để nhập.
    const noUsd = !eachUsd(entry), text = eachPriceText(entry);
    entry.styleSelect.disabled = batchRunning || eachBusy;
    const many = eachEntries.length > 1, sharing = eachEntries.filter(e => !e.custom && e !== entry).length + 1;
    entry.shareField.hidden = !many;
    entry.shareBox.checked = !entry.custom;
    entry.shareBox.disabled = batchRunning || eachBusy;
    entry.shareText.textContent = 'Áp dụng cho ' + sharing + ' bài';
    const count = writeTargets(entry).length;
    entry.rewriteText.textContent = count > 1 ? 'Viết ' + count + ' bài' : entry.state === 'error' ? 'Thử lại' : 'Viết bài';
    entry.rewrite.classList.toggle('is-primary', count > 0);
    // Chọn cho mọi bài thì không khoá theo giá của riêng bài đang mở.
    const locked = noUsd && (entry.custom || !many);
    for (const option of entry.priceSelect.options) {
      if (!usesRate(option.value)) continue;
      option.disabled = locked;
      option.title = locked ? 'Cần có giá sale rõ ràng' : '';
    }
    entry.finalInput.hidden = entry.priceMode !== 'final';
    entry.pricePreview.hidden = !usesRate(entry.priceMode);
    entry.pricePreview.textContent = text || (eachRate ? 'Không đọc được giá' : 'Chưa có tỷ giá');
  }
  const isEdited = entry => !!entry.textarea.value.trim() && entry.textarea.value !== entry.aiText;
  const confirmEachOverwrite = entry => !isEdited(entry) || confirm('Nội dung trong ô đã được sửa. AI viết lại sẽ ghi đè, tiếp tục?');
  const isPending = entry => ['ready', 'stopped', 'error'].includes(entry.state);
  // Bấm nút trong khung soạn thì viết những bài nào: bài chưa viết hoặc đã đổi phong cách,
  // trong nhóm dùng chung lựa chọn với bài đang mở. Rỗng = chỉ viết lại bài đang mở.
  function writeTargets(entry) {
    const needs = e => isPending(e) || e.state === 'done' && !!e.writtenStyle && e.style !== e.writtenStyle;
    if (!needs(entry)) return [];
    return entry.custom ? [entry] : eachEntries.filter(e => !e.custom && needs(e));
  }
  const isUnsaved = entry => entry.state === 'done' && !!entry.textarea.value.trim() && entry.savedBody !== entry.textarea.value;
  function setEachState(entry, state, message, quiet) {
    entry.state = state;
    entry.row.dataset.state = state;
    const running = state === 'loading' || state === 'waiting';
    entry.loading.hidden = !message;
    entry.loading.replaceChildren();
    if (state === 'loading') entry.loading.append(el('span', 'ai-spinner'));
    entry.loading.append(el('span', '', message || ''));
    entry.textarea.readOnly = running;
    entry.textarea.classList.toggle('is-loading', state === 'loading');
    entry.textarea.setAttribute('aria-busy', String(state === 'loading'));
    entry.textarea.placeholder = state === 'loading' ? 'AI đang viết nội dung…' : state === 'waiting' ? 'Chờ tới lượt…' : EDITOR_PLACEHOLDER;
    if (!quiet) updateEachBar();
  }
  function updateEachBar() {
    const finished = eachEntries.filter(e => e.state === 'done' || e.state === 'error').length;
    $('ai-each-bar').hidden = !eachEntries.length;
    $('ai-each-progress').hidden = !batchRunning;
    $('ai-each-progress').max = eachEntries.length || 1;
    $('ai-each-progress').value = finished;
    $('ai-each-stop').hidden = !batchRunning;
    $('ai-each-stop').disabled = batchCancelled;
    $('ai-each-stop').textContent = batchCancelled ? 'Đang dừng…' : 'Dừng';
    const shown = openEntry || eachEntries[0];
    if (shown && eachRateMenu.parentElement !== shown.fields) shown.fields.append(eachRateMenu);
    for (const { brand, rate, markGroup, summary } of rateMenus) {
      if (brand.value !== eachBrand) brand.value = eachBrand;
      const rateText = eachRate ? eachRate.toLocaleString('vi-VN') : rate.placeholder === 'Đang tra…' ? '…' : 'chưa có';
      summary.textContent = window.dealRateSummary?.(rateText, eachGroup, brand.selectedOptions[0]?.textContent) || 'Tỷ giá ' + rateText;
      markGroup();
    }
    updateEditorPriceBar();
    updatePager();
    const unsaved = eachEntries.filter(isUnsaved).length;
    $('ai-each-save-all').hidden = batchRunning || eachEntries.length < 2 || !unsaved;
    $('ai-each-save-all').textContent = 'Lưu ' + unsaved + ' bản nháp';
    updateEachSettings();
    for (const entry of eachEntries) {
      updateEachChoices(entry);
      const label = entry.state === 'done' && entry.savedBody === entry.textarea.value ? 'saved' : entry.state;
      entry.vnd.textContent = eachVndText(entry);
      entry.imageNote.textContent = entry.state === 'loading' ? '' : IMAGE_NOTES[entry.imageSource];
      entry.badge.textContent = EACH_STATES[label]; entry.badge.dataset.badge = label;
      entry.rewrite.disabled = batchRunning || eachBusy || busy;
      entry.saveBtn.disabled = entry.saving || !isUnsaved(entry);
      entry.saveBtn.textContent = entry.savedBody && entry.savedBody === entry.textarea.value ? 'Đã lưu' : 'Lưu bản nháp';
      entry.postBtn.disabled = entry.saving || entry.state !== 'done' || !entry.textarea.value.trim();
    }
    // Thẻ bên trái báo bài nào đã viết, đang viết và bài nào đang mở.
    for (const [id, { card, link, state }] of cards) {
      const entry = mode === 'each' ? eachCache.get(id) : null, badge = entry?.badge.dataset.badge;
      state.hidden = !badge || badge === 'ready' || !selected.has(id);
      if (!state.hidden) { state.textContent = EACH_STATES[badge]; state.dataset.badge = badge; }
      card.classList.toggle('is-open', !!entry && entry === openEntry);
      link.title = mode === 'each' ? 'Mở bài của sản phẩm này' : 'Mở ảnh gốc';
    }
  }
  // Qua lại giữa các bài mà không cần tìm thẻ bên trái.
  function updatePager() {
    const index = eachEntries.indexOf(openEntry);
    $('pager').hidden = mode !== 'each' || eachEntries.length < 2;
    $('pager-index').textContent = 'Bài ' + (index + 1);
    $('pager-total').textContent = eachEntries.length;
    $('pager-prev').disabled = index <= 0;
    $('pager-next').disabled = index === eachEntries.length - 1;
  }
  for (const [key, offset] of [['pager-prev', -1], ['pager-next', 1]]) {
    $(key).addEventListener('click', () => {
      const target = eachEntries[eachEntries.indexOf(openEntry) + offset];
      if (target) showEachEntry(target);
    });
  }
  // Mỗi lúc chỉ hiện một bài sản phẩm.
  function showEachEntry(entry) {
    openEntry = entry;
    updateEachBar();
    for (const other of eachEntries) other.row.hidden = other !== entry;
    // Chỉ cuộn trong danh sách bên trái, không kéo cả trang.
    const list = root.querySelector('.category-catalog .category-panel-scroll'), card = entry && cards.get(entry.product.id)?.card;
    if (!card) return;
    const area = list.getBoundingClientRect(), box = card.getBoundingClientRect();
    if (box.top < area.top || box.bottom > area.bottom) list.scrollTop += box.top - area.top - 12;
  }
  function setEachTitle(entry, title) {
    entry.title = title;
    const card = cards.get(entry.product.id);
    if (card) card.title.textContent = card.title.title = title;
    entry.heading.textContent = title;
    entry.heading.title = title;
    entry.textarea.setAttribute('aria-label', 'Nội dung bài viết — ' + title);
  }
  // Deal đã lấy bằng nút "Lấy deal" (theo link sản phẩm): viết bài dùng luôn, khỏi lấy lại.
  const dealCache = new Map();
  function applyDeal(entry, data) {
    const images = validDealImages(data?.images).slice(0, 5);
    if (!images.length) return false;
    entry.images = images; entry.imageSource = 'deal';
    entry.dealPrice = String(data.price || '');
    if (GENERIC_TITLES.test(entry.title)) setEachTitle(entry, dealTitle(data) || entry.title);
    renderEachImages(entry, images);
    return true;
  }
  root.addEventListener('deal:fetched', ({ detail }) => {
    const p = detail.ok && products.find(item => item.url === detail.url);
    if (!p || !validDealImages(detail.data?.images).length) return;
    dealCache.set(p.url, detail.data);
    const entry = eachCache.get(p.id);
    if (entry && entry.state !== 'loading') { applyDeal(entry, detail.data); updateEachBar(); }
  });
  const IMAGE_NOTES = {
    '': 'Bấm Viết bài sẽ tự lấy thêm ảnh sản phẩm',
    category: 'Chỉ có 1 ảnh từ danh mục vì chưa lấy được ảnh ở trang sản phẩm. Bấm “Lấy deal” ở thẻ sản phẩm để thử lại.',
    deal: '',
  };
  function renderEachImages(entry, sources) {
    entry.gallery.replaceChildren(...sources.map((src, i) => {
      const link = el('a', 'category-ai-each-shot');
      link.href = src; link.target = '_blank'; link.rel = 'noopener noreferrer';
      link.title = 'Mở ảnh gốc'; link.setAttribute('aria-label', 'Mở ảnh ' + (i + 1));
      const img = el('img'); img.src = src; img.alt = ''; img.loading = 'lazy';
      img.addEventListener('error', () => {
        const fallback = entry.product.thumbnailFallback;
        if (fallback && src === entry.product.thumbnail && img.src !== fallback) img.src = link.href = fallback;
        else link.hidden = true;
      });
      link.append(img);
      return link;
    }), entry.imageNote);
  }
  // Lưu lại đúng 1 lần cho mỗi phiên bản nội dung: bấm "Đăng bài" sau khi đã
  // lưu thì dùng lại bản nháp cũ, không tạo trùng.
  async function saveEachEntry(entry) {
    const body = entry.textarea.value;
    if (entry.savedBody === body && entry.savedData) return entry.savedData;
    if (entry.saving) return null;
    entry.saving = true; updateEachBar();
    const p = entry.product;
    const data = await saveDraft({ title: entry.title, body, images: entry.images.length ? entry.images : [p.thumbnail], link: p.url, price: p.price }, entry.saveStatus);
    entry.saving = false;
    if (data) {
      entry.savedBody = body; entry.savedData = data;
      cacheDraft(data);
      entry.draftLink.href = base + '/?page=drafts&draft=' + encodeURIComponent(data.id);
      entry.draftLink.hidden = false;
    }
    updateEachBar();
    return data;
  }
  function createEachEntry(p) {
    const entry = { product: p, images: [], imageSource: '', imageNote: el('span', 'category-ai-each-image-note'), state: 'ready', saving: false, savedBody: null, savedData: null, aiText: '',
      style: eachStyle, writtenStyle: '', custom: false, priceMode: eachPrice, priceInText: '', dealPrice: '' };
    const row = entry.row = el('article', 'category-ai-each-item');
    const gallery = entry.gallery = el('div', 'category-ai-each-gallery');
    gallery.setAttribute('role', 'group'); gallery.setAttribute('aria-label', 'Ảnh sản phẩm dùng tạo bài');

    const head = el('div', 'category-ai-each-head');
    const heading = entry.heading = el('a', 'category-ai-each-title');
    heading.href = p.url; heading.target = '_blank'; heading.rel = 'noopener noreferrer';
    entry.badge = el('span', 'category-ai-each-badge');
    head.append(heading, entry.badge);
    const price = el('div', 'category-price');
    const parsed = parseCategoryPrice(p.price);
    if (parsed.sale) {
      price.append(el('span', 'category-sale', parsed.sale));
      if (parsed.original) price.append(el('s', 'category-original', parsed.original));
      if (parsed.off) price.append(el('span', 'category-ai-each-off', '-' + parsed.off + '%'));
    } else price.textContent = p.price || '';
    entry.vnd = el('span', 'category-ai-each-vnd'); entry.vnd.title = 'Giá VNĐ theo tỷ giá đang chọn';
    price.append(entry.vnd);

    const loading = entry.loading = el('div', 'category-ai-each-loading');

    const editor = entry.editor = el('div', 'ai-inline-box category-ai-each-editor');
    const fields = entry.fields = el('div', 'category-each-fields');
    entry.styleSelect = choiceSelect('Phong cách AI', STYLE_OPTIONS, value => {
      if (entry.custom) entry.style = value;
      else {
        eachStyle = value; eachStylePicked = true;
        for (const other of eachEntries) if (!other.custom) other.style = value;
      }
      updateEachBar(); // bấm Viết bài mới gọi AI
    }, fields);
    entry.priceSelect = choiceSelect('Giá trong bài', [['', 'Không kèm'], ...RATE_PRICES, ['final', 'Giá về tay', 'Tự nhập con số']], value => {
      // Giá về tay mỗi sản phẩm một khác nên chỉ áp dụng cho bài đang mở.
      if (value === 'final') entry.custom = true;
      if (entry.custom) { entry.priceMode = value; syncEachPrice(entry); }
      else {
        eachPrice = value; saveEachSettings();
        for (const other of eachEntries) if (!other.custom) { other.priceMode = value; syncEachPrice(other); }
      }
      updateEachBar();
      if (value === 'final') entry.finalInput.focus();
    }, fields);
    const finalInput = entry.finalInput = el('input', 'deal-final-price');
    finalInput.type = 'text'; finalInput.inputMode = 'decimal'; finalInput.autocomplete = 'off'; finalInput.maxLength = 30;
    finalInput.placeholder = 'Ví dụ: 4.560K'; finalInput.setAttribute('aria-label', 'Giá về tay');
    finalInput.addEventListener('input', () => { syncEachPrice(entry); updateEachBar(); });
    entry.pricePreview = el('span', 'deal-price-preview'); entry.pricePreview.setAttribute('aria-live', 'polite');
    const rewrite = entry.rewrite = el('button', 'ai-inline-retry category-ai-each-rewrite');
    rewrite.title = 'AI viết bài theo cài đặt đang chọn';
    entry.rewriteText = el('span', '', 'Viết bài');
    rewrite.append($('editor-retry').querySelector('svg').cloneNode(true), entry.rewriteText);
    rewrite.addEventListener('click', () => {
      const targets = writeTargets(entry);
      if (targets.length > 1) runEachQueue(targets);
      else if (confirmEachOverwrite(entry)) runEachSingle(entry);
    });
    fields.append(finalInput);
    const writeBar = el('div', 'ai-inline-bar category-write-bar');
    const shareField = entry.shareField = el('label', 'category-each-share'), shareBox = entry.shareBox = el('input');
    shareBox.type = 'checkbox';
    shareField.title = 'Bỏ tích để chọn phong cách và giá riêng cho bài này';
    entry.shareText = el('span');
    shareField.append(shareBox, entry.shareText);
    shareBox.addEventListener('change', () => {
      entry.custom = !shareBox.checked;
      if (!entry.custom) { entry.style = eachStyle; entry.priceMode = eachPrice; syncEachPrice(entry); }
      updateEachBar();
    });
    writeBar.append(fields, entry.pricePreview, shareField, rewrite);
    const textarea = entry.textarea = el('textarea'); textarea.rows = 5;
    // Tự nhập nội dung cũng tính là đã có bài; xoá hết thì về "Chưa viết".
    textarea.addEventListener('input', () => {
      const state = textarea.value.trim() ? 'done' : 'ready';
      if (entry.state === state) updateEachBar(); else setEachState(entry, state);
    });
    editor.append(writeBar, head, price, gallery, loading, textarea);

    const actions = entry.actions = el('div', 'category-ai-each-actions');
    const saveBtn = entry.saveBtn = el('button', '', 'Lưu bản nháp');
    const postBtn = entry.postBtn = el('button', 'is-primary', 'Đăng bài');
    postBtn.title = 'Lưu nội dung rồi chọn tài khoản, nơi đăng';
    const saveStatus = entry.saveStatus = el('span', 'category-ai-save-status');
    saveStatus.setAttribute('role', 'status');
    const draftLink = entry.draftLink = el('a', 'category-ai-each-draft', 'Mở bản nháp'); draftLink.hidden = true;
    draftLink.addEventListener('click', openDraftLink);
    saveBtn.addEventListener('click', () => saveEachEntry(entry));
    postBtn.addEventListener('click', async () => {
      const data = await saveEachEntry(entry);
      if (!data) return;
      try {
        if (typeof openContentModal !== 'function') throw new Error('Không có popup đăng bài');
        await openContentModal(data.id, true);
      } catch {
        saveStatus.textContent = 'Đã lưu bản nháp #' + data.id + ' nhưng chưa mở được cửa sổ đăng bài. Bấm "Mở bản nháp" để tiếp tục.';
      }
    });
    actions.append(saveBtn, postBtn, draftLink, saveStatus);
    row.append(editor, actions);
    renderEachImages(entry, [p.thumbnail]);
    setEachTitle(entry, productDisplayTitle(p));
    if (dealCache.has(p.url)) applyDeal(entry, dealCache.get(p.url));
    return entry;
  }
  // Danh sách không đọc được tên ("Sản phẩm") → lấy tên thật từ trang sản phẩm.
  function dealTitle(data) {
    const name = String(data.debug?.jsonLdProducts?.[0]?.name || '').trim();
    return name || String(data.debug?.pageTitle || '').split(/\s+[|–—]\s+/)[0].trim();
  }
  async function fetchEachDeal(entry) {
    const engine = root.querySelector('input[name="engine"]:checked')?.value || 'firefox';
    const proxy = root.querySelector('[data-deal-id="proxy"]')?.value.trim() || undefined;
    const startRes = await fetch(base + '/api/get-deal', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: entry.product.url, engine, proxy, allColors: false }),
    });
    const start = await startRes.json();
    if (!startRes.ok || !start.jobId) throw new Error(start.error || 'Không lấy được deal.');
    if (!applyDeal(entry, await pollDealJob(start.jobId))) throw new Error('Không tìm thấy ảnh sản phẩm.');
  }
  async function writeEachEntry(entry) {
    const p = entry.product, style = entry.style;
    setEachState(entry, 'loading', entry.images.length ? 'Đang soạn nội dung…' : 'Đang lấy ảnh và thông tin sản phẩm…');
    try {
      if (!entry.images.length) {
        // Đang lấy đúng sản phẩm này bằng nút "Lấy deal" trong lúc chờ tới lượt thì đã có sẵn.
        if (!dealCache.has(p.url) || !applyDeal(entry, dealCache.get(p.url))) {
          try {
            await fetchEachDeal(entry);
          } catch {
            // Trang sản phẩm chặn hoặc không có ảnh: vẫn viết bằng ảnh, tên và giá của danh mục.
            entry.images = [entry.gallery.querySelector('img')?.src || p.thumbnail];
            entry.imageSource = 'category';
          }
        }
        setEachState(entry, 'loading', entry.imageSource === 'deal'
          ? 'Đã lấy ' + entry.images.length + ' ảnh · Đang soạn nội dung…'
          : 'Chưa lấy được trang sản phẩm, dùng ảnh danh mục · Đang soạn nội dung…');
      }
      if (entry.priceMode && entry.priceMode !== 'final') await eachRatePending;
      const priceText = eachPriceText(entry);
      const content = await window.aiSuggestFromUrls(entry.images, style, '', entry.title, { type: 'product', ...(priceText ? { priceText } : { noPrice: true }) });
      if (!content) throw new Error('AI không trả về nội dung.');
      entry.textarea.value = entry.aiText = content;
      entry.writtenStyle = style;
      entry.priceInText = content.includes(priceText) ? priceText : '';
      entry.saveStatus.textContent = '';
      entry.draftLink.hidden = true;
      entry.state = 'done';
      syncEachPrice(entry); // AI bỏ sót giá, hoặc giá đổi trong lúc AI viết
      setEachState(entry, 'done');
    } catch (e) {
      // Viết lại bị lỗi thì giữ nguyên bài đang có, chỉ báo lỗi bên dưới.
      if (entry.textarea.value) {
        entry.state = 'done';
        syncEachPrice(entry);
        setEachState(entry, 'done');
        entry.saveStatus.textContent = 'Không viết lại được: ' + e.message;
      } else setEachState(entry, 'error', e.message);
    }
  }
  async function runEachSingle(entry) {
    if (batchRunning || eachBusy || busy) return;
    eachBusy = true; update();
    await writeEachEntry(entry);
    eachBusy = false;
    syncPosts(); setEachSummary(); update();
  }
  function setEachSummary() {
    const done = eachEntries.filter(e => e.state === 'done').length;
    const failed = eachEntries.filter(e => e.state === 'error').length;
    const stopped = eachEntries.some(e => e.state === 'stopped'), unwritten = eachEntries.some(e => e.state === 'ready');
    $('ai-each-status').textContent = (stopped ? 'Đã dừng · viết xong ' + done + '/' + eachEntries.length
      : unwritten ? 'Đã viết ' + done + '/' + eachEntries.length : 'Đã xử lý xong ' + eachEntries.length) + ' sản phẩm' + (failed ? ' · ' + failed + ' lỗi' : '') + '.';
  }
  $('ai-each-stop').addEventListener('click', () => { batchCancelled = true; update(); });
  $('ai-each-save-all').addEventListener('click', async () => {
    const pending = eachEntries.filter(isUnsaved);
    $('ai-each-save-all').disabled = true;
    let saved = 0;
    for (const [index, entry] of pending.entries()) {
      $('ai-each-status').textContent = 'Đang lưu bản nháp ' + (index + 1) + '/' + pending.length + '…';
      if (await saveEachEntry(entry)) saved++;
    }
    $('ai-each-status').textContent = 'Đã lưu ' + saved + '/' + pending.length + ' bản nháp.';
    $('ai-each-save-all').disabled = false;
  });
  // Mỗi sản phẩm đang tích có một khung soạn; AI chỉ viết khi bấm Viết bài. Đang viết
  // thì giữ nguyên danh sách bài, viết xong mới cập nhật theo các ô đã tích.
  function syncEachPosts() {
    if (batchRunning || eachBusy) return;
    const before = eachEntries;
    eachEntries = products.filter(p => selected.has(p.id)).map(p => {
      let entry = eachCache.get(p.id);
      if (!entry) {
        entry = createEachEntry(p);
        eachCache.set(p.id, entry);
        setEachState(entry, 'ready', '', true);
      } else if (!entry.custom && !before.includes(entry)) {
        entry.style = eachStyle; entry.priceMode = eachPrice; syncEachPrice(entry);
      }
      return entry;
    });
    if (before.length === eachEntries.length && before.every((entry, i) => entry === eachEntries[i])) return;
    $('ai-each-status').textContent = '';
    $('ai-each-list').replaceChildren(...eachEntries.map(entry => entry.row));
    showEachEntry(eachEntries.includes(openEntry) ? openEntry : eachEntries.find(isPending) || eachEntries[0] || null);
  }
  function runEachQueue(entries) {
    if (batchRunning || eachBusy || busy) return;
    const edited = entries.filter(isEdited).length;
    if (edited && !confirm(edited + ' bài đã được sửa tay. AI viết lại sẽ ghi đè, tiếp tục?')) return;
    batchRunning = true; batchCancelled = false;
    writeEachQueue(entries);
  }
  async function writeEachQueue(entries) {
    batchCurrent = 0; batchTotal = entries.length;
    entries.forEach(entry => setEachState(entry, 'waiting', 'Chờ tới lượt…'));
    for (const [index, entry] of entries.entries()) {
      if (batchCancelled) {
        // Bài đã có sẵn (đang chờ viết lại) thì giữ nguyên bài cũ.
        if (entry.textarea.value) { entry.state = 'done'; syncEachPrice(entry); setEachState(entry, 'done'); }
        else setEachState(entry, 'stopped', 'Chưa viết bài cho sản phẩm này.');
        continue;
      }
      batchCurrent = index + 1; update();
      $('ai-each-status').textContent = 'Đang viết ' + batchCurrent + '/' + batchTotal + ' sản phẩm…';
      await writeEachEntry(entry);
    }
    batchRunning = false;
    syncPosts(); setEachSummary(); update();
  }
  // fetch() trực tiếp từ trình duyệt bị CDN chặn CORS dù <img> vẫn hiển thị
  // bình thường (CORS chỉ áp cho fetch, không áp cho thẻ <img>) — thử lại
  // qua proxy ảnh same-origin của server (/api/product-image) khi fetch
  // thẳng thất bại, trước khi coi là lỗi hẳn.
  async function fetchImageBlob(url) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      // Trình duyệt tự thêm Accept ưu tiên image/webp — nhiều CDN trả bản
      // WebP (nén lại) thay vì định dạng gốc (thường là jpg/png) theo đúng
      // Accept đó. Ép ưu tiên jpeg/png để lấy đúng định dạng gốc khi CDN hỗ
      // trợ content negotiation.
      const response = await fetch(url, {
        credentials: 'omit', signal: controller.signal,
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
  $('download').addEventListener('click', async () => {
    if (downloading || busy) return;
    const items = products.filter(p => selected.has(p.id));
    downloading = true; update(); let saved = 0;
    $('error').textContent = '';
    for (const [index, p] of items.entries()) {
      $('status').textContent = 'Đang tải ảnh ' + (index + 1) + '/' + items.length + '…';
      try {
        const sources = [...new Set([p.thumbnail, p.thumbnailFallback].filter(Boolean))];
        let blob = null;
        for (const src of sources) {
          blob = (await fetchImageBlob(src)) || (await fetchImageBlob(base + '/api/product-image?url=' + encodeURIComponent(src)));
          if (blob) break;
        }
        if (!blob) continue;
        blob = await toSaveableBlob(blob);
        const url = URL.createObjectURL(blob), a = document.createElement('a');
        const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/avif': 'avif' }[blob.type] || 'img';
        a.href = url; a.download = 'category-' + (index + 1) + '.' + ext;
        document.body.append(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000); saved++;
      } catch {}
    }
    flashStatus('Đã gửi ' + saved + '/' + items.length + ' ảnh tới trình duyệt để lưu.');
    if (saved < items.length) $('error').textContent = 'Một số ảnh không tải được dù đã thử qua server. Bấm thumbnail để mở ảnh rồi lưu thủ công.';
    downloading = false; update();
  });
  update();
})();
