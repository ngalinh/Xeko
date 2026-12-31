// Runs inside page.evaluate (also exercised against DOM fixtures).
function extractCategoryProducts() {
  const products = new Map();
  const clean = value => String(value || '').replace(/\s+/g, ' ').trim();
  // Lỗi của chính website: tên ghép từ dữ liệu trống nên dính chữ "undefined"/"null"
  // (thực tế gặp trên stanley1913.com: "…Straw Tumbler undefined Soft Pink").
  const cleanTitle = value => clean(clean(value).replace(/(^|\s)(?:undefined|null)(?=\s|$)/g, '$1'));
  // Không còn khoá cứng domain/đường dẫn của Macy's — chỉ yêu cầu link cùng
  // site (tránh gom nhầm link quảng cáo/affiliate ngoài trang) và ảnh https.
  const pageHost = (() => { try { return new URL(document.baseURI).hostname; } catch { return ''; } })();
  const productUrl = value => {
    try {
      const u = new URL(value, location.href);
      if (u.protocol !== 'https:' || u.hostname !== pageHost) return null;
      // Macy's dùng CHUNG 1 đường dẫn slug cho nhiều sản phẩm khác nhau, chỉ
      // phân biệt bằng query ?ID= — giữ nguyên cách lấy id này cho đúng site
      // đó. Site khác thì dùng path+query làm id (không biết quy ước riêng).
      const macysId = /(^|\.)macys\.com$/.test(u.hostname) ? (u.searchParams.get('ID') || u.searchParams.get('id')) : null;
      u.hash = '';
      if (macysId) { u.search = ''; u.searchParams.set('ID', macysId); }
      return { url: u.href, id: macysId || (u.pathname + u.search) };
    } catch { return null; }
  };
  // Nhiều site (Macy's, Tommy...) phục vụ ảnh qua Adobe Scene7 Image Server —
  // nhận ra qua đường dẫn "/is/image/..." bất kể domain riêng của từng site
  // (slimages.macysassets.com, shoptommy.scene7.com...). Ảnh card category
  // thường được site tự thu nhỏ bằng ?wid=/&hei= (vd 428x564) — bỏ hei (ép
  // crop cố định) và tăng wid để lấy bản to hơn, giữ nguyên tỉ lệ gốc.
  function upsizeScene7Image(url) {
    if (!url.pathname.startsWith('/is/image/')) return;
    if ([...url.searchParams.keys()].some(key => /sign|token|auth/i.test(key))) return;
    // calvinklein.scene7.com từ chối thẳng (lỗi "illegal image size") từ
    // wid=1750 trở lên — đã verify bằng curl (1700 OK, 1750/2000 đều 403).
    // Ép thẳng 1700 cho site này thay vì 2000 để ảnh category/download có
    // chất lượng tốt nhất mà vẫn tải được, không phải rơi về bản gốc nhỏ
    // (thumbnailFallback) ở mọi lần. Site Scene7 khác (Macy's, Tommy...)
    // vẫn chấp nhận 2000 bình thường.
    const isCalvinKlein = /(^|\.)calvinklein\.scene7\.com$/i.test(url.hostname);
    const width = isCalvinKlein ? 1700 : Math.max(2000, Number(url.searchParams.get('wid')) || 0);
    url.searchParams.set('wid', String(width));
    url.searchParams.delete('hei');
  }
  // Sephora phục vụ ảnh qua CDN riêng (không phải Scene7) — kích thước điều
  // khiển bằng ?imwidth= (vd imwidth=315/630 cho ảnh card category). Đã
  // verify bằng curl: tăng imwidth lên 2000+ vẫn trả 200 OK, CDN tự giới hạn
  // ở kích thước gốc thật của ảnh thay vì từ chối thẳng như
  // calvinklein.scene7.com — không cần dè dặt mức trần riêng.
  function upsizeSephoraImage(url) {
    if (!/(^|\.)sephora\.com$/i.test(url.hostname)) return;
    if (!url.searchParams.has('imwidth')) return;
    const width = Math.max(2000, Number(url.searchParams.get('imwidth')) || 0);
    url.searchParams.set('imwidth', String(width));
  }
  // Shopify (Stanley 1913...) phục vụ ảnh qua 2 kiểu gắn kích thước: hậu tố
  // trong tên file trên domain CDN dùng chung "cdn.shopify.com" (vd
  // "...Front_412x412.png") hoặc query "?width=" trên domain riêng của shop
  // qua đường dẫn proxy "/cdn/shop/..." (vd width=960). Bỏ hậu tố tên file để
  // lấy lại ảnh gốc full-res, và nâng "width" lên mức cao — Shopify CDN chỉ
  // co nhỏ theo yêu cầu, không phóng to quá ảnh gốc nên không sợ bị từ chối
  // như Scene7. Bỏ "height" đi kèm để tránh crop lệch tỉ lệ khi chỉ cần ảnh to hơn.
  function upsizeShopifyImage(url) {
    if (!/(^|\.)shopify\.com$/i.test(url.hostname) && !/\/cdn\/shop\//i.test(url.pathname)) return;
    url.pathname = url.pathname.replace(/_\d+x\d+(?=\.[a-z0-9]+$)/i, '');
    if (url.searchParams.has('width')) {
      const width = Math.max(2000, Number(url.searchParams.get('width')) || 0);
      url.searchParams.set('width', String(width));
      url.searchParams.delete('height');
    }
  }
  const imageUrl = value => {
    // "" (src rỗng/thiếu) resolve thành chính URL trang qua new URL(), không
    // phải lỗi cú pháp — phải chặn tay trước khi coi là ảnh hợp lệ. Dùng cả
    // làm predicate cho .find() bên dưới nên PHẢI trả về string ('' là falsy),
    // không được đổi sang trả object.
    if (!value) return '';
    try {
      const u = new URL(value, location.href);
      if (u.protocol !== 'https:') return '';
      upsizeScene7Image(u);
      upsizeSephoraImage(u);
      upsizeShopifyImage(u);
      return u.href;
    } catch { return ''; }
  };
  // Đoạn mô tả của Macy's dính liền tên + giá. Hàng thường ghi "Current price $X",
  // hàng Clearance ghi "Now $X" ("…BagClearanceNow $150.00; 40% off;…Previous price $250.00").
  function splitTitlePriceBlob(raw) {
    const text = String(raw || '');
    const idx = text.search(/[Cc]urrent [Pp]rice|Now\s*\$\d|[Pp]revious [Pp]rice/);
    if (idx === -1) return { title: text, blob: '' };
    // Nhãn khuyến mãi dính ngay sau tên, không có khoảng trắng ("SetDeal", "BagClearance").
    const title = text.slice(0, idx).trim().replace(/([^\sA-Z])(?:Clearance|Deal|Sale|Special)$/, '$1');
    return { title, blob: text.slice(idx) };
  }
  function parsePriceBlob(blob) {
    const money = '(\\$\\d[\\d,.]*(?:\\s*[-–—]\\s*\\$\\d[\\d,.]*)?)';
    const sale = blob.match(new RegExp('(?:current price\\D*?|now\\s*)' + money, 'i'))?.[1];
    if (!sale) return '';
    const off = blob.match(/(\d+)%\s*off/i)?.[1];
    const prev = blob.match(new RegExp('previous price\\D*?' + money, 'i'))?.[1];
    let out = sale;
    if (off) out += ' (-' + off + '%)';
    if (prev && prev !== sale) out += ' · Giá gốc ' + prev;
    return out;
  }
  // Macy's bản Vue mới: giá bán nằm trong .badge-price-section, giá gốc gạch
  // ngang nằm trong .price-strike-sm — cả 2 đều aria-hidden="true" (ẩn với
  // screen-reader) nên không lẫn trong blob "Current price.../Previous
  // price..." của đoạn mô tả; đôi khi blob chỉ có % off mà THIẾU hẳn
  // "Previous price" dù sản phẩm chắc chắn có giá gốc. Đáng tin hơn blob và
  // hơn hẳn .price/.prices chung chung (có lúc khớp nhầm đúng giá gốc) —
  // ưu tiên cao nhất khi có.
  function extractBadgePrice(card) {
    const badge = card?.querySelector('.badge-price-section');
    if (!badge) return '';
    const badgeText = clean(badge.textContent);
    const sale = badgeText.match(/\$[\d,]+(?:\.\d{2})?/)?.[0];
    if (!sale) return '';
    const off = badgeText.match(/(\d+)%/)?.[1];
    const strike = card.querySelector('.price-strike-sm, del, s, strike');
    const orig = strike ? clean(strike.textContent).match(/\$[\d,]+(?:\.\d{2})?/)?.[0] : '';
    let out = sale;
    if (off) out += ' (-' + off + '%)';
    if (orig && orig !== sale) out += ' · Giá gốc ' + orig;
    return out;
  }
  function add(url, title, image, price, card) {
    const link = productUrl(url);
    const thumbnail = imageUrl(image);
    if (!link || !thumbnail) return;
    // URL gốc trước khi ép to (upsizeScene7Image) — một số site (thực tế gặp
    // trên calvinklein.scene7.com) giới hạn kích thước tối đa THẤP HƠN mức đã
    // ép và từ chối thẳng request (lỗi "illegal image size"), trong khi site
    // khác (Macy's, Tommy) chấp nhận bình thường. Không biết trước giới hạn
    // riêng của từng site nên không đoán 1 con số an toàn chung — giữ URL gốc
    // làm fallback để category-deal.js tự thử lại khi ảnh lỗi tải.
    let fallback = '';
    try {
      const raw = new URL(image, location.href).href;
      if (raw !== thumbnail) fallback = raw;
    } catch {}
    const old = products.get(link.id);
    const { title: titlePart, blob } = splitTitlePriceBlob(title);
    const badgePrice = extractBadgePrice(card);
    // Đoạn blob accessible (vd "Current price $X; N% off;...Previous price
    // $Y...") đã TỰ GHI RÕ đâu là giá hiện tại/giá gốc — đáng tin hơn hẳn 1
    // phần tử .price/.prices tìm mù trên card, vì card giảm giá nhiều mức
    // (clearance/FRIEND, kiểu macys.com) hay có phần tử chỉ chứa giá gốc mà
    // selector không phân biệt được là giá gốc. Ưu tiên blob trước; chỉ dùng
    // phần tử .price/.prices khi không có blob để đọc.
    const parsedPrice = parsePriceBlob(blob);
    const cleanedPrice = parsedPrice ? '' : clean(price);
    const finalPrice = badgePrice || parsedPrice || cleanedPrice || old?.price || '';
    const entry = { ...link, title: cleanTitle(titlePart) || old?.title || 'Sản phẩm', thumbnail, thumbnailFallback: fallback || old?.thumbnailFallback || '', price: finalPrice };
    // Không đọc được giá — kèm theo RAW html của khối card để biết giá thật
    // (nếu có) đang nằm ở đâu/dùng class gì, thay vì đoán lại selector mù.
    // Giữ nguyên field cũ của bản ghi trước nếu bản ghi mới này không có card
    // (vd JSON-LD fallback gọi add() không truyền card).
    if (!finalPrice && card) entry._cardHtml = clean(card.outerHTML || '').slice(0, 300);
    else if (!finalPrice && old?._cardHtml) entry._cardHtml = old._cardHtml;
    products.set(link.id, entry);
  }
  // Quét MỌI link cùng site (trước đây chỉ link chứa "/shop/product/" của
  // Macy's) — bù lại bằng lọc ảnh nhỏ (icon/logo) để giảm nhiễu từ link menu,
  // social, v.v. Chỉ áp dụng khi ảnh đã tải xong (naturalWidth > 0), để không
  // loại nhầm ảnh sản phẩm thật đang lazy-load mà chưa kịp tải tới nơi.
  //
  // Mega-menu điều hướng (vd "Gifts for Him/Her", "Shop Now") cũng là
  // <a><img> hợp lệ và ảnh đủ lớn — thực tế gặp trên lacoste.com: 90/90
  // "sản phẩm" quét được đều là link trong nav, ảnh lấy từ thư mục
  // "Navigation/push-menu...", không có giá — lấp đầy luôn giới hạn 120 kết
  // quả trước khi tới được sản phẩm thật. Loại nav/header/footer trước,
  // giống cách đã làm cho gallery ảnh (diagnoseGalleryRoots).
  const isNavLandmark = el => !!el.closest('nav, header, footer, [role="navigation"]');

  // Nhiều site (vd belk.com) chỉ dùng Tailwind utility class cho giá
  // ("font-bold text-utilities-red-700"), không có class ngữ nghĩa nào để
  // khoá theo tên như .price/.prices — đoán tên class sẽ không ổn định. Thay
  // vào đó tìm 1 element LÁ (không có element con) mà TOÀN BỘ text CHỈ là số
  // tiền dạng "$12.34" hoặc "$36.00 - $54.00", khác hẳn mô tả quảng cáo nhúng dấu $ trong 1 câu dài
  // (vd "$69 with any Clinique purchase") — giá thật không bao giờ đứng
  // riêng 1 mình trong 1 câu mô tả như vậy.
  // Card giảm giá nhiều mức (clearance + sale + giá gốc, kiểu Macy's) có thể có
  // NHIỀU phần tử cùng khớp .price/.prices (vd 1 cái data-auto="price-original",
  // 1 cái data-auto="price-sales") — lấy phần tử ĐẦU TIÊN khớp (querySelector)
  // có thể vớ đúng giá gốc bị gạch ngang thay vì giá bán thật. Loại các phần tử
  // rõ ràng là giá gốc (gạch ngang, class/data-auto original/regular/was/list)
  // trước khi chọn; nếu còn nhiều ứng viên không rõ giá gốc, lấy giá trị THẤP
  // NHẤT (giống cách product-price.js xử lý trang chi tiết sản phẩm).
  function looksLikeOriginalPrice(el) {
    if (el.closest('del, s, strike')) return true;
    const hint = (el.className || '') + ' ' + (el.getAttribute?.('data-auto') || '') + ' ' + (el.getAttribute?.('data-testid') || '');
    if (/original|regular|was-price|list-price|price-list/i.test(hint)) return true;
    try {
      const deco = window.getComputedStyle(el).textDecorationLine || window.getComputedStyle(el).textDecoration || '';
      if (/line-through/.test(deco)) return true;
    } catch {}
    return false;
  }
  // Giá gốc gạch ngang nhiều site còn lồng thêm 1 nhãn chỉ dành cho screen
  // reader ngay trước số tiền (thực tế gặp trên belk.com:
  // <span class="...line-through..."><span class="sr-only">Original price
  // </span>$74.50</span>) — phần tử này KHÔNG còn là lá (có 1 con) nên bị loại
  // ngay từ đầu nếu chỉ chấp nhận el.children.length === 0. Cho phép phần tử
  // có duy nhất (các) con sr-only/visually-hidden, rồi đọc phần text còn lại
  // sau khi bỏ các con đó.
  function bareMoneyText(el) {
    if (!el.children.length) return (el.textContent || '').trim();
    const isHiddenLabel = child => /(?:^|\s)sr-only(?:\s|$)/i.test(child.className || '') || /visually-?hidden/i.test(child.className || '');
    if (![...el.children].every(isHiddenLabel)) return null;
    const clone = el.cloneNode(true);
    clone.querySelectorAll('*').forEach(n => n.remove());
    return (clone.textContent || '').trim();
  }
  function findIsolatedPrice(container) {
    if (!container) return '';
    const isolated = [];
    for (const el of container.querySelectorAll('*')) {
      const text = bareMoneyText(el);
      const match = text?.match(/^\$([\d,]+(?:\.\d{2})?)(?:\s*[-–—]\s*\$([\d,]+(?:\.\d{2})?))?$/);
      if (!match) continue;
      const value = Number(match[1].replace(/,/g, ''));
      const upper = match[2] ? Number(match[2].replace(/,/g, '')) : value;
      isolated.push({ text, value, upper, original: looksLikeOriginalPrice(el) });
    }
    if (!isolated.length) return '';
    const pool = isolated.filter(p => !p.original);
    const candidates = pool.length ? pool : isolated;
    candidates.sort((a, b) => a.value - b.value);
    const sale = candidates[0];
    // looksLikeOriginalPrice() đã nhận đúng phần tử giá gốc gạch ngang (kể cả
    // khi site chỉ dùng Tailwind utility class như belk.com), nhưng trước đây
    // chỉ dùng để LOẠI nó khỏi `pool` rồi bỏ luôn — không ghép vào kết quả nên
    // card chỉ còn hiện mỗi giá sale, mất hẳn giá gốc dù đã tìm thấy.
    const original = isolated.filter(p => p.original).sort((a, b) => b.value - a.value)[0];
    return sale.text + (original && (original.value !== sale.value || original.upper !== sale.upper) ? ' · Giá gốc ' + original.text : '');
  }

  for (const a of document.querySelectorAll('a[href]')) {
    if (isNavLandmark(a)) continue;
    // Ảnh PHẢI nằm trong chính thẻ <a> — tín hiệu chung cho "đây là link ảnh
    // sản phẩm" trên hầu hết site, và tránh việc fallback ra card/body rộng
    // (không còn giới hạn theo "/shop/product/") vô tình vơ luôn ảnh của link
    // khác gần đó (ví dụ link phân trang "Next" từng bị nhầm thành sản phẩm).
    const img = a.querySelector('.slideshow-item.active img') || a.querySelector('img');
    if (!img) continue;
    if (img.naturalWidth > 0 && (img.naturalWidth < 150 || img.naturalHeight < 150)) continue;
    const card = a.closest('[data-product-id], [data-productid], .productThumbnail, .product-thumbnail, .product-tile, .productTile, li') || a.parentElement;
    const source = [img.currentSrc, img.getAttribute('data-src'), img.getAttribute('data-lazy-src'), img.src, ...(img.getAttribute('srcset') || '').split(',').map(s => s.trim().split(/\s+/)[0])].find(imageUrl);
    const title = card?.querySelector('.productDescription, .product-description, [data-testid="product-title"], .product-name');
    const priceEls = card ? [...card.querySelectorAll('.prices, .price, .product-price, [data-testid="product-price"]')] : [];
    const priceEl = priceEls.find(el => !looksLikeOriginalPrice(el)) || priceEls[0];
    add(a.href, title?.textContent || img.alt || a.getAttribute('aria-label') || a.textContent, source, priceEl?.textContent || findIsolatedPrice(card), card);
  }
  function visit(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(visit); return; }
    const types = [].concat(node['@type'] || []);
    if (types.includes('Product')) {
      const image = Array.isArray(node.image) ? node.image[0] : node.image;
      const offer = Array.isArray(node.offers) ? node.offers[0] : node.offers;
      const price = offer?.price ?? offer?.lowPrice;
      const link = productUrl(node.url || offer?.url);
      if (link && !products.has(link.id)) add(link.url, node.name, typeof image === 'object' ? image?.url : image, price == null ? '' : [offer.priceCurrency, price].filter(Boolean).join(' '));
    }
    Object.values(node).forEach(visit);
  }
  // Chỉ đọc JSON-LD như PHƯƠNG ÁN DỰ PHÒNG CUỐI khi quét DOM không ra sản
  // phẩm nào (site render bằng JS/che tên class không đoán được). Nếu DOM đã
  // quét ra sản phẩm thật rồi thì KHÔNG đọc JSON-LD nữa — thực tế gặp trên
  // stanley1913.com: trang /collections/sale nhúng sẵn schema.org Product
  // của cả sản phẩm KHÔNG hiển thị trên trang (vd widget gợi ý ẩn/sản phẩm
  // liên quan của app bên thứ 3), nên JSON-LD lẫn thêm sản phẩm không có
  // thật trên trang vào kết quả dù DOM đã quét đủ và đúng.
  if (!products.size) {
    for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
      try { visit(JSON.parse(script.textContent)); } catch {}
    }
  }
  const next = [...document.querySelectorAll('a[rel="next"], a[aria-label], .pagination a')].find(a => !a.matches('[aria-disabled="true"], .disabled') && (a.rel === 'next' || /^(next|next page|trang sau)$/i.test(clean(a.getAttribute('aria-label') || a.textContent))));
  return { products: [...products.values()].slice(0, 120), nextUrl: next?.href || null };
}

// DEBUG ONLY — does not affect which products get collected. Chạy khi
// extractCategoryProducts() không ra sản phẩm nào, để biết chính xác bị
// cản ở bước nào: không có <a> nào chứa <img>, ảnh bị loại vì quá nhỏ, hay
// không tìm được URL ảnh nào hợp lệ (site dùng attribute lazy-load khác
// data-src/data-lazy-src/srcset mà code chưa biết tới).
function diagnoseCategoryLinks() {
  const pageHost = (() => { try { return new URL(document.baseURI).hostname; } catch { return ''; } })();
  const isNavLandmark = el => !!el.closest('nav, header, footer, [role="navigation"]');
  const anchors = [...document.querySelectorAll('a[href]')];
  let withImg = 0, tooSmall = 0, noThumbnailUrl = 0, crossOriginOrInvalid = 0, skippedNav = 0;
  const samples = [];
  for (const a of anchors) {
    if (isNavLandmark(a)) { skippedNav++; continue; }
    const img = a.querySelector('.slideshow-item.active img') || a.querySelector('img');
    if (!img) continue;
    withImg++;
    if (img.naturalWidth > 0 && (img.naturalWidth < 150 || img.naturalHeight < 150)) { tooSmall++; continue; }
    let linkOk = false;
    try {
      const u = new URL(a.href, location.href);
      linkOk = u.protocol === 'https:' && u.hostname === pageHost;
    } catch {}
    if (!linkOk) { crossOriginOrInvalid++; continue; }
    const candidates = [img.currentSrc, img.getAttribute('data-src'), img.getAttribute('data-lazy-src'), img.src,
      ...(img.getAttribute('srcset') || '').split(',').map(s => s.trim().split(/\s+/)[0])];
    const resolved = candidates.find(v => { if (!v) return false; try { return new URL(v, location.href).protocol === 'https:'; } catch { return false; } });
    if (!resolved) {
      noThumbnailUrl++;
      if (samples.length < 5) {
        samples.push({
          href: a.href.slice(0, 120),
          imgClass: typeof img.className === 'string' ? img.className.slice(0, 100) : '',
          attrs: ['src', 'data-src', 'data-lazy-src', 'data-original', 'data-srcset', 'srcset', 'data-bg', 'data-background'].reduce((o, name) => {
            const v = img.getAttribute(name);
            if (v) o[name] = v.slice(0, 120);
            return o;
          }, {}),
        });
      }
    }
  }
  return {
    totalAnchors: anchors.length,
    skippedNav,
    anchorsWithImg: withImg,
    rejectedTooSmall: tooSmall,
    rejectedCrossOriginOrInvalid: crossOriginOrInvalid,
    rejectedNoThumbnailUrl: noThumbnailUrl,
    samples,
  };
}

module.exports = { extractCategoryProducts, diagnoseCategoryLinks };
