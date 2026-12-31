// Chạy nền toàn bộ phần "chậm & dễ mất" của Đăng nhanh — nhận diện danh mục/
// sản phẩm, tải ảnh, gọi AI viết caption — để sống qua cả reload/đóng tab
// trình duyệt (job chạy ở server, không phải trong tab). Bước đăng bài thật
// (POST /api/post, /api/zalo/post, /api/post-instagram) CHƯA đưa vào đây —
// các API đó yêu cầu cookie đăng nhập mà job nền không có; client vẫn tự làm
// bước đăng sau khi lấy kết quả job (xem product-deal.js).
//
// Mirror logic của extractQuickPostCategory (category-deal.js) và luồng
// "Lấy và đăng bài" cũ (product-deal.js) — cố tình giữ hành vi giống hệt để
// không đổi UX, chỉ đổi NƠI chạy.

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

const { parseSaleUsd, formatVnd } = require('./quick-post-price');

function validProduct(p) {
  try {
    const u = new URL(p.url), img = new URL(p.thumbnail);
    return !!(p.id && u.protocol === 'https:' && img.protocol === 'https:' && String(p.price || '').trim());
  } catch { return false; }
}

const { CATEGORY_GUIDE_KEY } = require('./ai/gemini');

function createQuickPostScanRunner(deps) {
  const { store, getFetch, getLocalUrl, localApiKey, tempDir, fs, path, settingsStore, suggestContent, localUrlToPath, persistImages, getExchangeRate } = deps;

  async function startLocalJob(localPath, body) {
    const LOCAL_URL = getLocalUrl();
    if (!LOCAL_URL) throw new Error('Local server chưa kết nối');
    const fetchFn = await getFetch();
    const res = await fetchFn(`${LOCAL_URL}${localPath}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': localApiKey }, body: JSON.stringify(body),
    });
    let data;
    try { data = await res.json(); } catch { throw new Error(`Local server trả về response không hợp lệ (HTTP ${res.status})`); }
    if (!res.ok || !data.jobId) throw new Error(data.error || `Không gọi được ${localPath}`);
    return data.jobId;
  }

  async function pollLocalJob(jobId) {
    const LOCAL_URL = getLocalUrl();
    for (let i = 0; i < 200; i++) {
      if (i > 0) await new Promise(resolve => setTimeout(resolve, 3000));
      const fetchFn = await getFetch();
      const res = await fetchFn(`${LOCAL_URL}/api/deal-job/${encodeURIComponent(jobId)}`, { headers: { 'x-api-key': localApiKey } });
      let data;
      try { data = await res.json(); } catch { continue; }
      if (data.status === 'done') {
        if (!data.ok) {
          const error = new Error(data.error || 'Lỗi không rõ');
          error.diag = data.diag;
          throw error;
        }
        return data.result;
      }
    }
    throw new Error('Quá 10 phút chưa xong — kiểm tra log server hoặc thử lại.');
  }

  async function detectCategory(url, { engine, proxy, quickPostJobId }) {
    const parsed = new URL(url);
    const macys = /(^|\.)macys\.com$/.test(parsed.hostname);
    const tommy = /(^|\.)tommy\.com$/.test(parsed.hostname);
    if (macys && /^\/shop\/product\//i.test(parsed.pathname)) return null;
    // Tommy PDP URLs always end in /<slug>/<SKU-CODE>.html — their "Complete
    // the Look" carousel can show 2+ priced items and get misread as a
    // category by the generic check below (xem category-deal.js phía client).
    if (tommy && /\/[a-z0-9]+-[a-z0-9]+\.html$/i.test(parsed.pathname)) return null;
    const knownCategory = macys && /^\/shop\//i.test(parsed.pathname);
    let data, scanError;
    try {
      const jobId = await startLocalJob('/api/get-category', { url, engine, proxy });
      data = await pollLocalJob(jobId);
    } catch (error) { scanError = error; }
    // Background scans bypass the browser proxy routes that record deal history.
    // Save before image downloads/AI so later failures cannot lose scan results.
    const context = describeCategoryUrl(url);
    deps.dealHistoryStore?.create({
      title: data?.debug?.pageTitle || context?.label || 'Danh mục sản phẩm',
      brand: '', url, website: parsed.hostname, price: '',
      log: {
        quickPostJobId, action: 'category', status: scanError ? 'error' : 'success',
        httpStatus: scanError ? 500 : 200, engine,
        products: data?.products || [], productCount: data?.products?.length || 0,
        nextUrl: data?.nextUrl || null, debug: data?.debug || null,
        error: scanError?.message || null, diag: scanError?.diag || null,
      },
    });
    if (scanError) throw scanError;
    if (!Array.isArray(data.products)) throw new Error('Danh sách sản phẩm không hợp lệ.');
    const items = data.products.filter(validProduct);
    if (!knownCategory && items.length < 2) return null;
    if (!items.length) throw new Error('Danh mục chưa có sản phẩm hợp lệ. Chưa gửi bài.');
    return {
      images: [...new Set(items.map(p => p.thumbnail))],
      title: context?.label || 'Danh mục sản phẩm',
      categoryName: context?.category || '', website: context?.website || '',
      // Giá thật đã quét được (validProduct() đã đòi hỏi mỗi sản phẩm phải có
      // price) — cho AI dữ liệu thật để nhắc mức giá/sale, không phải bịa.
      prices: items.slice(0, 5).map(p => p.price).filter(Boolean),
    };
  }

  async function detectProduct(url, { engine, proxy, allColors }) {
    const jobId = await startLocalJob('/api/get-deal', { url, engine, proxy, allColors });
    const result = await pollLocalJob(jobId);
    const title = result.debug?.jsonLdProducts?.[0]?.name || result.debug?.pageTitle || '';
    const images = Array.isArray(result.images) ? result.images : [];
    // Đăng nhanh đăng thẳng, không qua màn hình cho nhân viên bỏ chọn ảnh như
    // "Lấy deal" thủ công — nên phải tự loại ảnh AI đã đánh dấu không liên
    // quan (banner/sản phẩm gợi ý...) ở đây, chứ không chỉ gắn cờ debug.
    const irrelevant = new Set(Array.isArray(result.debug?.irrelevantImages) ? result.debug.irrelevantImages : []);
    return { images: images.filter((_, i) => !irrelevant.has(i)), title, price: result.price };
  }

  // Người dùng đã chọn đăng kèm giá mà không tính được thì dừng hẳn: bài lên
  // thẳng không qua duyệt, đăng thiếu giá sẽ không ai biết.
  async function resolvePricing(url, price, { priceMode, rateGroup, rateBrand }) {
    const usd = parseSaleUsd(price);
    if (!usd) throw new Error('Không đọc được giá sản phẩm nên chưa đăng. Chọn "Không kèm giá" hoặc dùng Lấy deal để nhập giá.');
    const rate = Number((await getExchangeRate(new URL(url).hostname, rateGroup, rateBrand))?.rate);
    if (!(rate > 0)) throw new Error('Không tra được tỷ giá nên chưa đăng. Chọn "Không kèm giá" hoặc dùng Lấy deal để nhập tỷ giá.');
    const amount = Math.round(usd * rate);
    return { priceText: formatVnd(amount, priceMode === 'masked'), pricing: { rate, amount, group: rateGroup || 'ctv', brand: rateBrand || '' } };
  }

  async function downloadImage(jobId, imageUrl, index) {
    const fetchFn = await getFetch();
    let response;
    try {
      // Ép ưu tiên jpeg/png: không xin gì thì một số CDN (vd Scene7 của Macy's)
      // tự trả AVIF/WebP, mà gemini.js không map được mime AVIF nên Gemini báo
      // lỗi 400 "Unable to process input image" dù ext vẫn khớp content-type.
      response = await fetchFn(imageUrl, {
        signal: AbortSignal.timeout(35000),
        headers: { Accept: 'image/jpeg,image/png,image/*;q=0.8' },
      });
    } catch (e) {
      throw new Error('Không tải được ảnh từ ' + (new URL(imageUrl).hostname || imageUrl) + ': ' + e.message);
    }
    if (!response.ok) throw new Error('Không tải được đủ ảnh (HTTP ' + response.status + ').');
    const buf = Buffer.from(await response.arrayBuffer());
    const contentType = response.headers.get('content-type') || '';
    if (!buf.length || !contentType.startsWith('image/')) throw new Error('Ảnh tải về không hợp lệ.');
    const ext = (contentType.split('/')[1] || 'jpg').split(';')[0].replace(/[^a-z0-9]/gi, '') || 'jpg';
    const filePath = path.join(tempDir, `qp_${jobId}_${index}_${Date.now()}.${ext}`);
    fs.writeFileSync(filePath, buf);
    return filePath;
  }

  // style/category dùng đúng cấu trúc guide "style|category" như /api/ai/suggest.
  async function generateCaption({ imagePaths, style, title, category, priceText }) {
    if (!process.env.GEMINI_API_KEY) throw new Error('Tính năng AI chưa được cấu hình (thiếu GEMINI_API_KEY)');
    const guideCategory = category ? category.categoryName : '';
    const guides = JSON.parse(settingsStore.get('ai_content_guides', 'null')) || {};
    // Yêu cầu riêng cho link danh mục (nếu đã lưu) dùng cho mọi phong cách.
    const categoryGuide = category ? String(guides[CATEGORY_GUIDE_KEY] || '').trim() : '';
    const guide = categoryGuide || guides[`${style}|${guideCategory}`]
      || guides[`${style}|`]
      // "Tùy chỉnh" viết theo Giọng văn AI đã lưu, không mượn guide của "Ngắn gọn".
      || (style !== 'custom' && (guides[`short|${guideCategory}`] || guides[`short|`]))
      || guides['']
      || settingsStore.get('ai_content_guide', '');
    if (style === 'custom' && !String(guide || '').trim()) {
      throw new Error('Chưa có giọng văn tùy chỉnh. Vào Lấy deal → Cài đặt → Giọng văn AI để nhập và lưu trước.');
    }
    const examplesStore = JSON.parse(settingsStore.get('ai_guide_examples_v2', '{}'));
    const examples = examplesStore[guideCategory]?.length ? examplesStore[guideCategory] : (examplesStore[''] || []);
    const examplePaths = examples.map(e => localUrlToPath(e.imageUrl)).filter(p => p && fs.existsSync(p));
    const captionContext = category ? { type: 'category', categoryName: category.categoryName, website: category.website, prices: category.prices || [], ...(categoryGuide ? { ownGuide: true } : {}) }
      : { type: 'product', ...(priceText ? { priceText } : { noPrice: true }) };
    const suggestions = await suggestContent(imagePaths.slice(0, 5), guide, examplePaths, style, guideCategory, category ? '' : title, captionContext);
    const message = typeof suggestions?.[0] === 'string' ? suggestions[0].trim() : '';
    if (!message) throw new Error('AI trả caption trống.');
    // AI đôi khi bỏ sót/viết lại giá; không có bước duyệt nên tự bổ sung.
    return priceText && !message.includes(priceText) ? message + '\n\n💰 Giá: ' + priceText : message;
  }

  async function run(jobId, { url, engine, proxy, allColors, style = 'short', priceMode, rateGroup, rateBrand }) {
    const update = fields => store.update(jobId, fields);
    const tempFiles = [];
    try {
      update({ stage: 'nhận diện danh mục' });
      const category = await detectCategory(url, { engine, proxy, quickPostJobId: jobId });
      const detected = category || await detectProduct(url, { engine, proxy, allColors });
      const title = category ? category.title : detected.title;
      if (!title) throw new Error('Không đọc được tên sản phẩm để AI viết caption.');
      const sourceImages = category ? category.images : detected.images;
      const deduped = [...new Set(sourceImages)];
      if (!deduped.length) throw new Error('Không tìm thấy ảnh nào để đăng.');
      if (!category && deduped.length > 30) throw new Error('Tìm thấy ' + deduped.length + ' ảnh. Đăng nhanh cần 1–30 ảnh; hãy đổi lựa chọn màu hoặc dùng luồng chọn ảnh thủ công.');
      // Danh mục có nhiều sản phẩm nhiều giá nên không áp dụng priceMode.
      let priceText = '', pricing = null;
      if (priceMode && !category) {
        update({ stage: 'tính giá VNĐ' });
        ({ priceText, pricing } = await resolvePricing(url, detected.price, { priceMode, rateGroup, rateBrand }));
      }
      const urls = category ? deduped.slice(0, 30) : deduped;

      const imagePaths = [];
      for (const [index, imageUrl] of urls.entries()) {
        update({ stage: 'tải ảnh ' + (index + 1) + '/' + urls.length });
        const filePath = await downloadImage(jobId, imageUrl, index);
        tempFiles.push(filePath);
        imagePaths.push(filePath);
      }

      update({ stage: 'tạo caption bằng AI' });
      const message = await generateCaption({ imagePaths, style, title, category, priceText });

      update({ stage: 'lưu ảnh' });
      const persistedUrls = await persistImages(imagePaths);
      // Giữ kèm link ảnh GỐC trên website — ảnh đã lưu ở server có thể mất
      // nếu ổ đĩa không bền qua redeploy; lúc đăng mất bản lưu thì còn link
      // gốc để tải lại, không bỏ cuộc hẳn (client tự fallback, xem product-deal.js).
      const images = persistedUrls.map((url, i) => ({ url, source: urls[i] }));

      store.update(jobId, {
        status: 'success', stage: 'hoàn tất — sẵn sàng đăng',
        results: {
          title, message, images,
          // Cho bảng Lịch sử lấy deal.
          ...(category ? {} : { price: detected.price || '', pricing }),
          category: category ? { categoryName: category.categoryName, website: category.website } : null,
        },
      });
    } catch (error) {
      store.update(jobId, { status: 'error', error: error.message });
    } finally {
      await Promise.all(tempFiles.map(f => new Promise(resolve => fs.unlink(f, resolve))));
    }
  }

  return run;
}

module.exports = { createQuickPostScanRunner, describeCategoryUrl, validProduct };
