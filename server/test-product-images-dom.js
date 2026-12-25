const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');
const { collectProductImages, diagnoseGalleryRoots } = require('./src/playwright/product-images');
const name = "Created For Macy's - 25-Days of Beauty Advent Calendar Set";
const asset = id => `https://slimages.macysassets.com/is/image/MCY/products/1/optimized/${id}_fpx.tif`;
const picture = (id, alt = name) => `<img class="picture-image loaded" alt="${alt}" data-src="${asset(id)}" src="${asset(id)}?wid=1500">`;
const dom = new JSDOM(`
  <meta property="og:title" content="${name} - Macy's">
  <h1>25-Days of Beauty Advent Calendar Set</h1>
  <div class="unknown-media-layout">
    <button id="first">${picture('39320751')}</button>
    <div role="tab" id="second">${picture('41107501')}</div>
    <a href="/other">${picture('39320751')}</a>
  </div>
  <div class="product-gallery">
    <button id="detail"><picture><source srcset="${asset('detail')}?wid=1500 1500w"><img src="${asset('detail')}" alt="Detail"></picture></button>
    <button id="wrong">${picture('wrong', 'Different Beauty Gift Set')}</button>
  </div>
  <section class="Recommendations"><button>${picture('recommendation')}</button></section>
  <section aria-label="Sponsored products"><button>${picture('advertisement')}</button></section>
  <div>${picture('unrelated', 'Another Product')}</div>
`, { url: 'https://www.macys.com/shop/product/calendar?ID=123' });
global.document = dom.window.document;
let urls = collectProductImages({ markThumbnails: true });
assert.deepEqual(urls.map(url => new URL(url).pathname).sort(),
  ['39320751', '41107501', 'detail'].map(id => new URL(asset(id)).pathname).sort());
assert.deepEqual([...document.querySelectorAll('[data-xeko-product-thumbnail]')].map(el => el.id), ['first', 'second', 'detail']);
assert.ok(urls.every(url => new URL(url).searchParams.get('wid') === '2000'));
// Metadata remains usable if the storefront renders a separate/non-product h1.
document.querySelector('h1').textContent = 'Shop beauty';
assert.deepEqual(collectProductImages(), urls);
// A rerender must clear stale click targets that now belong to recommendations.
document.querySelector('#second').className = 'recommended';
urls = collectProductImages({ markThumbnails: true });
assert.equal(urls.length, 2);
assert.equal(document.querySelector('#second').hasAttribute('data-xeko-product-thumbnail'), false);
delete global.document;
dom.window.close();

// Regression: color/variant swatch buttons sharing the same broad gallery-root
// wrapper as the real thumbnails must not be collected or marked clickable —
// otherwise auto-clicking them swaps in OTHER colors' photos instead of more
// angles of the color actually shown on the page.
const swatchDom = new JSDOM(`
  <meta property="og:title" content="${name} - Macy's">
  <h1>25-Days of Beauty Advent Calendar Set</h1>
  <div class="product-images-container">
    <div class="product-gallery">
      <button id="front">${picture('front_angle')}</button>
      <button id="back">${picture('back_angle')}</button>
    </div>
    <div class="ColorSwatches">
      <button id="swatch-white"><img src="${asset('swatch_white')}"></button>
      <button id="swatch-gray"><img src="${asset('swatch_gray')}"></button>
    </div>
  </div>
`, { url: 'https://www.macys.com/shop/product/calendar?ID=123' });
global.document = swatchDom.window.document;
const swatchUrls = collectProductImages({ markThumbnails: true });
assert.deepEqual(swatchUrls.map(url => new URL(url).pathname).sort(),
  ['front_angle', 'back_angle'].map(id => new URL(asset(id)).pathname).sort(),
  'Color swatch images must be excluded from the gallery');
assert.deepEqual(
  [...document.querySelectorAll('[data-xeko-product-thumbnail]')].map(el => el.id).sort(),
  ['back', 'front'],
  'Color swatch buttons must not be marked as clickable thumbnails');
delete global.document;
swatchDom.window.close();

// Regression: this storefront's real gallery uses a "alt-img" carousel of
// <li class="image-wrapper"> slides (not the usual product-gallery/button
// markup), and a Stylitics "shop similar" widget injects an unrelated styled
// item under the SAME product name/alt text elsewhere on the page. The real
// slides must be collected and marked clickable (so more lazy slides can be
// revealed); the Stylitics image must not be collected at all.
const altImgDom = new JSDOM(`
  <meta property="og:title" content="${name} - Macy's">
  <h1>25-Days of Beauty Advent Calendar Set</h1>
  <div class="alt-img">
    <li class="image-wrapper active" id="slide1">${picture('angle1')}</li>
    <li class="image-wrapper" id="slide2">${picture('angle2')}</li>
  </div>
  <div class="product-image-wrapper-top-level">
    <li class="cell small-12 slideshow-item active">
      <img class="picture-image loaded stylitics-shop-similar" alt="${name}" data-src="${asset('similar_item')}" src="${asset('similar_item')}?wid=1500">
    </li>
  </div>
`, { url: 'https://www.macys.com/shop/product/calendar?ID=123' });
global.document = altImgDom.window.document;
const altImgUrls = collectProductImages({ markThumbnails: true });
assert.deepEqual(altImgUrls.map(url => new URL(url).pathname).sort(),
  ['angle1', 'angle2'].map(id => new URL(asset(id)).pathname).sort(),
  'alt-img carousel slides must be collected; the Stylitics shop-similar image must not');
assert.deepEqual(
  [...document.querySelectorAll('[data-xeko-product-thumbnail]')].map(el => el.id).sort(),
  ['slide1', 'slide2'],
  'alt-img carousel slides must be marked as clickable thumbnails so lazy slides can be revealed');
delete global.document;
altImgDom.window.close();

// Regression: gallery image alt text appends the color name after the product
// name (e.g. "...Sweater Dark Night Navy"), which broke matchesName's
// suffix-only checks and rejected the real same-color photos — the DOM scan
// then came up empty and fell through to JSON-LD, which listed one photo per
// color under a single Product entry. Both must be fixed together: the color-
// suffixed alt must be accepted, and once accepted, JSON-LD must be ignored.
const colorSuffixName = "Tommy Hilfiger Women's Cable-Knit V-Neck Long-Sleeve Sweater";
const colorAsset = id => `https://slimages.macysassets.com/is/image/MCY/products/2/optimized/${id}_fpx.tif`;
const colorSuffixDom = new JSDOM(`
  <meta property="og:title" content="${colorSuffixName} - Macy's">
  <h1>${colorSuffixName}</h1>
  <script type="application/ld+json">${JSON.stringify({
    '@type': 'Product', name: colorSuffixName,
    image: [colorAsset('jsonld_black'), colorAsset('jsonld_gray')],
  })}</script>
  <div class="alt-img">
    <li class="image-wrapper active" id="navy1"><img class="picture-image loaded" alt="${colorSuffixName} Dark Night Navy" data-src="${colorAsset('navy_angle1')}" src="${colorAsset('navy_angle1')}?wid=1500"></li>
    <li class="image-wrapper" id="navy2"><img class="picture-image loaded" alt="${colorSuffixName} Dark Night Navy" data-src="${colorAsset('navy_angle2')}" src="${colorAsset('navy_angle2')}?wid=1500"></li>
  </div>
`, { url: 'https://www.macys.com/shop/product/sweater?ID=27422020' });
global.document = colorSuffixDom.window.document;
const colorSuffixUrls = collectProductImages({ markThumbnails: true });
assert.deepEqual(colorSuffixUrls.map(url => new URL(url).pathname).sort(),
  ['navy_angle1', 'navy_angle2'].map(id => new URL(colorAsset(id)).pathname).sort(),
  'Color-suffixed alt text must still match the product name, and JSON-LD (other colors) must be ignored once the DOM gallery found real images');
delete global.document;
colorSuffixDom.window.close();

// Regression: "Complete the Look" / "Shop the Look" widgets (seen on Tommy
// Hilfiger) show a DIFFERENT product entirely and must never be collected.
const lookName = 'Black Bomber Jacket';
const lookAsset = id => `https://images.tommy.test/${id}.jpg`;
const lookImg = (id, alt) => `<img src="${lookAsset(id)}" alt="${alt}">`;
const lookDom = new JSDOM(`
  <h1>${lookName}</h1>
  <div class="product-images">
    <button id="jacket1">${lookImg('jacket_front', lookName)}</button>
  </div>
  <section class="complete-the-look-widget">
    <div>${lookImg('tshirt', 'Lightweight Interlock T-Shirt')}</div>
  </section>
`, { url: 'https://usa.tommy.com/en/p/jacket' });
global.document = lookDom.window.document;
const lookUrls = collectProductImages({ markThumbnails: true });
assert.ok(!lookUrls.some(u => u.includes('tshirt')), '"Complete the Look" photo must be excluded');
delete global.document;
lookDom.window.close();


// Regression: Amazon's real thumbnail strip lives in #altImages (an id the
// generic gallery-root patterns above don't match — no class contains
// "product-gallery"/"product-images"/"alt-img" etc.), and each thumbnail
// <img> is small (62x62) — Amazon has NO separate full-size attribute on it,
// the size is baked into the filename itself ("._SS40_.jpg"); stripping that
// token is what must recover the original full-resolution master. Also: a
// swatch for another color sitting inside the SAME #altImages strip must
// still be excluded.
const amazonAsset = id => `https://m.media-amazon.com/images/I/${id}.jpg`;
const amazonDom = new JSDOM(`
  <h1>STANLEY Quencher H2.0 Flow State Tumbler, 64 oz, Ash</h1>
  <div id="altImages">
    <ul>
      <li class="a-spacing-small item imageThumbnail active">
        <span class="a-button a-button-thumbnail"><span class="a-button-inner">
          <span class="a-button-text"><div class="imgTagWrapper">
            <img src="https://m.media-amazon.com/images/I/71ashfront._SS40_.jpg">
          </div></span>
        </span></span>
      </li>
      <li class="a-spacing-small item imageThumbnail">
        <span class="a-button a-button-thumbnail"><span class="a-button-inner">
          <span class="a-button-text"><div class="imgTagWrapper">
            <img src="https://m.media-amazon.com/images/I/71ashangle2._AC_SX679_.jpg">
          </div></span>
        </span></span>
      </li>
    </ul>
  </div>
  <div id="variation_color_name">
    <ul>
      <li class="a-spacing-small swatchAvailable"><img src="https://m.media-amazon.com/images/I/71swatchnavy._SS40_.jpg"></li>
    </ul>
  </div>
`, { url: 'https://www.amazon.com/dp/B08XYZ' });
global.document = amazonDom.window.document;
const amazonUrls = collectProductImages();
assert.deepEqual(amazonUrls.map(url => new URL(url).pathname).sort(),
  ['71ashfront', '71ashangle2'].map(id => new URL(amazonAsset(id)).pathname).sort(),
  'Amazon #altImages thumbnails must resolve to the full-size master (size token stripped from filename), and the color swatch must stay excluded');
delete global.document;
amazonDom.window.close();


// diagnoseGalleryRoots: khi site mới dùng khung ảnh KHÔNG khớp pattern nào
// đang có (vd Lacoste), phải thấy được container thật đang chứa nhiều <img>
// — không tự tìm được thì không biết sửa selector nào.
const diagDom = new JSDOM(`
  <h1>Men's Classic Fit Polo</h1>
  <div class="js-swiper-pdp pdp-carousel-wrapper">
    <div class="swiper-wrapper">
      <div class="swiper-slide"><img src="https://lacoste.test/a.jpg"></div>
      <div class="swiper-slide"><img src="https://lacoste.test/b.jpg"></div>
      <div class="swiper-slide"><img src="https://lacoste.test/c.jpg"></div>
      <div class="swiper-slide"><img src="https://lacoste.test/d.jpg"></div>
    </div>
  </div>
`, { url: 'https://www.lacoste.com/us/lacoste/men/clothing/polos/L1212-51.html' });
global.document = diagDom.window.document;
const diag = diagnoseGalleryRoots();
assert.equal(diag.totalImgOnPage, 4);
assert.deepEqual(diag.knownRootMatches, []); // đúng tình huống thật: không pattern nào khớp
assert.ok(diag.candidateContainers.length >= 1, 'phải tìm thấy ít nhất 1 container ứng viên chứa nhiều <img>');
assert.ok(diag.candidateContainers[0].describe.includes('swiper-wrapper') || diag.candidateContainers[0].describe.includes('pdp-carousel-wrapper'),
  'container báo cáo phải là khối swiper thật, không phải body/html chung chung');
delete global.document;
diagDom.window.close();


// Regression thật gặp trên lacoste.com: menu điều hướng ẩn (display:none)
// nhúng nhiều <img> hơn cả gallery thật — phải loại nav/hidden trước khi
// đếm, và phải đi xuyên lớp wrapper vô nghĩa (chỉ có 1 con mang y hệt số
// ảnh) để báo cáo đúng khối carousel trong cùng, không phải cái bọc ngoài.
const navDom = new JSDOM(`
  <h1>Men's Classic Fit Polo</h1>
  <nav style="display:none">
    ${Array.from({ length: 22 }, (_, i) => '<img src="https://lacoste.test/nav' + i + '.jpg">').join('')}
  </nav>
  <section class="js-pdp-section pdp-section">
    <div class="pdp-carousel-wrapper">
      <div class="swiper-wrapper">
        <div class="swiper-slide"><img src="https://lacoste.test/a.jpg"></div>
        <div class="swiper-slide"><img src="https://lacoste.test/b.jpg"></div>
        <div class="swiper-slide"><img src="https://lacoste.test/c.jpg"></div>
      </div>
    </div>
  </section>
`, { url: 'https://www.lacoste.com/us/lacoste/men/clothing/polos/L1212-51.html' });
global.document = navDom.window.document;
const navDiag = diagnoseGalleryRoots();
assert.equal(navDiag.totalImgOnPage, 25);
assert.ok(
  !navDiag.candidateContainers.some(c => c.imgCount === 22),
  'menu ẩn (display:none) chứa 22 ảnh không được tính là ứng viên gallery'
);
const topNav = navDiag.candidateContainers[0];
assert.equal(topNav.imgCount, 3);
assert.ok(topNav.describe.includes('swiper-wrapper'),
  'phải báo cáo đúng khối swiper-wrapper bên trong, không phải lớp bọc pdp-section/pdp-carousel-wrapper rỗng nghĩa');
delete global.document;
navDom.window.close();


// Regression thật gặp trên lacoste.com (vòng 2): sau khi loại nav ẩn, chỉ
// còn 1 candidate là cả section 'pdp-section' lớn (gộp chung carousel +
// thông tin khác), không tự đi xuyên xuống được vì có NHIỀU con cùng chứa
// ảnh (không phải 1 wrapper duy nhất) — phải liệt kê breakdown con để biết
// đúng con nào mới là carousel ảnh thật.
const breakdownDom = new JSDOM(`
  <h1>Men's Classic Fit Polo</h1>
  <section class="js-pdp-section pdp-section">
    <div class="pdp-main-info"><img src="https://lacoste.test/badge1.jpg"></div>
    <div class="pdp-carousel js-carousel">
      <img src="https://lacoste.test/a.jpg">
      <img src="https://lacoste.test/b.jpg">
      <img src="https://lacoste.test/c.jpg">
      <img src="https://lacoste.test/d.jpg">
    </div>
    <div class="pdp-recommendations">
      <img src="https://lacoste.test/rec1.jpg">
      <img src="https://lacoste.test/rec2.jpg">
    </div>
  </section>
`, { url: 'https://www.lacoste.com/us/lacoste/men/clothing/polos/L1212-51.html' });
global.document = breakdownDom.window.document;
const breakdownDiag = diagnoseGalleryRoots();
assert.equal(breakdownDiag.candidateContainers.length, 1);
const top = breakdownDiag.candidateContainers[0];
assert.ok(top.describe.includes('pdp-section'), 'không đi xuyên được vì nhiều con cùng có ảnh, vẫn báo cáo cả khối cha');
assert.ok(Array.isArray(top.children) && top.children.length === 3, 'phải liệt kê đủ 3 con trực tiếp có ảnh');
assert.equal(top.children[0].imgCount, 4);
assert.ok(top.children[0].describe.includes('pdp-carousel'), 'con có nhiều ảnh nhất (carousel thật) phải đứng đầu breakdown');
delete global.document;
breakdownDom.window.close();


// Regression thật gặp trên lacoste.com (vòng 3): breakdown 1 lớp con vẫn
// còn rộng ('article.pdp-layout' 9 ảnh gồm cả carousel lẫn size-guide) —
// phải đi tiếp xuống lớp thứ 3 mới lộ ra đúng khối carousel thật.
const deepDom = new JSDOM(`
  <h1>Men's Classic Fit Polo</h1>
  <section class="js-pdp-section pdp-section">
    <article class="pdp-layout l-fill-width">
      <div class="pdp-carousel js-carousel">
        <img src="https://lacoste.test/a.jpg"><img src="https://lacoste.test/b.jpg">
        <img src="https://lacoste.test/c.jpg"><img src="https://lacoste.test/d.jpg">
        <img src="https://lacoste.test/e.jpg"><img src="https://lacoste.test/f.jpg">
      </div>
      <div class="pdp-size-guide">
        <img src="https://lacoste.test/size1.jpg">
        <img src="https://lacoste.test/size2.jpg">
        <img src="https://lacoste.test/size3.jpg">
      </div>
    </article>
    <aside class="l-relative bg-white">
      <img src="https://lacoste.test/rec1.jpg">
      <img src="https://lacoste.test/rec2.jpg">
    </aside>
  </section>
`, { url: 'https://www.lacoste.com/us/lacoste/men/clothing/polos/L1212-51.html' });
global.document = deepDom.window.document;
const deepDiag = diagnoseGalleryRoots();
assert.equal(deepDiag.candidateContainers.length, 1);
const deepTop = deepDiag.candidateContainers[0];
assert.ok(deepTop.describe.includes('pdp-section'));
assert.equal(deepTop.imgCount, 11);
const level1 = deepTop.children;
assert.equal(level1[0].describe, 'article.pdp-layout.l-fill-width');
assert.equal(level1[0].imgCount, 9);
const level2 = level1[0].children;
assert.equal(level2[0].imgCount, 6);
assert.ok(level2[0].describe.includes('pdp-carousel'), 'phải lộ ra đúng carousel thật ở lớp thứ 3, không dừng ở article.pdp-layout rộng');
delete global.document;
deepDom.window.close();

console.log('Product gallery DOM regression checks passed');

// Tommy: unrelated cards may share a broad image grid; JSON-LD can also
// contain several Product entries when no gallery has rendered yet.
const tommyDom = new JSDOM(`
  <h1>Essential Cotton Polo</h1>
  <div class="image-grid">
    <button id="polo"><img alt="Essential Cotton Polo Navy" src="/polo.jpg"></button>
    <button id="shirt"><img alt="Striped Oxford Shirt" src="/shirt.jpg"></button>
    <a href="/en/p/other"><img src="/other.jpg"></a>
  </div>
  <script type="application/ld+json">{"@graph":[
    {"@type":"Product","name":"Essential Cotton Polo","image":"https://usa.tommy.com/polo-meta.jpg"},
    {"@type":"Product","name":"Striped Oxford Shirt","image":"https://usa.tommy.com/shirt-meta.jpg"}
  ]}</script>
`, { url: 'https://usa.tommy.com/en/p/polo' });
global.document = tommyDom.window.document;
assert.deepEqual(collectProductImages({ markThumbnails: true }), ['https://usa.tommy.com/polo.jpg']);
assert.deepEqual([...document.querySelectorAll('[data-xeko-product-thumbnail]')].map(el => el.id), ['polo']);
document.querySelector('.image-grid').remove();
assert.deepEqual(collectProductImages(), ['https://usa.tommy.com/polo-meta.jpg']);
delete global.document;
tommyDom.window.close();
console.log('Tommy unrelated gallery and metadata regression checks passed');

// Carter's (Chakra UI): class "product-tile-image-main" gắn THẲNG trên <img>
// (không phải container bọc ngoài), dùng CHUNG cho cả carousel ảnh thật lẫn
// khối sản phẩm gợi ý khác (không nằm trong excluded container nào) — chỉ
// alt text "Product image N of <tên>" phân biệt được đúng sản phẩm.
const cartersDom = new JSDOM(`
  <h1>Baby Girl 3-Piece Floral Corduroy Long-Sleeve Dress Set - Pink/Cream</h1>
  <div class="css-1obcr0f">
    <img class="chakra-image product-tile-image-main css-83l3dq" alt="Product image 1 of Baby Girl 3-Piece Floral Corduroy Long-Sleeve Dress Set - Pink/Cream" src="https://dw.cartersstorefront.com/dw/image/v2/AAMK_PRD/on/demandware.static/-/Sites-carters_master_catalog/default/dwbda9b002/productimages/1W099010.jpg?sw=320">
    <img class="chakra-image product-tile-image-main css-83l3dq" alt="Product image 2 of Baby Girl 3-Piece Floral Corduroy Long-Sleeve Dress Set - Pink/Cream" src="https://dw.cartersstorefront.com/dw/image/v2/AAMK_PRD/on/demandware.static/-/Sites-carters_master_catalog/default/dwbda9b002/productimages/1W099010_alt1.jpg?sw=320">
  </div>
  <div class="css-bgmk1r">
    <img class="chakra-image product-tile-image-main css-83l3dq" alt="Product image 1 of Baby Girl Ruffle Romper - Blue" src="https://dw.cartersstorefront.com/dw/image/v2/AAMK_PRD/on/demandware.static/-/Sites-carters_master_catalog/default/dwbda9b002/productimages/other.jpg?sw=320">
  </div>
`, { url: 'https://www.carters.com/carters-baby-girl/1W099010.html' });
global.document = cartersDom.window.document;
assert.deepEqual(collectProductImages().sort(), [
  'https://dw.cartersstorefront.com/dw/image/v2/AAMK_PRD/on/demandware.static/-/Sites-carters_master_catalog/default/dwbda9b002/productimages/1W099010.jpg?sw=320',
  'https://dw.cartersstorefront.com/dw/image/v2/AAMK_PRD/on/demandware.static/-/Sites-carters_master_catalog/default/dwbda9b002/productimages/1W099010_alt1.jpg?sw=320',
].sort());
delete global.document;
cartersDom.window.close();
console.log('Carter\'s product-tile-image-main regression checks passed');

// Macy's media-column can hold thumbnails outside product-images, without
// the picture-image class. Keep review/recommendation/swatch photos excluded.
const mediaDom = new JSDOM(`
  <h1>${name}</h1>
  <div class="product-view"><div class="media-column">
    <div class="product-images"><img src="${asset('main')}" alt="Front"></div>
    <button id="media-detail"><img data-src="${asset('detail')}" alt=""></button>
    <div class="swatches"><button><img src="${asset('color')}"></button></div>
    <div id="review-section"><button><img src="${asset('review')}"></button></div>
    <div class="recommendations"><img src="${asset('recommended')}"></div>
  </div></div>
  <header><img src="${asset('nav')}"></header>
`, { url: 'https://www.macys.com/shop/product/test?ID=26088319' });
global.document = mediaDom.window.document;
assert.deepEqual(collectProductImages({ markThumbnails: true }).map(url => new URL(url).pathname),
  ['main', 'detail'].map(id => new URL(asset(id)).pathname));
assert.deepEqual([...document.querySelectorAll('[data-xeko-product-thumbnail]')].map(el => el.id), ['media-detail']);
delete global.document;
mediaDom.window.close();
