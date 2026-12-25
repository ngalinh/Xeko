// Some CDNs re-serve the exact same photo under a slightly different URL on
// each render (cache-busting query param, resized-variant filename suffix…).
// Set-based dedup by exact string misses these, so the gallery can end up
// with the same picture repeated many times (seen on Tommy Hilfiger). Collapse
// by hostname+pathname instead, keeping the first URL seen for each.
function dedupeByPath(urls) {
  const seen = new Set();
  const out = [];
  for (const url of urls) {
    let key = url;
    try {
      const u = new URL(url);
      // Scene7 kiểu "layered image" (vd belk.scene7.com/is/image/Belk?layer=0&src=<mã ảnh>)
      // dùng CHUNG 1 pathname cho MỌI ảnh của mọi sản phẩm — mã ảnh thật nằm
      // trong query "src", khác hẳn kiểu Scene7 cũ của Macy's/Tommy (mã ảnh
      // nằm ngay trong pathname). Nếu chỉ khoá theo pathname như trước, 10
      // ảnh khác nhau của 1 sản phẩm Belk sẽ bị gộp nhầm còn lại 1 ảnh.
      key = u.hostname + u.pathname + (u.searchParams.get('src') || '');
    } catch { /* keep raw url as key */ }
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(url);
  }
  return out;
}

// Runs inside the product page; only collect product metadata/gallery images.
function collectProductImages({ markThumbnails = false } = {}) {
  const images = new Set();
  const isMacys = /(^|\.)macys\.com$/.test(new URL(document.baseURI).hostname);
  const isTommy = /(^|\.)tommy\.com$/.test(new URL(document.baseURI).hostname);
  const isBelk = /(^|\.)belk\.com$/.test(new URL(document.baseURI).hostname);
  // Belk PDP path luôn kết thúc bằng /<SKU>.html (vd .../5900516BLKFL26WMUSTHAVS.html).
  const belkSku = isBelk ? (new URL(document.baseURI).pathname.match(/\/([A-Za-z0-9]+)\.html$/)?.[1] || '') : '';
  const normalizeName = value => String(value || '').toLowerCase()
    .replace(/['’]/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  // Macy's may split brand/name across heading children or use a different
  // heading while the canonical product title remains in Open Graph metadata.
  const productNames = [...document.querySelectorAll('h1')].map(el => el.textContent);
  for (const meta of document.querySelectorAll('meta[property="og:title"]')) {
    productNames.push((meta.content || '').replace(/\s*[-|–]\s*Macy['’]s\s*$/i, ''));
  }
  const names = productNames.map(normalizeName).filter(Boolean);
  const matchesName = value => {
    const name = normalizeName(value);
    return !!name && names.some(productName => name === productName ||
      (Math.min(name.length, productName.length) >= 16 &&
        (name.endsWith(' ' + productName) || productName.endsWith(' ' + name) ||
          // Gallery image alt text often appends the color/swatch name after the
          // product name (e.g. "...Sweater Dark Night Navy") — a trailing suffix
          // that breaks the endsWith checks above and wrongly rejected real
          // same-color gallery photos, which then fell through to the JSON-LD
          // fallback that can list every color under one Product entry.
          name.startsWith(productName + ' '))));
  };
  // Color/variant swatch pickers often live inside the same broad gallery-root
  // wrapper as the real thumbnail strip (e.g. a shared "product-images"
  // container). Their small swatch <img> usually has no alt text, so without
  // this exclusion they pass the alt-text filter below and get collected and
  // auto-clicked as if they were gallery thumbnails — each click swaps the
  // main photo to a DIFFERENT color variant instead of another angle of the
  // color the shopper is actually viewing.
  const excluded = '[class*="recommend" i], [id*="recommend" i], [aria-label*="recommend" i], ' +
    '[class*="recently" i], [id*="recently" i], [class*="sponsored" i], [class*="similar" i], ' +
    '[class*="related" i], [id*="related" i], [aria-label*="sponsored" i], [data-ad], iframe, ' +
    '[class*="swatch" i], [class*="colorway" i], [class*="colorpicker" i], [class*="color-picker" i], ' +
    '[aria-label*="swatch" i], [aria-label*="color" i], [data-testid*="swatch" i], [data-testid*="color" i], ' +
    // "Complete the Look" / "Shop the Look" widgets (Tommy Hilfiger etc.) show
    // a DIFFERENT product entirely — must never be collected as this product's photo.
    '[class*="complete" i], [id*="complete" i], [aria-label*="complete" i], [data-testid*="complete" i], ' +
    '[class*="shop-the-look" i], [class*="shopthelook" i], [aria-label*="shop the look" i], ' +
    '[class*="stylitics" i], [id*="review-section" i], [class*="review-section" i]';
  if (markThumbnails) {
    for (const el of document.querySelectorAll('[data-xeko-product-thumbnail]')) {
      el.removeAttribute('data-xeko-product-thumbnail');
    }
  }
  const galleryRoots = [
    ...(isMacys ? ['.product-view .media-column'] : []),
    '[class*="product-gallery"]', '[class*="product-images"]',
    '[id*="productImages"]', '[data-testid*="product-gallery"]',
    '[class*="image-grid"]', '[class*="imageGrid"]', '[class*="alt-img"]',
    // Amazon's real thumbnail strip container — stable id across templates.
    '[id="altImages"]',
    // Sephora's generated CSS-in-JS classes (vd "css-1l0261m") đổi mỗi lần
    // build nên không khoá được — id "product-media" mới là phần ổn định.
    '[id*="product-media"]',
    // Site dùng Foundation CSS grid (class kiểu "grid-container grid-x",
    // "cell medium-6 large-6"...) bọc ảnh PDP trong
    // "main-image-and-alts-container" — không khớp "[class*=\"alt-img\"]" ở
    // trên vì tên thật là "alts" (số nhiều) chứ không phải "alt-img".
    '[class*="main-image-and-alts"]',
  ].join(',');
  // JSON-LD "Product.image" can legitimately list ONE representative photo per
  // COLOR VARIANT under a single entry (confirmed: one Macy's product page had
  // exactly 1 JSON-LD Product node whose image array held 4 photos — one per
  // color — while the real on-page gallery only ever showed the current color).
  // Treat JSON-LD as a fallback only, used when the DOM gallery found nothing,
  // rather than always merging it in and risking a cross-color leak.
  const jsonLdImages = new Set();
  function addTo(set, value) {
    if (Array.isArray(value)) return value.forEach(v => addTo(set, v));
    if (value && typeof value === 'object') return addTo(set, value.contentUrl || value.url || value['@id']);
    if (typeof value !== 'string' || !value.trim()) return;
    try {
      const url = new URL(value, document.baseURI);
      if (!['http:', 'https:'].includes(url.protocol)) return;
      url.hash = '';
      // Belk PDP images need a fixed 1920px width. Preserve Scene7 presets
      // and all other query bytes (including bare $PDP_...$ parameters).
      if (url.hostname === 'belk.scene7.com' && url.pathname.startsWith('/is/image/')) {
        url.search = /([?&])wid=[^&]*/i.test(url.search)
          ? url.search.replace(/([?&])wid=[^&]*/gi, '$1wid=1920')
          : url.search + (url.search ? '&' : '?') + 'wid=1920';
      }
      // calvinklein.scene7.com phục vụ ảnh PDP ở size nhỏ mặc định (vd
      // wid=352&hei=464) — ép to như Belk/Macy's, nhưng site này từ chối
      // thẳng wid vượt giới hạn riêng (lỗi "illegal image size", đã gặp ở
      // category-products.js khi ép wid=2000) nên chỉ nâng lên 1728 (mức
      // lớn nhất đã xác nhận tải được) và giữ nguyên mọi tham số xử lý ảnh
      // khác (qlt, resMode, op_usm, iccEmbed, fmt) thay vì ghi đè như Macy's.
      if (url.hostname === 'calvinklein.scene7.com' && url.pathname.startsWith('/is/image/') &&
          ![...url.searchParams.keys()].some(key => /sign|token|auth/i.test(key))) {
        url.searchParams.set('wid', '1728');
        url.searchParams.delete('hei');
      }
      // Macy's Scene7 image service: replace thumbnail sizing, preserve crop/color.
      // Do not rewrite other hosts or signed URLs.
      if (/^(slimages\.macysassets\.com|slimages\.macys\.com)$/.test(url.hostname) &&
          url.pathname.startsWith('/is/image/') &&
          ![...url.searchParams.keys()].some(key => /sign|token|auth/i.test(key))) {
        const width = Math.max(2000, Number(url.searchParams.get('wid')) || 0);
        url.searchParams.set('wid', String(width));
        url.searchParams.delete('hei');
        url.searchParams.set('qlt', '90');
        url.searchParams.set('fmt', 'jpg');
        url.searchParams.set('op_sharpen', '1');
        url.searchParams.set('fit', 'fit,1');
        url.searchParams.delete('dpr');
        url.searchParams.sort();
      }
      // Amazon's CDN embeds a size token in the filename itself (e.g. the tiny
      // #altImages thumbnail "...I/71abcXYZ._SS40_.jpg"), not in query params —
      // there is no separate full-size attribute on the thumbnail <img> to read
      // instead. Stripping the token returns the original full-resolution master.
      if (/(^|\.)media-amazon\.com$/.test(url.hostname)) {
        url.pathname = url.pathname.replace(/\._[^./]+_\.(jpg|jpeg|png|gif)$/i, '.$1');
      }
      // Shopify (Stanley 1913...) phục vụ ảnh qua 2 kiểu gắn kích thước: hậu
      // tố trong tên file trên domain CDN dùng chung "cdn.shopify.com" (vd
      // "...Front_412x412.png") hoặc query "?width=" trên domain riêng của
      // shop qua đường dẫn proxy "/cdn/shop/..." (vd width=960). Bỏ hậu tố
      // tên file để lấy lại ảnh gốc full-res, và nâng "width" lên mức cao —
      // Shopify CDN chỉ co nhỏ theo yêu cầu, không phóng to quá ảnh gốc nên
      // không sợ bị từ chối như Scene7. Bỏ "height" đi kèm để tránh crop lệch
      // tỉ lệ khi chỉ cần ảnh to hơn.
      if (/(^|\.)shopify\.com$/i.test(url.hostname) || /\/cdn\/shop\//i.test(url.pathname)) {
        url.pathname = url.pathname.replace(/_\d+x\d+(?=\.[a-z0-9]+$)/i, '');
        if (url.searchParams.has('width')) {
          const width = Math.max(2000, Number(url.searchParams.get('width')) || 0);
          url.searchParams.set('width', String(width));
          url.searchParams.delete('height');
        }
      }
      set.add(url.href);
    } catch { /* Ignore malformed image metadata. */ }
  }
  function add(value) { addTo(images, value); }
  function visit(value) {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) return value.forEach(visit);
    const types = [].concat(value['@type'] || []);
    if (types.some(type => /(^|[/#])Product$/.test(type)) &&
        (!(isMacys || isTommy) || matchesName(value.name))) addTo(jsonLdImages, value.image);
    Object.values(value).forEach(visit);
  }
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    try { visit(JSON.parse(script.textContent)); } catch { /* Other metadata may be invalid. */ }
  }
  const selectors = [
    '[itemprop="image"]',
    '[data-testid*="product-image"] img',
    '[data-auto*="product-image"] img',
    '[class*="product-gallery"] img',
    '[class*="product-images"] img',
    '[id*="productImages"] img',
    '[class*="image-grid"] img',
    '[class*="imageGrid"] img',
    '[class*="alt-img"] img',
    '[id="altImages"] img',
    '[id*="product-media"] img',
    '[data-testid*="product-gallery"] img',
    // Stanley 1913 (Shopify) bọc gallery thật trong custom element
    // <product-gallery> (KHÔNG phải class chứa chữ "product-gallery" —
    // tên thẻ riêng nên các pattern [class*="product-gallery"] ở trên
    // không khớp), ảnh nằm trong .c-desktopGallery bên trong nó.
    'product-gallery img', '[class*="desktopGallery"] img',
    // Gallery "main-image-and-alts-container" (xem comment ở galleryRoots).
    '[class*="main-image-and-alts"] img',
    // Carter's (Chakra UI): class gắn THẲNG trên <img>, không phải trên 1
    // container bọc ngoài như các site khác — dải carousel dùng CHUNG đúng
    // 1 class "product-tile-image-main" lặp lại cho mọi ảnh/mọi sản phẩm
    // (kể cả widget gợi ý), nên PHẢI lọc theo alt "Product image N of
    // <tên>" (xem bên dưới) để không lẫn ảnh sản phẩm khác.
    'img[class*="product-tile-image"]',
    '[class*="product-gallery"] source',
    '[class*="product-images"] source',
    '[id*="productImages"] source',
    '[class*="image-grid"] source',
    '[class*="imageGrid"] source',
    '[id*="product-media"] source',
    'product-gallery source', '[class*="desktopGallery"] source',
    '[class*="main-image-and-alts"] source',
  ];
  // Macy's picture component can sit outside the named gallery containers.
  // Scope this fallback to Macy's; the class is generic on other storefronts.
  if (isMacys) {
    selectors.push('img.picture-image', '.product-view .media-column img', '.product-view .media-column source');
  }
  for (const img of document.querySelectorAll(selectors.join(','))) {
    // Gallery thumbnails and picture sources often have no alt. Their gallery
    // supplies context; standalone picture components still need product identity.
    if (img.closest(excluded)) continue;
    // Carter's alt text tự ghi rõ "Product image N of <tên sản phẩm>" — áp
    // dụng chung (không gắn cờ riêng site) vì định dạng này đủ đặc trưng,
    // không sợ khớp nhầm site khác; cần lọc để widget gợi ý (cùng dùng class
    // "product-tile-image-main" cho sản phẩm KHÁC) không bị lẫn vào.
    const tileImageAlt = img.getAttribute('alt')?.match(/^Product image \d+ of (.+)$/i)?.[1];
    if (tileImageAlt && !matchesName(tileImageAlt)) continue;
    if (isTommy) {
      const link = img.closest('a[href]');
      if (link && new URL(link.href, document.baseURI).pathname !== new URL(document.baseURI).pathname) continue;
      const alt = img.getAttribute('alt') || img.closest('picture')?.querySelector('img')?.getAttribute('alt');
      if (alt && !matchesName(alt) && !/^(?:image|view|thumbnail|front|back|side|detail|alternate)(?:\s*\d+)?$/i.test(alt.trim())) continue;
    }
    if (isMacys) {
      const alt = img.getAttribute('alt');
      // An explicit different product name must not be accepted just because a
      // recommendation widget shares a generic image-grid ancestor.
      if (alt && !matchesName(alt) && !/^(?:image|view|thumbnail|front|back|side|detail|alternate)(?:\s*\d+)?$/i.test(alt.trim())) continue;
      if (!img.closest(galleryRoots) && !matchesName(alt)) continue;
    }
    if (markThumbnails) {
      const control = img.closest('button, [role="tab"], [role="button"], [class*="thumbnail" i], li[class*="image-wrapper" i]');
      if (control && !control.closest(excluded) && !control.closest('a') &&
          !control.querySelector('a') && !/video|play|360/i.test(control.getAttribute('aria-label') || '')) {
        control.setAttribute('data-xeko-product-thumbnail', '');
      }
    }
    const zoom = img.getAttribute('data-zoom-image') || img.getAttribute('data-large-image') ||
      img.getAttribute('data-full-image') || img.getAttribute('data-old-hires');
    // Choose the largest declared responsive candidate, not the viewport thumbnail.
    const srcset = img.getAttribute('data-srcset') || img.getAttribute('srcset') || '';
    const candidates = srcset.split(',').map(part => {
      const match = part.trim().match(/^(\S+)\s+(\d+(?:\.\d+)?)(w|x)$/);
      return match ? { url: match[1], size: Number(match[2]), unit: match[3] } : null;
    }).filter(Boolean);
    const widths = candidates.filter(item => item.unit === 'w');
    const largest = (widths.length ? widths : candidates).sort((a, b) => b.size - a.size)[0];
    add(zoom || (largest && largest.url) || img.getAttribute('content') ||
      img.getAttribute('data-src') || img.currentSrc || img.getAttribute('src') || img.getAttribute('href'));
  }
  // Bản PDP mới của Belk (Next.js) bọc ảnh bằng TOÀN utility class Tailwind
  // (vd "object-contain m-auto hidden lg:block" trong 1 div "absolute
  // -inset-px") — không còn 1 lớp cha nào mang tên ngữ nghĩa như
  // product-gallery/image-grid để khớp selectors ở trên, nên vòng lặp selectors
  // phía trên luôn ra rỗng trên site này. Nhưng ảnh phục vụ qua Scene7
  // (belk.scene7.com/is/image/Belk) có mã sản phẩm NGAY TRONG tham số "src"
  // (vd PDP .../5900516BLKFL26WMUSTHAVS.html -> ảnh src=5900516_BLKFL26WMUSTHAVS_A_100)
  // — khớp mã này đáng tin hơn hẳn đoán tên class, và không phụ thuộc Belk
  // đổi giao diện/class trong tương lai.
  if (isBelk && belkSku) {
    const normalizedSku = belkSku.replace(/_/g, '').toUpperCase();
    const isBelkProductImage = url => {
      try {
        const u = new URL(url, document.baseURI);
        if (u.hostname !== 'belk.scene7.com' || !u.pathname.startsWith('/is/image/Belk')) return false;
        return (u.searchParams.get('src') || '').replace(/_/g, '').toUpperCase().startsWith(normalizedSku);
      } catch { return false; }
    };
    for (const el of document.querySelectorAll('img, source')) {
      if (el.closest(excluded)) continue;
      // srcset khai báo nhiều kích thước (640..2300px) — lấy bản to nhất thay
      // vì currentSrc/src (trình duyệt có thể chọn bản nhỏ hơn theo viewport).
      const widthCandidates = (el.getAttribute('srcset') || '').split(',').map(part => {
        const match = part.trim().match(/^(\S+)\s+(\d+(?:\.\d+)?)w$/);
        return match ? { url: match[1], size: Number(match[2]) } : null;
      }).filter(Boolean);
      const largest = widthCandidates.sort((a, b) => b.size - a.size)[0];
      const candidate = (largest && largest.url) || el.getAttribute('src');
      if (candidate && isBelkProductImage(candidate)) add(candidate);
    }
    // Chỉ quét <img>/<source> ĐANG render trong DOM chỉ thấy 1 ảnh (ảnh đang
    // active) — thực tế xác nhận: 8/9 ảnh gallery còn lại vẫn nằm sẵn trong
    // HTML tĩnh (xác nhận bằng cách tìm "BLKFL26WMUSTHAVS" trong View Source:
    // ra 65 kết quả, không phải 1-2), chỉ là chưa được mount thành <img> thật
    // cho tới khi bấm thumbnail. Quét thẳng chuỗi HTML để lấy đủ MỌI mã góc
    // ảnh (vd ..._A_100, ..._B_100...) của đúng sản phẩm này, không cần bấm.
    const skuParts = belkSku.match(/^(\d+)([A-Za-z0-9]+)$/);
    if (skuParts) {
      const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const assetRe = new RegExp(escapeRe(skuParts[1]) + '_' + escapeRe(skuParts[2]) + '_[A-Za-z]_\\d+', 'g');
      const codes = new Set(document.documentElement.outerHTML.match(assetRe) || []);
      for (const code of codes) {
        add('https://belk.scene7.com/is/image/Belk?layer=0&src=' + code + '&wid=1920&fit=wrap');
      }
    }
  }
  // Only trust JSON-LD once the real DOM gallery/picture scan found nothing —
  // see the note above jsonLdImages for why.
  if (!images.size) {
    for (const url of jsonLdImages) images.add(url);
  }
  if (!images.size) {
    for (const meta of document.querySelectorAll('meta[property="og:image"], meta[property="og:image:secure_url"]')) add(meta.content);
  }
  return [...images];
}

// Only image thumbnail buttons inside a product gallery; never click arbitrary
// links, variant selectors, recommendations, or purchase controls.
const THUMBNAILS = [
  '[class*="product-gallery"]', '[class*="product-images"]',
  '[id*="productImages"]', '[data-testid*="product-gallery"]',
  '[class*="image-grid"]', '[class*="imageGrid"]', '[class*="alt-img"]',
  '[id="altImages"]',
].flatMap(root => [
  `${root} button:has(img)`,
  `${root} [role="tab"]:has(img)`,
  `${root} [class*="thumbnail"]:has(img):not(a)`,
  `${root} li[class*="image-wrapper"]:has(img):not(a)`,
]).join(',');

async function collectGalleryImages(page, { maxClicks = 20, budgetMs = 15000 } = {}) {
  const started = Date.now();
  // Macy's can defer mounting the thumbnail strip below the main photo until
  // it enters the viewport. Warm only the PDP media area, never the reviews
  // or recommendation sections, before discovering images/click targets.
  if (typeof page.url === 'function' && /(^|\.)macys\.com$/.test(new URL(page.url()).hostname)) {
    const media = page.locator('.product-view .media-column, [class*="main-image-and-alts"], [class*="product-images"]').first();
    try {
      if (await media.count()) {
        for (const block of ['end', 'start']) {
          if (Date.now() - started + 400 >= budgetMs) break;
          await media.evaluate((el, block) => el.scrollIntoView({ block, behavior: 'instant' }), block,
            { timeout: Math.min(1000, Math.max(1, budgetMs - (Date.now() - started))) });
          await page.waitForTimeout(400);
        }
      }
    } catch { /* A missing/detached media area must not prevent extraction. */ }
  }
  const images = new Set(await page.evaluate(collectProductImages, { markThumbnails: true }));
  let clicked = 0;
  let failed = 0;
  const thumbnails = page.locator(`${THUMBNAILS}, [data-xeko-product-thumbnail]`);
  const count = Math.min(await thumbnails.count(), maxClicks);
  for (let i = 0; i < count && Date.now() - started < budgetMs; i++) {
    const thumb = thumbnails.nth(i);
    try {
      if (!await thumb.isVisible()) continue;
      // A thumbnail wrapper may contain a link. Do not navigate away.
      const unsafe = await thumb.evaluate(el =>
        (/(^|\.)(macys|tommy)\.com$/.test(new URL(document.baseURI).hostname) && !el.hasAttribute('data-xeko-product-thumbnail')) ||
        !!el.closest('a') ||
        !!el.querySelector('a') || !!el.closest('[class*="recommend"], [id*="recommend"], [class*="recently"], [class*="related"], [class*="similar"], [class*="complete" i], [id*="complete" i], [class*="shop-the-look" i], [class*="shopthelook" i]') || /video|play|360/i.test(el.getAttribute('aria-label') || ''));
      if (unsafe) continue;
      await thumb.click({ timeout: Math.min(1500, Math.max(1, budgetMs - (Date.now() - started))), noWaitAfter: true });
      clicked++;
      // Poll for lazy/async image updates instead of assuming 500 ms is enough.
      const deadline = Math.min(started + budgetMs, Date.now() + 2500);
      while (Date.now() < deadline) {
        await page.waitForTimeout(Math.min(250, deadline - Date.now()));
        const sources = await page.evaluate(collectProductImages);
        const hasNewImage = sources.some(src => !images.has(src));
        for (const src of sources) images.add(src);
        if (hasNewImage) break;
      }
    } catch {
      failed++;
    }
  }
  const deduped = dedupeByPath([...images]);
  return { images: deduped, gallery: { found: await thumbnails.count(), clicked, failed,
    imageCount: deduped.length, limited: count < await thumbnails.count() || Date.now() - started >= budgetMs } };
}

// Color/variant swatch pickers — the SAME patterns collectProductImages()
// deliberately excludes from the default gallery (see `excluded`), used here
// on purpose: click each color, re-run the full gallery collection for it,
// and merge every color's complete photo set. Opt-in only (slower, more
// clicks — higher chance of bot-detection friction on sites like Macy's).
const SWATCHES = [
  '[class*="swatch" i]', '[class*="colorway" i]', '[class*="colorpicker" i]',
  '[class*="color-picker" i]', '[data-testid*="swatch" i]', '[data-testid*="color" i]',
].flatMap(root => [
  ...['button', '[role="radio"]', '[role="button"]', 'input[type="radio"]'].flatMap(control => [
    `${root}${control.startsWith('[') ? control : ':is(' + control + ')'}`,
    `${root} ${control}`,
  ]),
]).join(',');

// Only activate the already identified color control; never click an ancestor
// or a different page action when Playwright cannot deliver a pointer click.
function activateColorControl(el) {
  if (!el.isConnected || el.matches(':disabled') || el.getAttribute('aria-disabled') === 'true') {
    throw new Error('Color control is detached or disabled');
  }
  if (!el.matches('button, input[type="radio"], [role="radio"], [role="button"], label')) {
    throw new Error('Unsupported color control');
  }
  el.click();
}

function colorErrorSummary(error) {
  return String(error?.message || error).replace(/\x1b\[[0-9;]*m/g, '')
    .split('\n').filter(line => line.trim() && !line.includes('waiting for locator('))
    .map(line => line.slice(0, 240)).slice(-12).join('\n').slice(0, 2400);
}

async function collectAllColorImages(page, { maxColors = 6, perColorBudgetMs = 10000 } = {}) {
  const current = await collectGalleryImages(page, { budgetMs: perColorBudgetMs });
  const images = new Set(current.images);
  const colors = [{ label: null, imageCount: current.images.length, images: current.images }];

  const swatches = page.locator(SWATCHES);
  const total = await swatches.count().catch(() => 0);
  const count = Math.min(total, maxColors);
  const seenLabels = new Set();
  const attempts = [];
  for (let i = 0; i < count; i++) {
    const swatch = swatches.nth(i);
    let label = '';
    try {
      label = ((await swatch.getAttribute('aria-label')) || (await swatch.getAttribute('title')) ||
        (await swatch.getAttribute('data-color')) || (await swatch.getAttribute('value')) ||
        (await swatch.locator('img').first().getAttribute('alt').catch(() => '')) ||
        (await swatch.innerText().catch(() => '')) || '').trim();
    } catch {
      continue;
    }
    if (!label || seenLabels.has(label.toLowerCase())) continue;
    let stage = 'inspect-control';
    try {
      const disabled = await swatch.getAttribute('disabled');
      const ariaDisabled = await swatch.getAttribute('aria-disabled');
      if (disabled !== null || ariaDisabled === 'true' || /\bunavailable\b/i.test(label)) {
        attempts.push({ label, status: 'unavailable' });
        continue;
      }
      // Native radio inputs may be hidden beneath a styled, clickable label.
      const target = await swatch.evaluate(el => {
        const input = el.matches('input[type="radio"]');
        return { unsafe: !!el.closest('a[href], [class*="recommend" i], [id*="recommend" i], [class*="related" i], [class*="similar" i], [class*="recently" i], [class*="complete" i], [class*="shop-the-look" i], [class*="shopthelook" i], [class*="stylitics" i], [class*="product-card" i], [class*="product-tile" i]'), radio: input, labelFor: input && el.id && el.labels?.length ? el.id : null,
          selected: (input && el.checked) || el.getAttribute('aria-checked') === 'true' ||
            el.getAttribute('aria-pressed') === 'true' || el.getAttribute('aria-selected') === 'true' } ;
      });
      if (target.unsafe) {
        attempts.push({ label, status: 'unrelated-product' });
        continue;
      }
      seenLabels.add(label.toLowerCase());
      // The current color was collected above. Re-clicking it cannot change
      // the gallery and previously consumed the full six-second timeout.
      // Only trust explicit selection state, never guessed CSS class names.
      if (target.selected && current.images.length && colors.length === 1 &&
          attempts.every(attempt => ['already-selected', 'unavailable'].includes(attempt.status))) {
        colors[0].label = label;
        attempts.push({ label, status: 'already-selected' });
        continue;
      }
      let control = swatch;
      if (target.labelFor) {
        control = page.locator('label').filter({ has: swatch });
        if (!await control.count()) {
          control = page.locator(`label[for=${JSON.stringify(target.labelFor)}]`);
        }
        control = control.first();
      }
      stage = 'click';
      const before = await page.evaluate(collectProductImages);
      try {
        await control.click({ timeout: 2000, noWaitAfter: true });
      } catch (error) {
        if (!/timeout/i.test(String(error?.message || error))) throw error;
        // Styled swatches can have no pointer hit area. DOM activation still
        // runs their handlers; the gallery-change check below verifies success.
        stage = 'activate-control';
        await control.evaluate(activateColorControl);
      }
      stage = 'wait-gallery';
      // Require a changed, stable gallery before attributing photos to this color.
      let previous = '';
      let stable = 0;
      let ready = false;
      for (let poll = 0; poll < 24; poll++) {
        await page.waitForTimeout(250);
        const sources = await page.evaluate(collectProductImages);
        const signature = JSON.stringify([...sources].sort());
        const changed = sources.length && sources.some(src => !before.includes(src));
        stable = changed && signature === previous ? stable + 1 : 0;
        previous = signature;
        if (stable >= 3) { ready = true; break; }
      }
      if (!ready) {
        attempts.push({ label, status: 'unchanged-or-timeout' });
        continue;
      }
      stage = 'collect-gallery';
      const result = await collectGalleryImages(page, { budgetMs: perColorBudgetMs });
      for (const url of result.images) images.add(url);
      colors.push({ label, imageCount: result.images.length, images: result.images });
      attempts.push({ label, status: 'collected' });
    } catch (error) {
      attempts.push({ label, status: 'failed', stage,
        error: colorErrorSummary(error) });
      // Bấm lỗi ở 1 màu không chặn các màu còn lại.
    }
  }
  return { images: dedupeByPath([...images]), gallery: { ...current.gallery, colorAttempts: attempts }, colors,
    swatchesFound: total, limited: total > maxColors };
}

// DEBUG ONLY — does not affect which images get collected. Reports every
// Product entry found in the page's JSON-LD structured data (name/color/sku
// plus a few of its image URLs), to check whether a single entry aggregates
// photos across multiple color variants under one product name.
function inspectJsonLd() {
  const out = [];
  function visit(value) {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) return value.forEach(visit);
    const types = [].concat(value['@type'] || []);
    if (types.some(type => /(^|[/#])Product$/.test(type))) {
      const images = [].concat(value.image || []).map(i =>
        typeof i === 'string' ? i : (i && (i.contentUrl || i.url || i['@id'])) || '');
      out.push({
        name: value.name || '',
        color: value.color || '',
        sku: value.sku || value.mpn || '',
        brand: typeof value.brand === 'string' ? value.brand : (value.brand?.name || value.brand || ''),
        imageCount: images.length,
        images: images.slice(0, 3),
      });
    }
    Object.values(value).forEach(visit);
  }
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    try { visit(JSON.parse(script.textContent)); } catch { /* Other metadata may be invalid. */ }
  }
  return out;
}

// DEBUG ONLY — does not affect which images get collected. Reports every
// img.picture-image on the page (the lenient Macy's fallback selector) along
// with its alt text and nearby ancestor class chain, so a leak can be traced
// to the exact container (e.g. a "shop other colors" widget) and excluded by
// name — instead of guessing exclusion patterns blind.
function inspectPictureImages() {
  const isMacys = /(^|\.)macys\.com$/.test(new URL(document.baseURI).hostname);
  if (!isMacys) return [];
  const out = [];
  for (const img of document.querySelectorAll('img.picture-image')) {
    const chain = [];
    let el = img;
    for (let i = 0; i < 5 && el; i++) {
      const cls = typeof el.className === 'string' ? el.className.trim() : '';
      chain.push(el.tagName ? el.tagName.toLowerCase() + (cls ? '.' + cls.replace(/\s+/g, '.') : '') : '');
      el = el.parentElement;
    }
    out.push({ alt: img.getAttribute('alt') || '', chain });
  }
  return out.slice(0, 30);
}

// DEBUG ONLY — does not affect which images get collected. Finds any element
// whose own text is "Color" / "Color:" (the label shown above the swatch
// circles) and lists nearby interactive controls (button/role=radio/
// input[radio]/a) with their tag/class/role/aria-label/title/data-* — to find
// the exact markup for the real color-swatch buttons, so collectAllColorImages
// can click them instead of relying on guessed class-name patterns.
function inspectColorArea() {
  const out = [];
  const labelEls = [...document.querySelectorAll('body *')].filter(el => {
    const own = [...el.childNodes].filter(n => n.nodeType === 3).map(n => n.textContent.trim()).join(' ');
    return /^color\s*:?$/i.test(own);
  }).slice(0, 5);
  for (const label of labelEls) {
    const container = label.closest('div, section, fieldset') || label.parentElement;
    if (!container) continue;
    const candidates = [...container.querySelectorAll('button, [role="radio"], [role="button"], input[type="radio"], a')].slice(0, 10);
    const items = candidates.map(el => ({
      tag: el.tagName ? el.tagName.toLowerCase() : '',
      class: typeof el.className === 'string' ? el.className.slice(0, 100) : '',
      role: el.getAttribute('role') || '',
      ariaLabel: el.getAttribute('aria-label') || '',
      title: el.getAttribute('title') || '',
      dataAttrs: el.dataset ? Object.keys(el.dataset).slice(0, 5) : [],
    }));
    out.push({
      labelText: label.textContent.trim().slice(0, 50),
      containerTag: container.tagName ? container.tagName.toLowerCase() : '',
      containerClass: typeof container.className === 'string' ? container.className.slice(0, 100) : '',
      items,
    });
  }
  return out;
}

// DEBUG ONLY — does not affect which images get collected. Khi gallery trả
// về nhiều ảnh bất thường (nghi polluted bởi widget "Complete the Look" /
// "You may also like" mà `excluded` chưa biết tên class), liệt kê chuỗi
// element cha (tag/class/id, 6 cấp) của từng ảnh ĐÃ được collect — để biết
// NGAY ảnh lạ nằm trong khối nào, thêm đúng class đó vào `excluded`.
function inspectImageAncestors(urls) {
  const list = Array.isArray(urls) ? urls : [];
  return list.map(url => {
    let path;
    try { path = new URL(url, document.baseURI).pathname; } catch { path = url; }
    const img = [...document.querySelectorAll('img')].find(el =>
      el.currentSrc === url || el.src === url || (el.currentSrc || '').includes(path) || (el.src || '').includes(path));
    if (!img) return { url, matched: false };
    const chain = [];
    let el = img;
    for (let i = 0; i < 6 && el; i++) {
      chain.push({
        tag: el.tagName ? el.tagName.toLowerCase() : '',
        class: typeof el.className === 'string' ? el.className.slice(0, 100) : '',
        id: el.id || '',
      });
      el = el.parentElement;
    }
    return { url, matched: true, alt: img.getAttribute('alt') || '', chain };
  });
}

// DEBUG ONLY — does not affect which images get collected. Chạy khi
// selector/thumbnail thường tìm được gần như không có ảnh nào, để biết
// NGAY khối chứa ảnh thật của site đó (class/id/tag + có bao nhiêu <img>
// con) — sửa đúng 1 lần cho THUMBNAILS/selectors thay vì đoán mù từng site.
function diagnoseGalleryRoots() {
  const KNOWN_ROOTS = [
    '[class*="product-gallery"]', '[class*="product-images"]',
    '[id*="productImages"]', '[data-testid*="product-gallery"]',
    '[class*="image-grid"]', '[class*="imageGrid"]', '[class*="alt-img"]',
    '[id="altImages"]',
  ];
  const knownRootMatches = KNOWN_ROOTS.map(sel => {
    try { return { selector: sel, count: document.querySelectorAll(sel).length }; }
    catch { return { selector: sel, count: 0 }; }
  }).filter(r => r.count > 0);

  const describe = el => {
    const cls = typeof el.className === 'string' ? el.className.trim().slice(0, 80) : '';
    return (el.tagName || '').toLowerCase() + (el.id ? '#' + el.id : '') + (cls ? '.' + cls.replace(/\s+/g, '.') : '');
  };

  // Menu/nav/footer thường nhúng rất nhiều <img> ẩn (mega-menu, danh mục,
  // banner cookie...) — không liên quan tới ảnh sản phẩm, phải loại trước
  // khi đếm, nếu không sẽ báo nhầm y như thực tế gặp trên lacoste.com (khối
  // "js-nav-cookie" bị đếm nhầm là ứng viên gallery vì có 22 <img> ẩn).
  const isIrrelevantLandmark = el => !!el.closest('nav, header, footer, [role="navigation"], [aria-hidden="true"]');
  // offsetWidth/offsetHeight đòi hỏi layout engine thật (không dùng được
  // trong môi trường test jsdom, luôn trả 0) nên chỉ dựa vào display/visibility
  // khai báo tường minh — đủ bắt các trường hợp ẩn phổ biến (menu/overlay
  // dùng display:none hoặc visibility:hidden trước khi mở).
  const isHidden = el => {
    const style = document.defaultView.getComputedStyle(el);
    return style.display === 'none' || style.visibility === 'hidden';
  };

  // Khối gallery thật thường bị bọc qua nhiều lớp div/section trung gian chỉ
  // để styling (vd pdp-section bọc cả section chi tiết sản phẩm, không riêng
  // gallery) — nếu 1 khối chỉ có DUY NHẤT 1 con mang đúng số ảnh y hệt, lớp
  // bọc ngoài vô nghĩa, đi xuống lớp trong cùng mới là khối thật cần sửa.
  const narrowest = (el, imgCount) => {
    let cur = el;
    for (let i = 0; i < 10; i++) {
      const sameCountChildren = [...cur.children].filter(k => k.querySelectorAll('img').length === imgCount);
      if (sameCountChildren.length !== 1) break;
      cur = sameCountChildren[0];
    }
    return cur;
  };

  // Heuristic: bất kỳ khối nào (không phải body/html) chứa >= 3 thẻ <img>
  // con, đang HIỂN THỊ và không nằm trong nav/header/footer đều là ứng viên
  // gallery hợp lý — ưu tiên khối có nhiều ảnh nhất, bỏ qua khối lồng bên
  // trong 1 ứng viên đã báo cáo (tránh trùng lặp).
  const candidates = [];
  for (const el of document.querySelectorAll('div, section, ul, [role="list"]')) {
    if (isIrrelevantLandmark(el) || isHidden(el)) continue;
    const imgCount = el.querySelectorAll('img').length;
    if (imgCount < 3) continue;
    candidates.push({ el: narrowest(el, imgCount), imgCount });
  }
  candidates.sort((a, b) => b.imgCount - a.imgCount);
  const reported = [];
  for (const c of candidates) {
    if (reported.length >= 8) break;
    if (reported.some(r => r.el.contains(c.el) || c.el.contains(r.el))) continue;
    reported.push(c);
  }

  // narrowest() chỉ đi xuống được khi có ĐÚNG 1 con mang y hệt số ảnh — khi
  // 1 khối (vd 'pdp-section') gom nhiều vùng khác nhau đều có ảnh (gallery +
  // review + sản phẩm gợi ý...), không có wrapper trung gian nào để lách
  // qua. Dựng CÂY đệ quy (tối đa 3 lớp con) của TOP 3 candidate để lần dần
  // xuống đúng carousel thật — 1 lớp con nhiều lúc vẫn còn rộng (vd 1 'aside'
  // sản phẩm gợi ý nằm cùng cấp carousel trong 1 'article' layout).
  const buildChildTree = (el, depth) => {
    if (depth <= 0) return undefined;
    const children = [...el.children]
      .map(k => ({ el: k, imgCount: k.querySelectorAll('img').length }))
      .filter(k => k.imgCount >= 1)
      .sort((a, b) => b.imgCount - a.imgCount)
      .slice(0, 6);
    if (!children.length) return undefined;
    return children.map(c => ({
      describe: describe(c.el),
      imgCount: c.imgCount,
      children: buildChildTree(c.el, depth - 1),
    }));
  };

  return {
    totalImgOnPage: document.querySelectorAll('img').length,
    knownRootMatches,
    candidateContainers: reported.map((c, i) => ({
      describe: describe(c.el),
      imgCount: c.imgCount,
      children: i < 3 ? buildChildTree(c.el, 3) : undefined,
    })),
  };
}

module.exports = { collectProductImages, collectGalleryImages, collectAllColorImages, inspectPictureImages, inspectJsonLd, inspectColorArea, inspectImageAncestors, diagnoseGalleryRoots };
