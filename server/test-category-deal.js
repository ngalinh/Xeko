const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const { extractCategoryProducts, diagnoseCategoryLinks } = require('./src/playwright/category-products');
const { validateCategoryUrl, ABORTED_NAV_ERROR } = require('./src/playwright/get-category');
const read = f => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');
const image = 'https://slimages.macysassets.com/is/image/MCY/products/1.jpg';
const product = id => ({ id, url: 'https://www.macys.com/shop/product/dress?ID=' + id, thumbnail: image, title: 'Dress ' + id, price: '$20' });
const tick = () => new Promise(resolve => setImmediate(resolve));

// "Viết từng sản phẩm" chỉ mở khung soạn; bấm nút trong bài đang mở thì AI mới viết.
const writeOpen = get => [...get('ai-each-list').children].find(row => !row.hidden).querySelector('.category-ai-each-rewrite').click();

test('category URL accepts any https site (not Macy\u2019s-only) and rejects http/credentials/port/private hosts', () => {
  assert.equal(validateCategoryUrl('https://www.macys.com/shop/sale?id=80422'), 'https://www.macys.com/shop/sale?id=80422');
  // Not restricted to Macy's anymore — other retailers and product-shaped URLs
  // are now accepted too, since the UI mode toggle already disambiguates intent.
  assert.equal(validateCategoryUrl('https://usa.tommy.com/en/sale'), 'https://usa.tommy.com/en/sale');
  assert.equal(validateCategoryUrl(product('1').url), product('1').url);
  for (const url of ['http://www.macys.com/shop/sale', 'https://localhost/shop/sale', 'https://user@www.macys.com/shop/sale', 'https://www.macys.com:999/shop/sale', 'oops']) assert.throws(() => validateCategoryUrl(url));
});

test('ABORTED_NAV_ERROR (get-category) nhận diện lỗi điều hướng bị huỷ ngang để coi như 1 lần bị chặn bot, không phải lỗi khác', () => {
  for (const message of ['page.goto: NS_BINDING_ABORTED', 'net::ERR_ABORTED', 'net::ERR_CONNECTION_RESET', 'net::ERR_CONNECTION_CLOSED', 'net::ERR_EMPTY_RESPONSE']) {
    assert.equal(ABORTED_NAV_ERROR.test(message), true, message);
  }
  for (const message of ['page.goto: Timeout 45000ms exceeded.', 'net::ERR_NAME_NOT_RESOLVED']) {
    assert.equal(ABORTED_NAV_ERROR.test(message), false, message);
  }
});

test('extracts lazy thumbnail and price, deduplicates links, finds pagination', () => {
  const dom = new JSDOM(`<ul><li data-product-id="1"><a href="/shop/product/dress?ID=1&tracking=x"><img src="data:image/gif;base64,x" data-src="${image}" alt="Dress"></a><a href="/shop/product/dress?ID=1">Dress</a><div class="prices">Sale $20</div></li><li><a href="https://evil.test/shop/product/x"><img src="${image}"></a></li></ul><a rel="next" href="/shop/sale/Pageindex/2?id=80422">Next</a>`, { url: 'https://www.macys.com/shop/sale?id=80422', runScripts: 'outside-only' });
  const data = dom.window.eval('(' + extractCategoryProducts.toString() + ')()');
  assert.equal(data.products.length, 1);
  assert.equal(data.products[0].thumbnail, image + '?wid=2000');
  assert.equal(data.products[0].price, 'Sale $20');
  assert.equal(data.products[0].url, product('1').url);
  assert.match(data.nextUrl, /Pageindex\/2/);
  dom.window.close();
});

test('upsizes Scene7-served category thumbnails (Macy\u2019s, Tommy...) by dropping the fixed hei and raising wid', () => {
  const small = 'https://shoptommy.scene7.com/is/image/ShopTommy/XM06111_RBL_main?wid=428&hei=564&qlt=80';
  const dom = new JSDOM(`<ul><li><a href="/en/p/jacket-123"><img src="${small}" alt="Coat"></a></li></ul>`, { url: 'https://usa.tommy.com/en/sale', runScripts: 'outside-only' });
  const data = dom.window.eval('(' + extractCategoryProducts.toString() + ')()');
  const thumb = new URL(data.products[0].thumbnail);
  assert.equal(thumb.searchParams.get('wid'), '2000');
  assert.equal(thumb.searchParams.has('hei'), false);
  assert.equal(thumb.searchParams.get('qlt'), '80', 'other query params stay untouched');
  dom.window.close();
});

test('upsizes Sephora category thumbnails by raising ?imwidth= (CDN riêng, không phải Scene7, verify curl: imwidth=2000+ vẫn 200 OK thay vì từ chối)', () => {
  const small = 'https://www.sephora.com/productimages/sku/s2556751-main-zoom.jpg?pb=allure-2024-bestofbeauty&imwidth=630';
  const dom = new JSDOM(`<ul><li><a href="/p/the-ordinary-the-mini-essentials-set-P12345"><img src="${small}" alt="Set"></a></li></ul>`, { url: 'https://www.sephora.com/shop/new-makeup', runScripts: 'outside-only' });
  const data = dom.window.eval('(' + extractCategoryProducts.toString() + ')()');
  const thumb = new URL(data.products[0].thumbnail);
  assert.equal(thumb.searchParams.get('imwidth'), '2000');
  assert.equal(thumb.searchParams.get('pb'), 'allure-2024-bestofbeauty', 'other query params stay untouched');
  dom.window.close();
});

test('leaves non-Sephora images and Sephora images without ?imwidth= untouched', () => {
  const noWidth = 'https://www.sephora.com/productimages/sku/s2556751-main-zoom.jpg';
  const otherSite = 'https://images.example.com/photo.jpg?imwidth=315';
  const dom = new JSDOM(`<ul>
    <li><a href="/p/a-P1"><img src="${noWidth}" alt="A"></a></li>
    <li><a href="/p/b-P2"><img src="${otherSite}" alt="B"></a></li>
  </ul>`, { url: 'https://www.sephora.com/shop/new-makeup', runScripts: 'outside-only' });
  const data = dom.window.eval('(' + extractCategoryProducts.toString() + ')()');
  assert.equal(data.products[0].thumbnail, noWidth);
  assert.equal(data.products[1].thumbnail, otherSite);
  dom.window.close();
});

test('leaves signed/token Scene7 image URLs untouched', () => {
  const signed = 'https://shoptommy.scene7.com/is/image/ShopTommy/XM06111_RBL_main?wid=428&hei=564&token=abc123';
  const dom = new JSDOM(`<ul><li><a href="/en/p/jacket-123"><img src="${signed}" alt="Coat"></a></li></ul>`, { url: 'https://usa.tommy.com/en/sale', runScripts: 'outside-only' });
  const data = dom.window.eval('(' + extractCategoryProducts.toString() + ')()');
  assert.equal(data.products[0].thumbnail, signed);
  dom.window.close();
});

test('upsizes calvinklein.scene7.com thumbnails to wid=1700 (not 2000) — CDN riêng site này từ chối thẳng (lỗi "illegal image size") từ wid=1750 trở lên, đã verify bằng curl; giữ URL gốc làm thumbnailFallback để category-deal.js tự thử lại khi ảnh vẫn lỗi tải', () => {
  const small = 'https://calvinklein.scene7.com/is/image/CalvinKlein/4RG776G_VXZ_main?wid=428&hei=564&qlt=80';
  const dom = new JSDOM(`<ul><li><a href="/en/p/jacket-123"><img src="${small}" alt="Jacket"></a></li></ul>`, { url: 'https://www.calvinklein.us/en/sale', runScripts: 'outside-only' });
  const data = dom.window.eval('(' + extractCategoryProducts.toString() + ')()');
  assert.equal(data.products[0].thumbnail, small.replace('wid=428&hei=564', 'wid=1700'));
  assert.equal(data.products[0].thumbnailFallback, small);
  dom.window.close();
});

test('thumbnailFallback stays empty when the thumbnail was not upsized (signed URL, or a non-Scene7 image)', () => {
  const signed = 'https://shoptommy.scene7.com/is/image/ShopTommy/XM06111_RBL_main?wid=428&hei=564&token=abc123';
  const plain = 'https://images.tommy.test/jacket.jpg';
  const dom = new JSDOM(`<ul>
    <li><a href="/en/p/jacket-123"><img src="${signed}" alt="Coat"></a></li>
    <li><a href="/en/p/shirt-456"><img src="${plain}" alt="Shirt"></a></li>
  </ul>`, { url: 'https://usa.tommy.com/en/sale', runScripts: 'outside-only' });
  const data = dom.window.eval('(' + extractCategoryProducts.toString() + ')()');
  assert.equal(data.products[0].thumbnailFallback, '');
  assert.equal(data.products[1].thumbnailFallback, '');
  dom.window.close();
});

test('extracts products from a generic (non-Macy\u2019s) site with no special markup', () => {
  const tommyImage = 'https://images.tommy.test/jacket.jpg';
  const dom = new JSDOM(`<ul>
    <li><a href="/en/p/jacket-123"><img src="${tommyImage}" alt="Black Bomber Jacket"></a></li>
    <li><a href="/en/sale/Pageindex/2">Next page</a></li>
  </ul>`, { url: 'https://usa.tommy.com/en/sale', runScripts: 'outside-only' });
  const data = dom.window.eval('(' + extractCategoryProducts.toString() + ')()');
  assert.equal(data.products.length, 1, 'only the product link (with its own <img>) counts, not the plain pagination link');
  assert.equal(data.products[0].thumbnail, tommyImage);
  assert.equal(data.products[0].url, 'https://usa.tommy.com/en/p/jacket-123');
  assert.equal(data.products[0].title, 'Black Bomber Jacket', 'falls back to alt text when there is no known title class');
  dom.window.close();
});

test('splits mashed title/price text from Macy\u2019s product-description blob', () => {
  const title = "Created For Macy's 5-Piece Eye Candy Makeup Icons SetDealCurrent price $15.00; 50% off;$15.00 (50% off)Previous price $30.00;$30.00$70.00 valuefree gift with purchase (8)";
  const dom = new JSDOM(`<ul><li data-product-id=\"1\"><a href=\"/shop/product/dress?ID=1\"><img src=\"${image}\"></a><div class=\"product-description\">${title}</div></li></ul>`, { url: 'https://www.macys.com/shop/sale', runScripts: 'outside-only' });
  const data = dom.window.eval('(' + extractCategoryProducts.toString() + ')()');
  assert.equal(data.products.length, 1);
  assert.equal(data.products[0].title, "Created For Macy's 5-Piece Eye Candy Makeup Icons Set");
  assert.equal(data.products[0].price, '$15.00 (-50%) \u00b7 Gi\u00e1 g\u1ed1c $30.00');
  dom.window.close();
});

test('bỏ chữ "undefined"/"null" do website ghép tên lỗi (thực tế gặp trên stanley1913.com)', () => {
  const names = ['Stanley 1913 The Quencher® Straw Tumbler undefined Soft Pink Night Sky', 'undefined undefined Mug null', 'Undefined Beauty Oil', 'undefined'];
  const dom = new JSDOM('<ul>' + names.map((name, i) => `<li><a href="/products/p-${i}"><img src="${image}?n=${i}" width="200" height="200" alt="${name}"></a><div class="price">$30</div></li>`).join('') + '</ul>', { url: 'https://www.stanley1913.com/collections/sale', runScripts: 'outside-only' });
  const data = dom.window.eval('(' + extractCategoryProducts.toString() + ')()');
  assert.deepEqual([...data.products].map(p => p.title).slice(0, 3), ['Stanley 1913 The Quencher® Straw Tumbler Soft Pink Night Sky', 'Mug', 'Undefined Beauty Oil']);
  assert.doesNotMatch(data.products[3].title, /undefined/);
  dom.window.close();
});

test('prefers the active slideshow image over the hidden first slide (Macy\u2019s carousel tiles)', () => {
  const dom = new JSDOM(`<ul><li data-product-id=\"1\">
    <a href=\"/shop/product/dress?ID=1\">
      <ul class=\"v-slideshow\">
        <li class=\"cell small-12 slideshow-item\" aria-hidden=\"true\"><img src=\"https://slimages.macysassets.com/is/image/MCY/products/2/back.jpg\"></li>
        <li class=\"cell small-12 slideshow-item active\"><img src=\"https://slimages.macysassets.com/is/image/MCY/products/3/front.jpg\"></li>
      </ul>
    </a>
    <div class=\"product-description\">Dress</div>
  </li></ul>`, { url: 'https://www.macys.com/shop/sale', runScripts: 'outside-only' });
  const data = dom.window.eval('(' + extractCategoryProducts.toString() + ')()');
  assert.equal(data.products.length, 1);
  assert.equal(data.products[0].thumbnail, 'https://slimages.macysassets.com/is/image/MCY/products/3/front.jpg?wid=2000');
  dom.window.close();
});

test('không đọc JSON-LD nữa khi DOM đã quét ra sản phẩm thật (thực tế gặp trên stanley1913.com: trang /collections/sale nhúng JSON-LD của sản phẩm KHÔNG hiển thị trên trang — widget gợi ý ẩn/app bên thứ 3 — khiến kết quả lẫn sản phẩm lạ dù DOM đã quét đủ)', () => {
  const extraSchema = JSON.stringify({ '@type': 'Product', name: 'Sản phẩm ẩn không có trên trang', url: product('99').url, image, offers: { priceCurrency: 'USD', price: 5 } });
  const dom = new JSDOM(`<ul><li><a href="/shop/product/dress?ID=1"><img src="${image}" width="200" height="200"></a><div class="prices">Sale $20</div></li></ul><script type="application/ld+json">${extraSchema}</script>`, { url: 'https://www.macys.com/shop/sale', runScripts: 'outside-only' });
  const data = dom.window.eval('(' + extractCategoryProducts.toString() + ')()');
  assert.equal(data.products.length, 1, 'không được lẫn sản phẩm chỉ có trong JSON-LD khi DOM đã quét ra sản phẩm thật');
  assert.equal(data.products[0].url, product('1').url);
  dom.window.close();
});

test('JSON-LD fallback handles ItemList, malformed scripts and unsafe images', () => {
  const dom = new JSDOM(`<script type="application/ld+json">broken</script><script type="application/ld+json">${JSON.stringify({ '@type': 'ItemList', itemListElement: [{ item: { '@type': 'Product', name: 'Dress', url: product('2').url, image: [image], offers: { priceCurrency: 'USD', price: 20 } } }, { item: { '@type': 'Product', url: product('3').url, image: 'javascript:alert(1)' } }] })}</script>`, { url: 'https://www.macys.com/shop/sale', runScripts: 'outside-only' });
  const data = dom.window.eval('(' + extractCategoryProducts.toString() + ')()');
  assert.equal(data.products.length, 1);
  assert.equal(data.products[0].price, 'USD 20');
  dom.window.close();
});

test('extractCategoryProducts: không đọc được giá thì kèm RAW html của card để biết giá thật nằm ở đâu (thực tế gặp trên lacoste.com: 62 sản phẩm thật nhưng card không có .price/.prices)', () => {
  const dom = new JSDOM('<ul><li><a href="/p/1"><img src="' + image + '" width="200" height="200"></a><div class="pdp-link"><span>59.99 USD</span></div></li></ul>', { url: "https://www.lacoste.com/category", runScripts: "outside-only" });
  const data = dom.window.eval('(' + extractCategoryProducts.toString() + ')()');
  assert.equal(data.products.length, 1);
  assert.equal(data.products[0].price, '');
  assert.ok(data.products[0]._cardHtml.includes('pdp-link'), 'phải kèm html thật của card để biết giá nằm trong class nào (vd .pdp-link ở đây), không chỉ báo chung chung price rỗng');
  dom.window.close();
});

test('extractCategoryProducts: đọc được giá khi card chỉ có Tailwind utility class, không có class ngữ nghĩa (thực tế gặp trên belk.com: giá là <span class="font-bold text-utilities-red-700">$19.99</span>)', () => {
  const dom = new JSDOM('<ul><li><a href="/p/1"><img src="' + image + '" width="200" height="200"></a><div><span class="font-bold text-utilities-red-700">$19.99</span></div></li></ul>', { url: 'https://www.belk.com/beauty', runScripts: 'outside-only' });
  const data = dom.window.eval('(' + extractCategoryProducts.toString() + ')()');
  assert.equal(data.products.length, 1);
  assert.equal(data.products[0].price, '$19.99');
});

test('extractCategoryProducts: giá gốc gạch ngang lồng thêm nhãn sr-only trước số tiền (markup thật trên belk.com: <span class="text-black line-through ml-2"><span class="sr-only">Original price </span>$74.50</span>) — vẫn ghép được giá gốc, không bị loại vì phần tử không còn là lá', () => {
  const dom = new JSDOM('<style>.line-through{text-decoration-line:line-through}</style><ul><li><a href="/p/1"><img src="' + image + '" width="200" height="200"></a><div><span class="font-bold text-utilities-red-700">$22.35</span><span class="text-black line-through ml-2"><span class="sr-only">Original price </span>$74.50</span></div></li></ul>', { url: 'https://www.belk.com/beauty', runScripts: 'outside-only' });
  const data = dom.window.eval('(' + extractCategoryProducts.toString() + ')()');
  assert.equal(data.products.length, 1);
  assert.equal(data.products[0].price, '$22.35 · Giá gốc $74.50');
});

test('extractCategoryProducts: card có cả giá sale và giá gốc gạch ngang, cùng chỉ dùng Tailwind utility class (không "price" trong tên class, không thẻ <del>/<s>) — vẫn ghép được giá gốc, không chỉ còn mỗi giá sale (thực tế gặp trên belk.com)', () => {
  const dom = new JSDOM('<ul><li><a href="/p/1"><img src="' + image + '" width="200" height="200"></a><div><span class="font-bold text-utilities-red-700">$22.35</span><span class="text-sm text-neutral-500" style="text-decoration-line: line-through">$74.50</span></div></li></ul>', { url: 'https://www.belk.com/beauty', runScripts: 'outside-only' });
  const data = dom.window.eval('(' + extractCategoryProducts.toString() + ')()');
  assert.equal(data.products.length, 1);
  assert.equal(data.products[0].price, '$22.35 · Giá gốc $74.50');
});

test('extractCategoryProducts: không nhầm giá khuyến mãi nhúng trong câu mô tả banner thành giá sản phẩm (thực tế gặp trên belk.com: banner "Shop by Brand" có $ trong alt text)', () => {
  const dom = new JSDOM('<ul><li><a href="/shop-by-brand/clinique/"><img src="' + image + '" width="200" height="200" alt="9 piece Get Ready with Clinique Set. $69 with any Clinique purchase."></a></li></ul>', { url: 'https://www.belk.com/beauty', runScripts: 'outside-only' });
  const data = dom.window.eval('(' + extractCategoryProducts.toString() + ')()');
  assert.equal(data.products.length, 1);
  assert.equal(data.products[0].price, '', 'giá nhúng trong câu mô tả banner không được đoán nhầm thành giá sản phẩm');
});

test('extractCategoryProducts: card giảm giá nhiều mức (clearance) có 2 phần tử cùng khớp .price — không lấy nhầm giá gốc đứng trước giá sale (thực tế gặp trên macys.com: card có cả data-auto="price-original" và data-auto="price-sales")', () => {
  const dom = new JSDOM('<ul><li><a href="/shop/product/bag?ID=1"><img src="' + image + '" width="200" height="200"></a><span class="price" data-auto="price-original">$259.50</span><span class="price" data-auto="price-sales">$129.75</span></li></ul>', { url: 'https://www.macys.com/shop/sale', runScripts: 'outside-only' });
  const data = dom.window.eval('(' + extractCategoryProducts.toString() + ')()');
  assert.equal(data.products.length, 1);
  assert.equal(data.products[0].price, '$129.75');
  dom.window.close();
});

test('extractCategoryProducts: blob accessible "Current price/Previous price" thắng phần tử .price riêng chứa giá gốc (thực tế gặp trên macys.com: card FRIEND-discount có cả 2, .price chỉ hiện giá gốc $199.00 trong khi blob mới đúng là giá bán $169.15)', () => {
  const titleWithBlob = 'DIOR 2-Piece Miss Dior Eau de Parfum Gift SetCurrent price $169.15; 15% off;$169.15 (15% off)Previous price $199.00;$199.00';
  const dom = new JSDOM(`<ul><li data-product-id="1"><a href="/shop/product/dress?ID=1"><img src="${image}"></a><div class="product-description">${titleWithBlob}</div><span class="price">$199.00</span></li></ul>`, { url: 'https://www.macys.com/shop/sale', runScripts: 'outside-only' });
  const data = dom.window.eval('(' + extractCategoryProducts.toString() + ')()');
  assert.equal(data.products.length, 1);
  assert.equal(data.products[0].price, '$169.15 (-15%) \u00b7 Gi\u00e1 g\u1ed1c $199.00');
  dom.window.close();
});

test('extractCategoryProducts: hàng Clearance của Macy\u2019s ghi "Now $X" thì lấy giá sale, không lấy giá gốc, tên không dính chữ giá', () => {
  const read = (text, price) => {
    const dom = new JSDOM(`<ul><li data-product-id="1"><a href="/shop/product/bag?ID=1"><img src="${image}"></a><div class="product-description">${text}</div><span class="price">${price}</span></li></ul>`, { url: 'https://www.macys.com/shop/sale', runScripts: 'outside-only' });
    const [{ title, price: out }] = dom.window.eval('(' + extractCategoryProducts.toString() + ')()').products;
    dom.window.close();
    return [title, out];
  };
  assert.deepEqual(read('COACH Waverly Small Leather Shoulder BagClearanceNow $150.00; 40% off;Now $150.00 (40% off)Previous price $250.00;$250.00', '$250.00'),
    ['COACH Waverly Small Leather Shoulder Bag', '$150.00 (-40%) \u00b7 Giá gốc $250.00']);
  assert.deepEqual(read('BootsClearanceNow $30.00 - $45.00; 50% off;Previous price $60.00 - $90.00;', '$60.00'),
    ['Boots', '$30.00 - $45.00 (-50%) \u00b7 Giá gốc $60.00 - $90.00']);
  assert.deepEqual(read('Snow Boots On Sale', '$60.00'), ['Snow Boots On Sale', '$60.00']);
});

test('extractCategoryProducts: .badge-price-section (Macy\u2019s bản Vue mới, aria-hidden) thắng phần tử .price chung chung chứa giá gốc', () => {
  const dom = new JSDOM(`<ul><li data-product-id="1"><a href="/shop/product/dress?ID=1"><img src="${image}"></a><div class="product-description">Dyson Supersonic Travel Hair Dryer</div><span class="badge-price-section" aria-hidden="true">$169.15  <span class="sale-percent percent-small">(15% off)</span></span><span class="price">$199.00</span></li></ul>`, { url: 'https://www.macys.com/shop/sale', runScripts: 'outside-only' });
  const data = dom.window.eval('(' + extractCategoryProducts.toString() + ')()');
  assert.equal(data.products.length, 1);
  assert.equal(data.products[0].price, '$169.15 (-15%)');
  dom.window.close();
});

test('extractCategoryProducts: gộp .badge-price-section + .price-strike-sm thành giá bán kèm giá gốc (thực tế gặp trên macys.com: blob accessible đôi lúc có % off nhưng THIẾU "Previous price" dù sản phẩm chắc chắn có giá gốc)', () => {
  const dom = new JSDOM(`<ul><li data-product-id="1"><a href="/shop/product/dress?ID=1"><img src="${image}"></a><div class="product-description">Yves Saint Laurent 2-Piece Libre Parfum Mini Set</div><span class="badge-price-section" aria-hidden="true">$30.60  <span class="sale-percent percent-small">(15% off)</span></span><span class="price-strike-sm" aria-hidden="true">$36.00 </span></li></ul>`, { url: 'https://www.macys.com/shop/sale', runScripts: 'outside-only' });
  const data = dom.window.eval('(' + extractCategoryProducts.toString() + ')()');
  assert.equal(data.products.length, 1);
  assert.equal(data.products[0].price, '$30.60 (-15%) \u00b7 Gi\u00e1 g\u1ed1c $36.00');
  dom.window.close();
});

test('extractCategoryProducts: đọc được giá bình thường thì KHÔNG cần kèm _cardHtml (đỡ phình payload)', () => {
  const dom = new JSDOM('<ul><li><a href="/p/1"><img src="' + image + '" width="200" height="200"></a><div class="prices">20 USD</div></li></ul>', { url: "https://www.lacoste.com/category", runScripts: "outside-only" });
  const data = dom.window.eval('(' + extractCategoryProducts.toString() + ')()');
  assert.equal(data.products[0].price, '20 USD');
  assert.equal(data.products[0]._cardHtml, undefined);
  dom.window.close();
});
test('extractCategoryProducts bỏ qua link mega-menu điều hướng (nav), không lẫn vào danh sách sản phẩm', () => {
  const navImage = 'https://imagena1.lacoste.com/dw/image/v2/Navigation/push-menu-mob-1.jpg';
  const dom = new JSDOM(`
    <nav>
      <a href="/gifts-for-him"><img src="${navImage}" width="320" height="320" alt="Gifts for Him"></a>
    </nav>
    <ul><li data-product-id="1"><a href="/shop/product/polo?ID=1"><img src="${image}"></a><div class="prices">$56.99</div><div class="product-description">Polo</div></li></ul>
  `, { url: 'https://www.lacoste.com/category', runScripts: 'outside-only' });
  const data = dom.window.eval('(' + extractCategoryProducts.toString() + ')()');
  assert.equal(data.products.length, 1);
  assert.ok(!data.products.some(p => p.title === 'Gifts for Him'), 'link mega-menu không được lẫn vào danh sách sản phẩm');
  dom.window.close();
});

test('diagnoseCategoryLinks: phân biệt rõ ảnh quá nhỏ, link khác origin, URL ảnh không đọc được, và link nav bị bỏ qua', () => {
  const dom = new JSDOM(`
    <nav><a href="/gifts"><img src="${image}" width="320" height="320"></a></nav>
    <ul>
    <li><a href="/p/1"><img src="${image}" width="20" height="20"></a></li>
    <li><a href="https://evil.test/p/2"><img src="${image}"></a></li>
    <li><a href="/p/3"><img class="js-lazy-img" data-original="${image}"></a></li>
  </ul>`, { url: 'https://www.lacoste.com/category', runScripts: 'outside-only' });
  const diag = dom.window.eval('(' + diagnoseCategoryLinks.toString() + ')()');
  assert.equal(diag.skippedNav, 1);
  assert.equal(diag.anchorsWithImg, 3);
  assert.equal(diag.rejectedCrossOriginOrInvalid, 1);
  assert.equal(diag.rejectedNoThumbnailUrl, 1);
  assert.equal(diag.samples.length, 1);
  assert.equal(diag.samples[0].attrs['data-original'], image);
  dom.window.close();
});

// /api/get-category và /api/get-deal giờ trả {jobId} ngay rồi chạy job nền
// (xem product-deal.js/category-deal.js: pollDealJob poll /api/deal-job/:id) —
// mock fetch phải mô phỏng đúng 2 bước này thay vì trả thẳng kết quả.
function setup(responses) {
  const dom = new JSDOM(read('index.html'), { url: 'https://example.com/b/member/index.html', runScripts: 'outside-only' });
  const w = dom.window, calls = [];
  const jobResults = new Map();
  let jobSeq = 0;
  w.fetch = async (url, opts) => {
    if (url.includes('/api/deal-history')) return { ok: true, json: async () => [] };
    if (url.includes('/api/deal-job/')) {
      const jobId = url.split('/api/deal-job/')[1];
      const response = jobResults.get(jobId);
      return { ok: true, json: async () => ({ status: 'done', ok: response.ok !== false, result: response, error: response.error }) };
    }
    calls.push({ url, body: JSON.parse(opts.body) });
    const response = responses.shift();
    const jobId = 'job-' + (++jobSeq);
    jobResults.set(jobId, response);
    return { ok: true, json: async () => ({ jobId }) };
  };
  w.eval(read('product-deal.js')); w.eval(read('category-deal.js'));
  return { dom, w, calls, get: key => w.document.querySelector('[data-category="' + key + '"]') };
}

test('drops lookbook/banner entries that have no price (not real products)', async () => {
  const banner = { ...product('99'), price: '', title: 'Travis Kelce wearing Tommy Hilfiger.' };
  const { dom, w, get } = setup([{ products: [product('1'), banner] }]);
  const category = w.document.querySelector('[data-deal-tab="category"]'); category.click();
  get('url').value = 'https://usa.tommy.com/en/sale';
  get('form').dispatchEvent(new w.Event('submit', { cancelable: true })); await tick();
  assert.equal(get('grid').children.length, 1, 'only the priced product is kept, the no-price banner entry is dropped');
  dom.window.close();
});

test('giá sale dạng khoảng kèm giá gốc (vd "$31.50 - $41.99 · Giá gốc $70.00") vẫn hiện tách màu sale/gốc như giá đơn, không rơi về text thô', async () => {
  const rangeSale = { ...product('1'), price: '$31.50 - $41.99 · Giá gốc $70.00' };
  const { dom, w, get } = setup([{ products: [rangeSale] }]);
  const category = w.document.querySelector('[data-deal-tab="category"]'); category.click();
  get('url').value = 'https://www.columbia.com/shop/sale';
  get('form').dispatchEvent(new w.Event('submit', { cancelable: true })); await tick();
  const card = get('grid').children[0];
  assert.equal(card.querySelector('.category-sale')?.textContent, '$31.50 - $41.99');
  assert.equal(card.querySelector('.category-original')?.textContent, '$70.00');
  dom.window.close();
});

test('category selects, appends without duplicates, preserves tab state and opens product flow', async () => {
  const next = 'https://www.macys.com/shop/sale/Pageindex/2';
  const { dom, w, calls, get } = setup([{ products: [product('1')], nextUrl: next }, { products: [product('1'), product('2')], nextUrl: next }, { price: '$20', images: [image], debug: { pageTitle: 'Dress' } }]);
  const category = w.document.querySelector('[data-deal-tab="category"]'); category.click();
  get('url').value = 'https://www.macys.com/shop/sale';
  get('form').dispatchEvent(new w.Event('submit', { cancelable: true })); await tick();
  assert.equal(calls[0].url, '/b/member/api/get-category');
  assert.equal(calls[0].body.engine, 'firefox');
  assert.equal(get('grid').children.length, 1);
  get('all').click(); assert.equal(get('download').disabled, true);
  w.document.querySelector('[data-deal-tab="product"]').click(); category.click();
  assert.match(get('count').textContent, /0\/1/);
  get('more').click(); await tick();
  assert.equal(get('grid').children.length, 2);
  assert.match(get('count').textContent, /1\/2/);
  assert.equal(get('more').hidden, true);
  get('grid').querySelector('button').click(); await tick();
  assert.equal(calls[2].url, '/b/member/api/get-deal');
  assert.equal(calls[2].body.url, product('1').url);
  assert.equal(w.document.querySelector('[data-deal-panel="category"]').hidden, true);
  dom.window.close();
});

test('"Tạo nội dung cho danh mục" generates inline with selected thumbnails/titles', async () => {
  const { dom, w, get } = setup([{ products: [product('1'), product('2')] }]);
  const category = w.document.querySelector('[data-deal-tab="category"]'); category.click();
  get('url').value = 'https://www.macys.com/shop/womens/shoes';
  get('form').dispatchEvent(new w.Event('submit', { cancelable: true })); await tick();
  assert.equal(get('ai-content').disabled, false);
  let args;
  w.openAiSheet = () => assert.fail('Must not open popup');
  w.aiSuggestFromUrls = async (...values) => { args = values; return 'Nội dung mẫu'; };
  get('ai-content').click(); get('editor-retry').click(); await tick();
  assert.equal(args[0].length, 2);
  assert.equal(args[0][0], product('1').thumbnail);
  assert.match(args[3], /Dress 1/);
  assert.match(args[3], /Dress 2/);
  assert.equal(args[4].type, 'category');
  assert.equal(args[4].categoryName, 'Womens Shoes');
  assert.equal(args[4].website, 'Macys');
  assert.doesNotMatch(args[3], /Chương trình sale/);
  get('editor-retry').click(); await tick();
  assert.equal(args[4].categoryName, 'Womens Shoes');
  assert.equal(get('editor-panel').hidden, false);
  assert.equal(get('ai-result-text').value, 'Nội dung mẫu');
  dom.window.close();
});

test('"Tạo nội dung cho từng sản phẩm" tự Lấy deal tuần tự; không lấy được thì viết bằng ảnh danh mục và ghi chú rõ', async () => {
  const dealImage = 'https://slimages.macysassets.com/is/image/MCY/products/full.jpg';
  const { dom, w, calls, get } = setup([
    { products: [product('1'), product('2')] },
    { images: [dealImage], price: '$20' },
    { ok: false, error: 'Access Denied' },
  ]);
  const category = w.document.querySelector('[data-deal-tab="category"]'); category.click();
  get('url').value = 'https://www.macys.com/shop/sale';
  get('form').dispatchEvent(new w.Event('submit', { cancelable: true })); await tick();
  const aiCalls = [];
  w.aiSuggestFromUrls = async (images, style, cat, productName) => { aiCalls.push({ images, style, cat, productName }); return 'Nội dung AI cho ' + productName; };
  get('ai-each').click(); writeOpen(get);
  await tick(); await tick(); await tick();
  assert.equal(calls[1].url, '/b/member/api/get-deal');
  assert.equal(calls[1].body.url, product('1').url);
  assert.equal(calls[2].body.url, product('2').url);
  assert.equal(aiCalls.length, 2);
  assert.equal(aiCalls[0].productName, 'Dress 1');
  assert.equal(aiCalls[0].images[0], dealImage);
  const items = get('ai-each-list').querySelectorAll('.category-ai-each-item');
  assert.equal(items.length, 2);
  assert.equal(items[0].querySelector('textarea').value, 'Nội dung AI cho Dress 1');
  assert.deepEqual([...aiCalls[1].images], [product('2').thumbnail]);
  assert.equal(items[1].querySelector('textarea').value, 'Nội dung AI cho Dress 2');
  assert.equal(items[0].querySelector('.category-ai-each-image-note').textContent, '');
  assert.match(items[1].querySelector('.category-ai-each-image-note').textContent, /Chỉ có 1 ảnh từ danh mục/);
  assert.match(get('ai-each-status').textContent, /Đã xử lý xong 2/);
  assert.equal(get('ai-each').textContent.trim(), 'Từng sản phẩm 2');
  dom.window.close();
});

test('"Lưu bản nháp" cho danh mục gửi đúng ảnh/tiêu đề đã dùng để tạo nội dung lên Kho content', async () => {
  const { dom, w, get } = setup([{ products: [product('1'), product('2')] }]);
  const category = w.document.querySelector('[data-deal-tab="category"]'); category.click();
  get('url').value = 'https://www.macys.com/shop/sale';
  get('form').dispatchEvent(new w.Event('submit', { cancelable: true })); await tick();
  w.aiSuggestFromUrls = async () => 'Nội dung sale mẫu';
  get('ai-content').click(); get('editor-retry').click(); await tick();
  let saved = null;
  w.fetch = async (url, opts) => {
    if (url === image) return { blob: async () => new w.Blob(['x'], { type: 'image/jpeg' }) };
    if (url === '/b/member/api/contents') { saved = opts; return { ok: true, json: async () => ({ id: 42 }) }; }
    throw new Error('unexpected fetch ' + url);
  };
  get('ai-result-save').click(); await tick(); await tick();
  assert.equal(saved.method, 'POST');
  assert.equal(saved.body.get('title'), 'Nội dung danh mục (2 sản phẩm)');
  assert.equal(saved.body.get('body'), 'Nội dung sale mẫu');
  assert.equal(saved.body.getAll('images').length, 2);
  assert.match(get('ai-result-save-status').textContent, /Đã lưu bản nháp #42/);
  dom.window.close();
});

test('nút "Lưu bản nháp"/"Đăng bài" cho danh mục đồng bộ với trang "Lấy deal": lưu xong hiện "Mở bản nháp"/"Chuyển sang trang đăng bài", "Đăng bài" còn mở popup đăng bài', async () => {
  const { dom, w, get } = setup([{ products: [product('1'), product('2')] }]);
  const category = w.document.querySelector('[data-deal-tab="category"]'); category.click();
  get('url').value = 'https://www.macys.com/shop/sale';
  get('form').dispatchEvent(new w.Event('submit', { cancelable: true })); await tick();
  w.aiSuggestFromUrls = async () => 'Nội dung sale mẫu';
  get('ai-content').click(); get('editor-retry').click(); await tick();
  let saved = null;
  w.fetch = async (url, opts) => {
    if (url === image) return { blob: async () => new w.Blob(['x'], { type: 'image/jpeg' }) };
    if (url === '/b/member/api/contents') { saved = opts; return { ok: true, json: async () => ({ id: 77, body: 'Nội dung sale mẫu' }) }; }
    throw new Error('unexpected fetch ' + url);
  };
  get('ai-result-save').click(); await tick(); await tick();
  assert.match(get('ai-result-save-status').textContent, /Đã lưu bản nháp #77/);
  assert.equal(get('ai-result-draft-library').hidden, false);
  assert.equal(get('ai-result-draft-library').href, 'https://example.com/b/member/?page=drafts&draft=77');
  assert.equal(get('ai-result-use-for-post').hidden, false);

  let openedId = null, openedForPosting = null;
  w.openContentModal = async (id, forPosting) => { openedId = id; openedForPosting = forPosting; };
  saved = null;
  get('ai-result-post').click(); await tick(); await tick();
  assert.equal(saved.body.get('title'), 'Nội dung danh mục (2 sản phẩm)', 'Đăng bài cũng tạo bản nháp mới giống Lưu bản nháp');
  assert.equal(openedId, 77);
  assert.equal(openedForPosting, true);
  dom.window.close();
});

test('"Lưu bản nháp" cho danh mục lưu đủ ảnh của TẤT CẢ sản phẩm đã chọn, không chỉ 5 ảnh gửi AI', async () => {
  const items = Array.from({ length: 7 }, (_, i) => product(String(i + 1)));
  const { dom, w, get } = setup([{ products: items }]);
  const category = w.document.querySelector('[data-deal-tab="category"]'); category.click();
  get('url').value = 'https://www.macys.com/shop/sale';
  get('form').dispatchEvent(new w.Event('submit', { cancelable: true })); await tick();
  let aiImageCount = null;
  w.aiSuggestFromUrls = async (urls) => { aiImageCount = urls.length; return 'Nội dung sale mẫu'; };
  get('ai-content').click(); get('editor-retry').click(); await tick();
  assert.equal(aiImageCount, 5, 'AI vẫn chỉ nhận 5 ảnh đại diện như cũ');
  let saved = null;
  w.fetch = async (url, opts) => {
    if (url === image) return { blob: async () => new w.Blob(['x'], { type: 'image/jpeg' }) };
    if (url === '/b/member/api/contents') { saved = opts; return { ok: true, json: async () => ({ id: 43 }) }; }
    throw new Error('unexpected fetch ' + url);
  };
  get('ai-result-save').click(); await tick(); await tick();
  assert.equal(saved.body.getAll('images').length, 7, 'bản nháp lưu đủ ảnh của cả 7 sản phẩm, không bị cắt còn 5');
  dom.window.close();
});

test('"Lưu bản nháp" trên từng dòng sản phẩm gửi đúng ảnh deal, link và giá của sản phẩm đó', async () => {
  const dealImage = 'https://slimages.macysassets.com/is/image/MCY/products/full.jpg';
  const { dom, w, get } = setup([{ products: [product('1')] }, { images: [dealImage], price: '$20' }]);
  const category = w.document.querySelector('[data-deal-tab="category"]'); category.click();
  get('url').value = 'https://www.macys.com/shop/sale';
  get('form').dispatchEvent(new w.Event('submit', { cancelable: true })); await tick();
  w.aiSuggestFromUrls = async () => 'Nội dung AI';
  get('ai-each').click(); writeOpen(get); await tick(); await tick(); await tick();
  let saved = null;
  w.fetch = async (url, opts) => {
    if (url === dealImage) return { blob: async () => new w.Blob(['x'], { type: 'image/jpeg' }) };
    if (url === '/b/member/api/contents') { saved = opts; return { ok: true, json: async () => ({ id: 7 }) }; }
    throw new Error('unexpected fetch ' + url);
  };
  get('ai-each-list').querySelector('.category-ai-each-actions button:first-child').click();
  await tick(); await tick();
  assert.equal(saved.body.get('title'), product('1').title);
  assert.equal(saved.body.get('link'), product('1').url);
  assert.equal(saved.body.get('price'), '$20');
  assert.equal(saved.body.getAll('images')[0] instanceof w.Blob, true);
  const status = get('ai-each-list').querySelector('.category-ai-save-status');
  assert.match(status.textContent, /Đã lưu bản nháp #7/);
  dom.window.close();
});

test('viết từng sản phẩm: lấy tên thật khi danh sách chỉ ghi "Sản phẩm", thử lại khi lỗi, "Đăng bài" không lưu trùng bản nháp', async () => {
  const dealImage = 'https://slimages.macysassets.com/is/image/MCY/products/full.jpg';
  const generic = { ...product('1'), title: 'Sản phẩm', url: 'https://www.gap.com/browse/product.do?pid=1' };
  const { dom, w, get } = setup([
    { products: [generic, product('2')] },
    { images: [dealImage], debug: { jsonLdProducts: [], pageTitle: 'Cable-Knit Sweater | Gap' } },
    { ok: false, error: 'Access Denied' },
    { images: [dealImage] },
  ]);
  get('url').value = 'https://www.gap.com/browse/category.do';
  get('form').dispatchEvent(new w.Event('submit', { cancelable: true })); await tick();
  const names = [];
  w.aiSuggestFromUrls = async (images, style, cat, name) => { names.push(name); if (names.length === 2) throw new Error('AI bận'); return 'Bài ' + name; };
  get('ai-each').click(); writeOpen(get);
  const rows = get('ai-each-list').children;
  assert.equal(rows.length, 2, 'hiện sẵn mọi sản phẩm đã chọn');
  assert.equal(rows[1].dataset.state, 'waiting');
  for (let i = 0; i < 6; i++) await tick();
  assert.equal(rows[0].querySelector('.category-ai-each-title').textContent, 'Cable-Knit Sweater');
  assert.equal(names[0], 'Cable-Knit Sweater');
  assert.equal(rows[1].dataset.state, 'error');
  assert.match(get('ai-each-status').textContent, /1 lỗi/);
  assert.equal(rows[1].querySelector('.category-ai-each-rewrite').textContent, 'Thử lại');
  rows[1].querySelector('.category-ai-each-rewrite').click();
  for (let i = 0; i < 6; i++) await tick();
  assert.equal(rows[1].dataset.state, 'done');
  assert.equal(rows[1].querySelector('textarea').value, 'Bài Dress 2');

  let saves = 0; const opened = [];
  w.fetch = async url => {
    if (url === dealImage) return { blob: async () => new w.Blob(['x'], { type: 'image/jpeg' }) };
    if (url === '/b/member/api/contents') return { ok: true, json: async () => ({ id: ++saves }) };
    throw new Error('unexpected fetch ' + url);
  };
  w.openContentModal = async (id, posting) => { opened.push([id, posting]); };
  get('ai-each-save-all').click();
  for (let i = 0; i < 10; i++) await tick();
  assert.equal(saves, 2);
  rows[0].querySelector('.category-ai-each-actions .is-primary').click();
  for (let i = 0; i < 4; i++) await tick();
  assert.equal(saves, 2, 'nội dung chưa đổi thì dùng lại bản nháp đã lưu');
  assert.deepEqual(opened, [[1, true]]);
  dom.window.close();
});

test('viết từng sản phẩm: chọn phong cách AI và giá trong bài cho tất cả hoặc riêng từng thẻ', async () => {
  const dealImage = 'https://slimages.macysassets.com/is/image/MCY/products/full.jpg';
  const range = { ...product('2'), price: '$31.50 - $41.99' };
  const { dom, w, get } = setup([{ products: [product('1'), range] }, { images: [dealImage] }, { images: [dealImage] }]);
  const mockFetch = w.fetch; let rate = 26000;
  w.fetch = async (url, opts) => url.includes('/api/exchange-rate?') ? { ok: true, json: async () => ({ rate }) } : mockFetch(url, opts);
  const wait = async () => { for (let i = 0; i < 8; i++) await tick(); };
  get('url').value = 'https://www.macys.com/shop/sale';
  get('form').dispatchEvent(new w.Event('submit', { cancelable: true })); await wait();
  const settings = get('each-settings');
  const pick = (scope, value) => scope.querySelector('[data-value="' + value + '"]');
  const choose = (select, value) => { select.value = value; select.dispatchEvent(new w.Event('change')); };
  const text = row => row.querySelector('textarea').value;
  const styleOf = row => row.querySelectorAll('select')[0], priceOf = row => row.querySelectorAll('select')[1];
  const button = row => row.querySelector('.category-ai-each-rewrite'), share = row => row.querySelector('.category-each-share input');
  const ai = [];
  w.aiSuggestFromUrls = async (images, style, cat, name, ctx) => { ai.push([name, style, ctx?.priceText]); assert.equal(!!ctx.noPrice, !ctx.priceText); return 'Bài ' + name + '\n#A'; };

  // Mở khung soạn trước, giống bài danh mục: chọn xong bấm nút thì AI mới viết.
  get('ai-each').click(); await wait();
  const [one, two] = get('ai-each-list').children, cards = get('grid').children;
  assert.equal(ai.length, 0, 'chưa bấm Viết bài thì chưa gọi AI');
  assert.equal(settings.hidden, true, 'chưa viết thì chưa có thanh tiến độ');
  assert.equal(cards[0].querySelector('.category-card-state').hidden, true, 'chưa viết thì thẻ không gắn nhãn');
  assert.match(one.querySelector('.category-each-share').textContent, /Áp dụng cho 2 bài/);
  assert.deepEqual([one, two].map(row => row.querySelector('.category-ai-each-vnd').textContent), ['520.000 VNĐ', '819.000 - 1.091.740 VNĐ'], 'giá VNĐ hiện dù bài không kèm giá');
  choose(styleOf(one), 'detailed'); choose(priceOf(one), 'kg'); await wait();
  assert.equal(ai.length, 0);
  assert.deepEqual([styleOf(two).value, priceOf(two).value], ['detailed', 'kg'], 'chọn ở một bài thì bài kia theo');
  assert.equal(button(one).textContent, 'Viết 2 bài');
  button(one).click(); await wait();
  assert.equal(settings.hidden, false);
  assert.deepEqual(ai, [['Dress 1', 'detailed', '520K + kg'], ['Dress 2', 'detailed', undefined]], 'khoảng giá thì không đoán');
  assert.equal(button(one).textContent, 'Viết bài');
  // Thẻ bên trái báo bài đã viết và mở bài, bên phải chỉ hiện 1 bài.
  assert.equal(cards[0].querySelector('.category-card-state').textContent, 'Đã viết');
  assert.match(get('pager').textContent, /Bài 1 \/ 2/);
  assert.equal(get('pager-prev').disabled, true);
  assert.deepEqual([one.hidden, two.hidden], [false, true]);
  get('pager-next').click();
  assert.deepEqual([one.hidden, two.hidden], [true, false]);
  assert.deepEqual([...cards].map(c => c.classList.contains('is-open')), [false, true]);
  assert.equal(get('pager-next').disabled, true);
  assert.ok(two.querySelector('.category-each-rate'), 'ô Tỷ giá đi theo bài đang mở');
  cards[0].querySelector('.category-thumb').click();
  assert.deepEqual([one.hidden, two.hidden], [false, true]);
  assert.equal(one.querySelector('.deal-price-preview').textContent, '520K + kg');
  assert.equal(text(one), 'Bài Dress 1\n💰 Giá: 520K + kg\n#A');
  assert.equal(text(two), 'Bài Dress 2\n#A');

  // Đổi giá không gọi lại AI. Giá về tay chỉ dành cho bài đang mở nên tự bỏ tích dùng chung.
  choose(priceOf(two), 'final');
  assert.equal(share(two).checked, false);
  assert.equal(priceOf(one).value, 'kg');
  assert.equal(priceOf(two).querySelector('[value="kg"]').disabled, true);
  const final = two.querySelector('.deal-final-price'); final.value = '1250'; final.dispatchEvent(new w.Event('input'));
  assert.equal(text(two), 'Bài Dress 2\n💰 Giá: 1.250K về tay\n#A');
  rate = 30000; pick(one, 'retail').click(); await wait();
  assert.equal(text(one), 'Bài Dress 1\n💰 Giá: 600K + kg\n#A');
  assert.equal(one.querySelector('.category-ai-each-vnd').textContent, '600.000 VNĐ', 'đổi loại khách thì giá VNĐ đổi theo');
  choose(priceOf(one), '');
  assert.equal(one.querySelector('.category-each-rate').hidden, false, 'ô Tỷ giá, loại khách, brand luôn hiện');
  assert.match(text(two), /1\.250K về tay/, 'bài chỉnh riêng không theo cài đặt chung');
  assert.equal(text(one), 'Bài Dress 1\n#A');
  assert.equal(ai.length, 2);

  // Đổi phong cách không tự gọi AI; bài chỉnh riêng chỉ viết lại chính nó.
  choose(styleOf(two), 'short'); await wait();
  assert.equal(ai.length, 2);
  assert.equal(styleOf(one).value, 'detailed');
  button(two).click(); await wait();
  assert.deepEqual(ai.slice(2), [['Dress 2', 'short', '1.250K về tay']]);
  share(two).click();
  assert.equal(text(two), 'Bài Dress 2\n#A', 'quay về cài đặt chung thì theo giá chung');
  choose(styleOf(one), 'custom');
  assert.equal(button(one).textContent, 'Viết 2 bài');
  button(one).click(); await wait();
  assert.deepEqual(ai.slice(3), [['Dress 1', 'custom', undefined], ['Dress 2', 'custom', undefined]]);

  // Bỏ tích thì bài rời danh sách ngay, tích lại vẫn còn; còn 1 sản phẩm thì bỏ ô dùng chung.
  w.confirm = () => assert.fail('không mất bài nên không cần hỏi');
  const tick1 = get('grid').querySelector('.category-check input');
  tick1.click(); tick1.click();
  assert.equal(get('ai-each-list').children.length, 2);
  assert.equal(text(get('ai-each-list').children[0]), 'Bài Dress 1\n#A');
  tick1.click();
  assert.equal(ai.length, 5);
  assert.equal(get('ai-each-list').children.length, 1);
  const only = get('ai-each-list').children[0];
  assert.equal(text(only), 'Bài Dress 2\n#A');
  assert.equal(only.querySelector('.category-each-share').hidden, true);
  assert.equal(get('pager').hidden, true, 'một bài thì không cần nút chuyển bài');
  assert.equal(settings.hidden, true);

  // Tự nhập nội dung cũng tính là có bài; xoá hết thì về Chưa viết.
  const box = only.querySelector('textarea');
  box.value = ''; box.dispatchEvent(new w.Event('input'));
  assert.equal(only.dataset.state, 'ready');
  box.value = 'Tự viết'; box.dispatchEvent(new w.Event('input'));
  assert.equal(only.dataset.state, 'done');
  dom.window.close();
});

test('dừng khi đang viết từng sản phẩm: các sản phẩm còn lại giữ trong danh sách và viết tiếp được', async () => {
  const dealImage = 'https://slimages.macysassets.com/is/image/MCY/products/full.jpg';
  const { dom, w, calls, get } = setup([{ products: [product('1'), product('2')] }, { images: [dealImage] }]);
  get('url').value = 'https://www.macys.com/shop/sale';
  get('form').dispatchEvent(new w.Event('submit', { cancelable: true })); await tick();
  w.aiSuggestFromUrls = async () => 'Bài';
  get('ai-each').click(); writeOpen(get); get('ai-each-stop').click();
  for (let i = 0; i < 6; i++) await tick();
  const rows = get('ai-each-list').children;
  assert.deepEqual([rows[0].dataset.state, rows[1].dataset.state], ['done', 'stopped']);
  assert.equal(calls.length, 2, 'không lấy deal cho sản phẩm sau khi dừng');
  assert.equal(rows[1].querySelector('.category-ai-each-rewrite').textContent, 'Viết bài');
  assert.match(get('ai-each-status').textContent, /Đã dừng · viết xong 1\/2/);
  dom.window.close();
});

test('failed pagination preserves results, shows error and permits retry', async () => {
  const { dom, w, get } = setup([{ products: [product('1')], nextUrl: 'https://www.macys.com/shop/sale/Pageindex/2' }, { ok: false, error: 'Access Denied' }]);
  get('url').value = 'https://www.macys.com/shop/sale';
  get('form').dispatchEvent(new w.Event('submit', { cancelable: true })); await tick();
  get('more').click(); await tick();
  assert.equal(get('grid').children.length, 1);
  assert.match(get('error').textContent, /Access Denied/);
  assert.equal(get('go').disabled, false);
  assert.equal(get('more').disabled, false);
  dom.window.close();
});

test('category thumbnail retries with thumbnailFallback once on load error, then updates the "mở ảnh" link too (thực tế gặp trên calvinklein.scene7.com: ảnh ép to bị CDN từ chối, ảnh gốc vẫn tải được)', async () => {
  const upsized = 'https://calvinklein.scene7.com/is/image/CalvinKlein/4RG776G_VXZ_main?wid=2000&qlt=80';
  const fallback = 'https://calvinklein.scene7.com/is/image/CalvinKlein/4RG776G_VXZ_main?wid=428&hei=564&qlt=80';
  const { dom, w, get } = setup([{ products: [{ ...product('1'), thumbnail: upsized, thumbnailFallback: fallback }] }]);
  get('url').value = 'https://www.calvinklein.us/en/sale';
  get('form').dispatchEvent(new w.Event('submit', { cancelable: true })); await tick();
  const img = get('grid').querySelector('img');
  const link = get('grid').querySelector('.category-thumb');
  assert.equal(img.src, upsized);
  img.dispatchEvent(new w.Event('error'));
  assert.equal(img.src, fallback);
  assert.equal(link.href, fallback);
  assert.equal(link.textContent, '', 'chưa báo lỗi ở lần thử đầu, còn fallback để thử');
  img.dispatchEvent(new w.Event('error'));
  assert.equal(link.textContent, 'Không tải được thumbnail — mở ảnh');
  dom.window.close();
});

test('untrusted URLs are not rendered and product titles render as text', async () => {
  const { dom, w, get } = setup([{ products: [{ ...product('1'), title: '<img onerror="alert(1)">' }, { ...product('2'), thumbnail: 'javascript:alert(1)' }] }]);
  get('url').value = 'https://www.macys.com/shop/sale';
  get('form').dispatchEvent(new w.Event('submit', { cancelable: true })); await tick();
  assert.equal(get('grid').children.length, 1);
  assert.equal(get('grid').querySelector('.category-title').children.length, 0);
  dom.window.close();
});

test('downloads only selected thumbnails, falls back to server proxy, reports CDN failure', async () => {
  const { dom, w, get } = setup([{ products: [product('1'), product('2')] }]);
  get('url').value = 'https://www.macys.com/shop/sale';
  get('form').dispatchEvent(new w.Event('submit', { cancelable: true })); await tick();
  get('grid').querySelector('input').click();
  const calls = [];
  w.fetch = async url => { calls.push(url); return { ok: false }; };
  get('download').click(); await tick();
  // Fetch trực tiếp bị CDN chặn (ok: false) → thử lại qua proxy same-origin
  // của server (/api/product-image) trước khi báo lỗi hẳn.
  assert.deepEqual(calls, [image, '/b/member/api/product-image?url=' + encodeURIComponent(image)]);
  assert.match(get('status').textContent, /0\/1/);
  assert.match(get('error').textContent, /lưu thủ công/);
  assert.equal(get('download').disabled, false);
  dom.window.close();
});


test('trang danh mục: danh sách và khung viết trên một trang, đổi kiểu bài và sản phẩm không mất bài', async () => {
  const deal = { images: ['https://slimages.macysassets.com/is/image/MCY/products/full.jpg'] };
  const { dom, w, get } = setup([{ products: [product('1'), product('2')] }, deal, deal]);
  const wait = async () => { for (let i = 0; i < 8; i++) await tick(); };
  get('url').value = 'https://www.macys.com/shop/sale';
  get('form').dispatchEvent(new w.Event('submit', { cancelable: true })); await wait();
  w.aiSuggestFromUrls = async () => 'Bài mẫu';
  const settings = get('each-settings');
  get('ai-content').click(); get('editor-retry').click();
  assert.equal(settings.hidden, true, 'ẩn ngay khi bắt đầu viết bài danh mục');
  await wait();
  assert.equal(settings.hidden, true);
  assert.equal(get('editor-panel').hidden, false);
  get('ai-each').click(); writeOpen(get); await wait();
  assert.equal(settings.hidden, false);
  // Danh sách và khung viết cùng một trang; nút đổi kiểu bài không làm mất bài nào.
  const pressed = () => ['ai-content', 'ai-each'].map(key => get(key).getAttribute('aria-pressed'));
  assert.deepEqual([w.document.querySelector('.category-catalog').hidden, get('content').hidden], [false, false]);
  assert.equal(w.document.querySelector('.category-tab'), null);
  assert.deepEqual(pressed(), ['false', 'true']);
  assert.equal(get('ai-result').hidden, true);
  assert.equal(get('pager').hidden, false);
  get('ai-content').click();
  assert.equal(get('pager').hidden, true);
  assert.deepEqual(pressed(), ['true', 'false']);
  assert.equal(get('ai-result').hidden, false);
  assert.equal(get('ai-result-text').value, 'Bài mẫu');
  assert.equal(get('ai-each-list').hidden, true);
  assert.equal(get('grid').querySelector('.category-card-state').hidden, true);
  // Bỏ tích sản phẩm thì bài danh mục nhắc viết lại, bỏ hết thì không viết được.
  const ticks = [...get('grid').querySelectorAll('.category-check input')];
  ticks[0].click();
  assert.match(get('editor-status').textContent, /bấm Viết bài/);
  ticks[1].click();
  assert.equal(get('editor-retry').disabled, true);
  get('ai-each').click();
  assert.equal(get('content-empty').hidden, false);
  // Bấm ảnh của sản phẩm chưa tích thì tích luôn và mở bài đã viết.
  get('grid').querySelectorAll('.category-thumb')[1].click();
  assert.equal(ticks[1].checked, true);
  assert.equal(get('content-empty').hidden, true);
  assert.equal(get('ai-each-list').children.length, 1);
  assert.equal(get('ai-each-list').querySelector('textarea').value, 'Bài mẫu');
  dom.window.close();
});

test('bài danh mục: chọn giá trong bài theo khoảng giá các sản phẩm đã chọn', async () => {
  const { dom, w, get } = setup([{ products: [{ ...product('1'), price: '$20.16 · Giá gốc $48.00' }, { ...product('2'), price: '$90.00 - $97.99' }] }]);
  const wait = async () => { for (let i = 0; i < 8; i++) await tick(); };
  get('url').value = 'https://www.macys.com/shop/sale';
  get('form').dispatchEvent(new w.Event('submit', { cancelable: true })); await wait();
  const sent = [];
  w.aiSuggestFromUrls = async (images, style, cat, name, ctx) => { sent.push(ctx.prices); return 'Bài danh mục\n\n#Macys'; };
  get('ai-content').click(); get('editor-retry').click(); await wait();
  const bar = get('editor-panel'), box = get('ai-result-text');
  const price = bar.querySelectorAll('select')[1];
  const pick = value => { price.value = value; price.dispatchEvent(new w.Event('change')); };
  assert.equal(bar.hidden, false);
  assert.equal(sent[0].length, 2, 'mặc định vẫn gửi giá USD cho AI');
  const menu = bar.querySelector('.category-each-rate'), rate = menu.querySelector('.category-each-pop input');
  assert.equal(menu.hidden, false, 'ô Tỷ giá, loại khách, brand luôn hiện');
  rate.value = '25.000'; rate.dispatchEvent(new w.Event('input'));
  pick('kg'); await wait();
  assert.equal(sent.length, 1, 'đổi giá không tự gọi AI');
  assert.equal(box.value, 'Bài danh mục\n\n#Macys');
  assert.match(get('editor-status').textContent, /bấm Viết bài/);
  get('editor-retry').click(); await wait();
  assert.deepEqual([...sent[1]], [], 'giá VNĐ thì không để AI tự nhắc giá USD');
  assert.equal(box.value, 'Bài danh mục\n💰 Giá: 504K - 2.450K + kg\n\n#Macys');
  rate.value = '26.000'; rate.dispatchEvent(new w.Event('input'));
  assert.match(box.value, /524K - 2\.548K \+ kg/);
  pick('masked'); await wait();
  assert.match(box.value, /Giá: 5xx - 2\.xxx/);
  pick('final'); await wait();
  assert.doesNotMatch(box.value, /Giá:/);
  const input = bar.querySelector('.deal-final-price');
  input.value = '490'; input.dispatchEvent(new w.Event('input'));
  assert.match(box.value, /Giá: 490K về tay/);
  pick(''); await wait();
  assert.equal(box.value, 'Bài danh mục\n\n#Macys');
  assert.equal(sent.length, 2, 'đổi giữa các kiểu giá VNĐ không gọi lại AI');
  box.value = 'Tự sửa'; w.confirm = () => false;
  pick('usd'); get('editor-retry').click(); await wait();
  assert.equal(box.value, 'Tự sửa', 'huỷ ghi đè thì giữ bài');
  dom.window.close();
});

test('quét link danh mục khác thì bỏ bài của link trước, chưa lưu thì hỏi', async () => {
  const deal = { images: ['https://slimages.macysassets.com/is/image/MCY/products/full.jpg'] };
  const { dom, w, calls, get } = setup([{ products: [product('1'), product('2')] }, deal, deal, { products: [product('3'), product('4')] }]);
  const wait = async () => { for (let i = 0; i < 10; i++) await tick(); };
  const scan = async url => { get('url').value = url; w.document.querySelector('[data-auto-go]').click(); await wait(); };
  const asked = []; let answer = false;
  w.confirm = text => { asked.push(text); return answer; };
  w.aiSuggestFromUrls = async () => 'Bài túi';
  await scan('https://www.macys.com/shop/handbags');
  get('ai-content').click(); get('editor-retry').click(); await wait();
  get('ai-each').click(); writeOpen(get); await wait();
  assert.equal(calls.length, 3);
  await scan('https://usa.tommy.com/en/sale');
  assert.match(asked[0], /3 bài chưa lưu/);
  assert.equal(calls.length, 3, 'không đồng ý thì không quét');
  assert.equal(get('ai-result-text').value, 'Bài túi');
  answer = true;
  await scan('https://usa.tommy.com/en/sale');
  assert.equal(asked.length, 2, 'chỉ hỏi một lần');
  assert.equal(get('grid').children.length, 2);
  assert.equal(get('ai-result').hidden, false, 'link mới mở sẵn khung bài danh mục');
  assert.equal(get('ai-result-text').value, '');
  assert.equal(get('ai-each-list').children.length, 0);
  assert.equal(get('ai-each-bar').hidden, true);
  dom.window.close();
});

test('bài danh mục: chọn phong cách và giá trước, bấm Viết bài thì AI mới viết', async () => {
  const { dom, w, get } = setup([{ products: [product('1'), product('2')] }, { products: [product('3')] }]);
  const load = async url => {
    get('url').value = url;
    get('form').dispatchEvent(new w.Event('submit', { cancelable: true })); await tick();
  };
  await load('https://www.macys.com/shop/sale');
  const styles = [], box = get('ai-result-text');
  let finish;
  w.confirm = () => true;
  w.aiSuggestFromUrls = (images, style) => { styles.push(style); return new Promise((resolve, reject) => { finish = { resolve, reject }; }); };
  const setStyle = value => { get('editor-style').value = value; get('editor-style').dispatchEvent(new w.Event('change')); };
  get('ai-content').click(); await tick();
  assert.equal(styles.length, 0);
  assert.match(get('ai-result-images-label').textContent, /2\/2/);
  assert.equal(get('editor-retry').textContent.trim(), 'Viết bài');
  assert.equal(get('ai-result-post').disabled, true, 'chưa có bài thì chưa đăng được');
  assert.deepEqual([...get('editor-fields').children].filter(e => !e.hidden).map(e => e.querySelector('.category-each-label').textContent), ['Phong cách AI', 'Giá trong bài', 'Loại khách']);
  setStyle('custom'); await tick();
  assert.equal(styles.length, 0, 'đổi phong cách không tự viết');
  get('editor-retry').click(); await tick();
  assert.deepEqual(styles, ['custom']);
  for (const key of ['editor-retry', 'editor-style', 'ai-result-post']) assert.equal(get(key).disabled, true, key);
  finish.resolve('Bài một'); await tick();
  assert.equal(box.value, 'Bài một');
  assert.equal(get('ai-result-post').disabled, false);
  setStyle('short');
  assert.equal(box.value, 'Bài một');
  assert.match(get('editor-status').textContent, /bấm Viết bài/);
  get('editor-retry').click(); finish.reject(new Error('AI lỗi')); await tick();
  assert.match(get('editor-status').textContent, /AI lỗi/);
  assert.equal(box.value, 'Bài một', 'lỗi thì giữ bài cũ');
  await load('https://www.macys.com/shop/shoes');
  get('ai-content').click(); await tick();
  assert.equal(box.value, '', 'danh mục khác thì không giữ bài cũ');
  assert.match(get('ai-result-images-label').textContent, /1\/1/);
  assert.equal(styles.length, 2);
  dom.window.close();
});

test('Lấy deal từ danh sách: ở lại danh sách tới khi có kết quả, lỗi thì báo tại chỗ, xong thì có nút quay lại', async () => {
  const { dom, w, get } = setup([{ products: [product('1'), product('2')] }]);
  const panel = id => w.document.getElementById(id), root = panel('deal-category-panel').closest('[data-deal-app]');
  const listUrl = 'https://www.macys.com/shop/sale';
  w.document.querySelector('[data-deal-tab="category"]').click();
  get('url').value = listUrl;
  get('form').dispatchEvent(new w.Event('submit', { cancelable: true })); await tick();
  let result, finish;
  w.fetch = async url => {
    if (url.includes('/api/deal-job/')) { await new Promise(resolve => { finish = resolve; }); return { ok: true, json: async () => result }; }
    return { ok: true, json: async () => url.endsWith('/api/get-deal') ? { jobId: 'j' } : [] };
  };
  const go = () => get('grid').querySelectorAll('.category-go')[1];
  result = { status: 'done', ok: false, error: 'Access Denied' };
  go().click(); await tick();
  assert.equal(panel('deal-category-panel').hidden, false, 'không chuyển sang trang trắng');
  assert.deepEqual([go().getAttribute('aria-busy'), go().textContent], ['true', 'Đang lấy']);
  finish(); await tick(); await tick();
  assert.equal(panel('deal-category-panel').hidden, false);
  assert.match(get('error').textContent, /Dress 2.*Access Denied/);
  assert.deepEqual([go().textContent, get('url').value], ['Lấy deal', listUrl]);
  result = { status: 'done', ok: true, result: { price: '$20', images: [], debug: {} } };
  go().click(); await tick(); finish(); await tick(); await tick();
  assert.deepEqual([panel('deal-category-panel').hidden, panel('deal-product-panel').hidden, get('back-list').hidden], [true, false, false]);
  assert.match(get('back-list').textContent, /Danh sách 2 sản phẩm/);
  get('back-list').click();
  assert.deepEqual([panel('deal-category-panel').hidden, get('url').value, root.dataset.dealLastResult], [false, listUrl, 'category']);
  assert.equal(get('grid').children.length, 2);
  dom.window.close();
});

test('viết từng sản phẩm: đã bấm "Lấy deal" thì dùng luôn ảnh đó, chưa thì nhắc sẽ tự lấy ảnh', async () => {
  const { dom, w, get } = setup([{ products: [product('1'), product('2')] }]);
  const shot = n => 'https://slimages.macysassets.com/is/image/MCY/products/full-' + n + '.jpg';
  w.document.querySelector('[data-deal-tab="category"]').click();
  get('url').value = 'https://www.macys.com/shop/sale';
  get('form').dispatchEvent(new w.Event('submit', { cancelable: true })); await tick();
  const deals = [];
  w.fetch = async (url, opts) => {
    if (url.endsWith('/api/get-deal')) deals.push(JSON.parse(opts.body).url);
    return { ok: true, json: async () => url.includes('/api/deal-job/') ? { status: 'done', ok: true, result: { price: '$20', images: [shot(1), shot(2)], debug: {} } }
      : url.endsWith('/api/get-deal') ? { jobId: 'j' } : [] };
  };
  get('ai-each').click();
  const row = get('ai-each-list').children[0], note = row.querySelector('.category-ai-each-image-note');
  assert.match(note.textContent, /tự lấy thêm ảnh/);
  get('grid').querySelectorAll('.category-go')[0].click();
  for (let i = 0; i < 5; i++) await tick();
  get('back-list').click();
  assert.equal(note.textContent, '');
  assert.equal(row.querySelectorAll('.category-ai-each-shot').length, 2);
  let used;
  w.aiSuggestFromUrls = async images => { used = [...images]; return 'Bài'; };
  row.querySelector('.category-each-share input').click(); // chỉ viết bài này
  row.querySelector('.category-ai-each-rewrite').click();
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(used, [shot(1), shot(2)]);
  assert.deepEqual(deals, [product('1').url], 'không lấy deal lần nữa');
  dom.window.close();
});

test('nút Dừng nằm cạnh dòng "Đang kiểm tra link"; bấm Dừng thì dừng hẳn, không chuyển sang lấy một sản phẩm', async () => {
  const { dom, w, get } = setup([]);
  const urls = [];
  w.fetch = (url, opts) => {
    urls.push(url);
    if (!url.includes('/api/get-category')) return Promise.resolve({ ok: true, json: async () => [] });
    return new Promise((resolve, reject) => opts.signal.addEventListener('abort', () => reject(new w.DOMException('Aborted', 'AbortError'))));
  };
  const row = w.document.querySelector('[data-auto-checking]'), stop = get('cancel-load');
  assert.equal(stop.hidden, true);
  get('url').value = 'https://usa.tommy.com/en/sale';
  w.document.querySelector('[data-auto-go]').click(); await tick();
  assert.deepEqual([row.hidden, stop.hidden, stop.parentElement === row], [false, false, true]);
  stop.click(); for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual([row.hidden, stop.hidden], [true, true]);
  assert.equal(urls.some(url => url.includes('/api/get-deal')), false);
  dom.window.close();
});

test('auto tab: Macy’s product URL skips category scan even if the page has a recommendation carousel that looks like a category (>=2 items)', async () => {
  const productUrl = product('1').url;
  const { dom, w, calls } = setup([{ price: '$20', images: [image], debug: { pageTitle: 'Dress' } }]);
  w.document.querySelector('[data-deal-id="url"]').value = productUrl;
  w.document.querySelector('[data-auto-go]').click();
  await tick(); await tick();
  assert.equal(calls.length, 1, 'does not call /api/get-category at all, so a recommendation carousel on the PDP can never be mistaken for a category');
  assert.equal(calls[0].url, '/b/member/api/get-deal');
  assert.equal(calls[0].body.url, productUrl);
  assert.equal(w.document.querySelector('[data-deal-panel="category"]').hidden, true);
  assert.equal(w.document.querySelector('[data-deal-tab="product"]').getAttribute('aria-current'), 'page');
  dom.window.close();
});

test('auto tab: Tommy PDP URL (/<slug>/<SKU>.html) skips category scan even if the page has a "Complete the Look" carousel that looks like a category (>=2 items)', async () => {
  const productUrl = 'https://usa.tommy.com/en/women/clothing/tops/fair-isle-mockneck-sweater/XW10403-YA6.html?journey=women-clothing-tops-sweaters';
  const { dom, w, calls } = setup([{ price: '$89', images: [image], debug: { pageTitle: 'Fair Isle Mockneck Sweater' } }]);
  w.document.querySelector('[data-deal-id="url"]').value = productUrl;
  w.document.querySelector('[data-auto-go]').click();
  await tick(); await tick();
  assert.equal(calls.length, 1, 'does not call /api/get-category at all, so the "Complete the Look" carousel can never be mistaken for a category');
  assert.equal(calls[0].url, '/b/member/api/get-deal');
  assert.equal(calls[0].body.url, productUrl);
  assert.equal(w.document.querySelector('[data-deal-panel="category"]').hidden, true);
  assert.equal(w.document.querySelector('[data-deal-tab="product"]').getAttribute('aria-current'), 'page');
  dom.window.close();
});

test('auto tab: Belk PDP URL (/p/<slug>/<SKU>.html) skips category scan even if the page has a "Frequently bought together" carousel that looks like a category (>=2 items) (thực tế gặp: link discovery set bị lấy nhầm thành danh mục 2 "sản phẩm")', async () => {
  const productUrl = 'https://www.belk.com/p/belk-beauty-must-have-scent-discovery-for-her/5900516BLKFL26WMUSTHAVS.html?dwvar_5900516BLK_color=DISCOVERY';
  const { dom, w, calls } = setup([{ price: '$59', images: [image], debug: { pageTitle: 'Belk Beauty Must Have Scent Discovery For Her' } }]);
  w.document.querySelector('[data-deal-id="url"]').value = productUrl;
  w.document.querySelector('[data-auto-go]').click();
  await tick(); await tick();
  assert.equal(calls.length, 1, 'does not call /api/get-category at all, so the "Frequently bought together" carousel can never be mistaken for a category');
  assert.equal(calls[0].url, '/b/member/api/get-deal');
  assert.equal(calls[0].body.url, productUrl);
  assert.equal(w.document.querySelector('[data-deal-panel="category"]').hidden, true);
  assert.equal(w.document.querySelector('[data-deal-tab="product"]').getAttribute('aria-current'), 'page');
  dom.window.close();
});

for (const [sale, original, expected] of [
  ['$36.00 - $54.00', '', '$36.00 - $54.00'],
  ['$36.00 - $54.00', '$74.50', '$36.00 - $54.00 · Giá gốc $74.50'],
  ['$36.00 - $54.00', '$36.00 - $74.50', '$36.00 - $54.00 · Giá gốc $36.00 - $74.50'],
  ['$1,036.00 – $1,054.00', '', '$1,036.00 – $1,054.00'],
  ['$36.00 - $54.00 with purchase', '', ''],
]) {
  test('extractCategoryProducts: Belk price range ' + sale + ' / ' + original, () => {
    const dom = new JSDOM(`<ul><li><a href="/p/1"><img src="${image}"></a><span class="font-bold text-utilities-red-700">${sale}</span>${original ? `<span style="text-decoration-line:line-through"><span class="sr-only">Original price </span>${original}</span>` : ''}</li></ul>`, { url: 'https://www.belk.com/beauty', runScripts: 'outside-only' });
    try {
      const data = dom.window.eval('(' + extractCategoryProducts.toString() + ')()');
      assert.equal(data.products.length, 1);
      assert.equal(data.products[0].price, expected);
    } finally {
      dom.window.close();
    }
  });
}

for (const productUrl of [
  'https://www.calvinklein.us/en/sweater/47J392G.html',
  'https://www.calvinklein.us/en/women/clothing/tops/sweater/47J392G-UB1.html?color=UB1',
]) {
  test('Calvin Klein PDP skips category detection: ' + productUrl, async () => {
    const { dom, w, calls } = setup([{ price: '$20', images: [image] }]);
    try {
      assert.equal(await w.extractQuickPostCategory(productUrl), null);
      assert.equal(calls.length, 0);
      w.document.querySelector('[data-deal-id="url"]').value = productUrl;
      w.document.querySelector('[data-auto-go]').click();
      await tick(); await tick();
      assert.equal(calls.length, 1);
      assert.equal(calls[0].url, '/b/member/api/get-deal');
      assert.equal(calls[0].body.url, productUrl);
      assert.equal(w.document.querySelector('[data-deal-tab="product"]').getAttribute('aria-current'), 'page');
    } finally { dom.window.close(); }
  });
}

for (const categoryUrl of [
  'https://www.calvinklein.us/en/sale',
  'https://www.calvinklein.us/en/women/clothing',
  'https://www.calvinklein.us.example.com/en/sweater/47J392G.html',
]) {
  test('Category detection remains enabled: ' + categoryUrl, async () => {
    const { dom, w, calls } = setup([{ products: [product('1'), product('2')] }]);
    try {
      w.document.querySelector('[data-deal-id="url"]').value = categoryUrl;
      w.document.querySelector('[data-auto-go]').click();
      await tick(); await tick();
      assert.equal(calls[0].url, '/b/member/api/get-category');
      assert.equal(w.document.querySelector('[data-deal-tab="category"]').getAttribute('aria-current'), 'page');
    } finally { dom.window.close(); }
  });
}
