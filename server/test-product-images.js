const assert = require('node:assert/strict');
const { collectProductImages, collectGalleryImages, collectAllColorImages } = require('./src/playwright/product-images');
const base = 'https://slimages.macysassets.com/is/image/MCY/products/8/optimized/';
const first = base + '39320748_fpx.tif';
const second = base + '39320749_fpx.tif';
const signed = first + '?wid=100&token=unchanged';
const other = 'https://example.com/image.jpg?wid=80';
const attributes = { srcset: second + '?wid=100 100w, ' + second + '?wid=1500&fmt=webp 1500w' };
const jsonLdOnlyDocument = () => ({
  baseURI: 'https://www.macys.com/shop/product/test',
  querySelectorAll(selector) {
    if (selector === 'h1') return [{ textContent: 'Test product' }];
    if (selector === 'script[type="application/ld+json"]') return [{ textContent: JSON.stringify({
      '@type': 'Product', name: 'Test product', image: [first, first + '?fmt=webp&wid=100&hei=100&dpr=2', signed, other],
    }) }, { textContent: JSON.stringify({ '@type': 'Product', name: 'Recommended item', image: 'https://example.com/unrelated.jpg' }) }];
    return [];
  },
});
// JSON-LD is a fallback — used only when the DOM gallery/picture scan found nothing.
global.document = jsonLdOnlyDocument();
const images = collectProductImages();
assert.equal(images.length, 3, 'Same asset at thumbnail sizes must deduplicate');
const url = new URL(images.find(src => src.startsWith(first) && !src.includes('token=')));
assert.equal(url.searchParams.get('wid'), '2000');
assert.equal(url.searchParams.get('fmt'), 'jpg');
assert.equal(url.searchParams.get('qlt'), '90');
assert.equal(url.searchParams.has('hei'), false);
assert.equal(url.searchParams.has('dpr'), false);
assert.ok(images.includes(signed), 'Preserve signed URLs');
assert.ok(images.includes(other), 'Do not rewrite other CDNs');
// Regression: a confirmed real Macy's page had ONE JSON-LD Product entry whose
// image array held one photo per COLOR VARIANT, while the real DOM gallery
// correctly showed only the current color. JSON-LD must be ignored once the
// DOM scan already found legitimate images — merging both leaked other colors.
global.document = jsonLdOnlyDocument();
document.querySelectorAll = ((orig) => (selector) => {
  if (selector.includes('source')) return [{ closest: () => null, getAttribute: name => name === 'alt' ? 'Test product' : attributes[name] || null }];
  return orig(selector);
})(document.querySelectorAll.bind(document));
const domPreferredImages = collectProductImages();
assert.deepEqual(domPreferredImages.map(src => new URL(src).pathname).sort(), [new URL(second).pathname],
  'When the DOM gallery already found images, JSON-LD must be ignored entirely (cross-color leak fix)');
// Regression: the supplied Macy's picture element has no known gallery parent.
const pictureAsset = 'https://slimages.macysassets.com/is/image/MCY/products/5/optimized/39320745_fpx.tif';
let includeThumbnail = true;
let pictureAttributes = { 'data-src': pictureAsset, src: pictureAsset + '?wid=1500' };
global.document = {
  baseURI: 'https://www.macys.com/shop/product/test',
  querySelectorAll(selector) {
    if (selector === 'h1') return [{ textContent: '5-Piece Self Care Saviors Set' }];
    if (!selector.split(',').includes('img.picture-image')) return [];
    return [
      { closest: () => null, getAttribute: name => name === 'alt' ? 'Unrelated recommended product' : name === 'src' ? other : null },
      { closest: () => ({}), getAttribute: name => name === 'alt' ? '5-Piece Self Care Saviors Set' : name === 'src' ? other : null },
      { closest: () => null, getAttribute: name => name === 'alt' ? "Created For Macy's - 5-Piece Self Care Saviors Set" : pictureAttributes[name] || null },
      ...(includeThumbnail ? [{ closest: () => null, getAttribute: name => name === 'alt' ? '5-Piece Self Care Saviors Set' : name === 'src' ? pictureAsset + '?wid=100' : null }] : []),
    ];
  },
};
let pictures = collectProductImages();
assert.equal(pictures.length, 1, 'Keep current product pictures, excluding unrelated and recommendation images');
assert.equal(new URL(pictures[0]).pathname, new URL(pictureAsset).pathname);
assert.equal(new URL(pictures[0]).searchParams.get('wid'), '2000');
assert.equal(new URL(pictures[0]).searchParams.get('fmt'), 'jpg');
includeThumbnail = false;
pictureAttributes = { 'data-src': pictureAsset };
assert.deepEqual(collectProductImages(), pictures, 'Collect lazy images before src loads');
pictureAttributes = { src: pictureAsset + '?wid=1500' };
assert.deepEqual(collectProductImages(), pictures, 'Fall back to src without data-src');
global.document.baseURI = 'https://example.com/product';
assert.deepEqual(collectProductImages(), [], 'Do not collect generic picture classes on other sites');
// Regression: gallery images/source elements need not repeat the product name.
const galleryAsset = base + '39320750_fpx.tif';
const recommendedAsset = 'https://example.com/recommendation.jpg';
let headingText = "Created For Macy’s - 5-Piece Self Care Saviors Set";
const galleryNode = (attrs, recommended = false) => ({
  closest: selector => selector.includes('recommend') ? (recommended ? {} : null) : {},
  getAttribute: name => attrs[name] || null,
});
global.document = {
  baseURI: 'https://www.macys.com/shop/product/test',
  querySelectorAll(selector) {
    if (selector === 'h1') return [{ textContent: headingText }];
    if (!selector.includes('img.picture-image')) return [];
    return [
      galleryNode({ 'data-src': pictureAsset }),
      galleryNode({ srcset: galleryAsset + '?wid=1500 1500w' }),
      galleryNode({ src: recommendedAsset }, true),
      { closest: () => null, getAttribute: name => ({ alt: '5-Piece Self Care Saviors Set', src: first })[name] || null },
      { closest: () => null, getAttribute: name => name === 'src' ? other : null },
    ];
  },
};
const galleryImages = collectProductImages();
assert.equal(galleryImages.length, 3, 'Keep unlabelled gallery images and sources, plus matching standalone product image');
assert.ok(galleryImages.some(src => src.startsWith(galleryAsset)));
assert.ok(!galleryImages.includes(recommendedAsset), 'Exclude recommendations even inside a gallery');
assert.ok(!galleryImages.includes(other), 'Reject unlabelled standalone images');
headingText = '';
assert.equal(collectProductImages().length, 2, 'Gallery still works without a heading; standalone images require identity');
// Regression: Belk's redesigned PDP (Next.js) wraps gallery images in pure
// Tailwind utility classes only — no semantic product-gallery/image-grid
// class/id at any ancestor level (confirmed from the real page's outerHTML).
// Must identify this product's own images via the SKU encoded in the Scene7
// "src" query param instead of guessing container class names.
const belkSku = '5900516BLKFL26WMUSTHAVS';
const belkMatchingAsset = 'https://belk.scene7.com/is/image/Belk?layer=0&src=5900516_BLKFL26WMUSTHAVS_A_100&wid=640&fit=wrap';
const belkMatchingAssetLarge = 'https://belk.scene7.com/is/image/Belk?layer=0&src=5900516_BLKFL26WMUSTHAVS_A_100&wid=2300&fit=wrap';
const belkUnrelatedAsset = 'https://belk.scene7.com/is/image/Belk?layer=0&src=1234567_OTHERSKU_A_100&wid=2300&fit=wrap';
global.document = {
  baseURI: 'https://www.belk.com/p/belk-beauty-must-have-scent-discovery-for-her/' + belkSku + '.html',
  documentElement: { outerHTML: '' },
  querySelectorAll(selector) {
    if (selector === 'h1') return [{ textContent: 'Must Have Scent Discovery For Her' }];
    if (selector !== 'img, source') return [];
    return [
      // Mobile/tablet variant — same product, smaller declared sizes.
      { closest: () => null, getAttribute: name => name === 'srcset'
        ? (belkMatchingAsset + ' 640w, ' + belkMatchingAssetLarge + ' 2300w') : null },
      // A recommendation widget serving a DIFFERENT product's Scene7 asset must not match.
      { closest: selector => selector.includes('recommend') ? {} : null,
        getAttribute: name => name === 'srcset' ? belkUnrelatedAsset + ' 2300w' : null },
      // No srcset at all — falls back to the plain src attribute.
      { closest: () => null, getAttribute: name => name === 'src' ? belkUnrelatedAsset : null },
    ];
  },
};
const belkImages = collectProductImages();
assert.equal(belkImages.length, 1, 'Only the SKU-matching Scene7 asset is kept; the unrelated one (recommendation + mismatched SKU) is excluded');
assert.equal(belkImages[0], belkMatchingAssetLarge.replace('wid=2300', 'wid=1920'), 'Normalizes the selected Belk srcset image to 1920px');
delete global.document;

// Regression: Belk only mounts the currently-ACTIVE gallery slide as a real
// <img> — the other angle photos stay dormant inside the page's embedded
// JSON (Next.js payload) until their thumbnail is clicked, confirmed on the
// real page (searching "BLKFL26WMUSTHAVS" in View Source returned 65 hits,
// far more than the 1 rendered <img>). Must read every angle code straight
// out of the static HTML instead of only scanning rendered <img>/<source>.
const belkOtherAngle = 'https://belk.scene7.com/is/image/Belk?layer=0&src=5900516_BLKFL26WMUSTHAVS_B_100&wid=2300&fit=wrap';
const belkCrossSellAngle = 'https://belk.scene7.com/is/image/Belk?layer=0&src=1234567_OTHERSKU_A_100&wid=2300&fit=wrap';
global.document = {
  baseURI: 'https://www.belk.com/p/belk-beauty-must-have-scent-discovery-for-her/' + belkSku + '.html',
  documentElement: { outerHTML: '<script id="__NEXT_DATA__">' +
    JSON.stringify({ images: ['5900516_BLKFL26WMUSTHAVS_A_100', '5900516_BLKFL26WMUSTHAVS_B_100'], crossSell: ['1234567_OTHERSKU_A_100'] }) +
    '</script>' },
  querySelectorAll(selector) {
    if (selector === 'h1') return [{ textContent: 'Must Have Scent Discovery For Her' }];
    if (selector !== 'img, source') return [];
    // Only the FIRST angle is rendered as a real <img> — matches the live page.
    return [{ closest: () => null, getAttribute: name => name === 'srcset' ? belkMatchingAssetLarge + ' 2300w' : null }];
  },
};
const belkStaticImages = collectProductImages();
assert.equal(belkStaticImages.length, 2, 'Reads the dormant second angle straight out of the static HTML, alongside the one rendered <img>');
assert.ok(belkStaticImages.includes(belkMatchingAssetLarge.replace('wid=2300', 'wid=1920')));
assert.ok(belkStaticImages.includes(belkOtherAngle.replace('wid=2300', 'wid=1920')));
assert.ok(!belkStaticImages.includes(belkCrossSellAngle), 'A different product\'s SKU embedded elsewhere in the same HTML must not leak in');
delete global.document;

for (const preset of ['DESKTOP', 'MOBILE']) {
  const input = belkMatchingAssetLarge + '&%24=&$PDP_REDESIGN_V2_' + preset + '$';
  global.document = {
    baseURI: 'https://www.belk.com/p/test/' + belkSku + '.html',
    documentElement: { outerHTML: '' },
    querySelectorAll: selector => selector === 'meta[property="og:image"], meta[property="og:image:secure_url"]'
      ? [{ content: input }] : [],
  };
  assert.deepEqual(collectProductImages(), [input.replace('wid=2300', 'wid=1920')],
    'Belk metadata fallback uses 1920px and preserves the ' + preset + ' preset');
}
// Regression: calvinklein.scene7.com phục vụ ảnh PDP ở size nhỏ mặc định
// (wid=352&hei=464&qlt=80,0&resMode=sharp2&op_usm=0.9,1.0,8,0&iccEmbed=0&fmt=webp)
// — phải ép lên 1728 (mức lớn nhất đã xác nhận tải được, site từ chối wid
// quá cao) và bỏ hei, nhưng KHÔNG được đụng các tham số xử lý ảnh khác.
const ckSmall = 'https://calvinklein.scene7.com/is/image/CalvinKlein/47J392G_UB1_main' +
  '?wid=352&hei=464&qlt=80%2C0&resMode=sharp2&op_usm=0.9%2C1.0%2C8%2C0&iccEmbed=0&fmt=webp';
global.document = {
  baseURI: 'https://www.calvinklein.us/en/sweater/47J392G.html',
  documentElement: { outerHTML: '' },
  querySelectorAll: selector => selector === 'meta[property="og:image"], meta[property="og:image:secure_url"]'
    ? [{ content: ckSmall }] : [],
};
const ckImages = collectProductImages();
assert.equal(ckImages.length, 1);
const ckUrl = new URL(ckImages[0]);
assert.equal(ckUrl.searchParams.get('wid'), '1728', 'Upsizes past the default thumbnail width');
assert.equal(ckUrl.searchParams.has('hei'), false, 'Drops the fixed height so the larger image is not cropped');
assert.equal(ckUrl.searchParams.get('qlt'), '80,0', 'Keeps every other Scene7 processing param untouched');
assert.equal(ckUrl.searchParams.get('resMode'), 'sharp2');
assert.equal(ckUrl.searchParams.get('op_usm'), '0.9,1.0,8,0');
assert.equal(ckUrl.searchParams.get('iccEmbed'), '0');
assert.equal(ckUrl.searchParams.get('fmt'), 'webp');
delete global.document;

// Regression: Sephora bọc gallery sản phẩm bằng class CSS-in-JS tự sinh (vd
// "css-1l0261m", "css-4hdhdr") đổi mỗi lần build nên không khớp pattern class
// nào đang có — thực tế quét ra "Chỉ thấy 1 ảnh". Chỉ có id "product-media"
// trên khối ảnh chính là ổn định qua các lần build, phải khớp theo id đó.
global.document = {
  baseURI: 'https://www.sephora.com/product/test-serum-P12345',
  documentElement: { outerHTML: '' },
  querySelectorAll(selector) {
    if (selector === 'h1') return [{ textContent: 'Test Serum' }];
    if (selector.includes('product-media')) {
      return [
        { closest: () => null, getAttribute: name => name === 'src' ? 'https://www.sephora.com/productimages/sku/s12345_main.jpg' : null },
        { closest: () => null, getAttribute: name => name === 'src' ? 'https://www.sephora.com/productimages/sku/s12345_alt.jpg' : null },
      ];
    }
    return [];
  },
};
assert.deepEqual(collectProductImages(), [
  'https://www.sephora.com/productimages/sku/s12345_main.jpg',
  'https://www.sephora.com/productimages/sku/s12345_alt.jpg',
], 'Finds the real gallery via the stable "product-media" id, ignoring the auto-generated css-* classes around it');
delete global.document;

delete global.document;

(async () => {
  let current = 0;
  let polls = 0;
  const page = {
    evaluate: async () => current && ++polls >= 4 ? [images[0], images[3]] : [images[0]],
    waitForTimeout: async () => {},
    locator: () => ({
      count: async () => 2,
      nth: i => ({ isVisible: async () => true, evaluate: async () => i === 1,
        click: async () => { current++; } }),
    }),
  };
  const result = await collectGalleryImages(page);
  assert.equal(result.images.length, 2, 'Collect additional images after clicking');
  assert.equal(result.gallery.clicked, 1, 'Skip unsafe thumbnail');
  assert.equal(result.gallery.failed, 0);
  assert.equal(polls, 4, 'Wait for delayed gallery updates beyond the old fixed delay');
  console.log('Product image extraction and gallery checks passed');
})().catch(error => { console.error(error); process.exitCode = 1; });

// Opt-in "lấy ảnh tất cả màu": click each color swatch and merge every color's
// own full photo set (not just one representative photo per color).
(async () => {
  const colorImages = {
    default: ['https://cdn.test/base1.jpg'],
    Black: ['https://cdn.test/black1.jpg', 'https://cdn.test/black2.jpg'],
    Red: ['https://cdn.test/red1.jpg'],
  };
  let activeColor = 'default';
  const swatchLabels = ['Black', 'Red', 'Suggested shirt'];
  const page = {
    evaluate: async () => colorImages[activeColor] || [],
    waitForTimeout: async () => {},
    locator: (selector) => {
      if (selector.includes('swatch')) {
        return {
          count: async () => swatchLabels.length,
          nth: i => ({
            getAttribute: async name => name === 'aria-label' ? swatchLabels[i] : null,
            innerText: async () => swatchLabels[i],
            evaluate: async () => ({ labelFor: null, unsafe: i === 2 }),
            isVisible: async () => true,
            click: async () => { assert.notEqual(i, 2, 'Do not activate suggested product colors'); activeColor = swatchLabels[i]; },
          }),
        };
      }
      return { count: async () => 0, nth: () => ({ isVisible: async () => false }) };
    },
  };
  const result = await collectAllColorImages(page, { maxColors: 5 });
  assert.deepEqual([...result.images].sort(),
    [...colorImages.default, ...colorImages.Black, ...colorImages.Red].sort(),
    "Merge every color's full image set, not just one photo per color");
  assert.deepEqual(result.colors.map(c => c.label), [null, 'Black', 'Red'],
    'Report which colors were visited (null = the color already shown on the page)');
  assert.equal(result.swatchesFound, 3);
  assert.ok(result.gallery.colorAttempts.some(a => a.status === 'unrelated-product'));
  console.log('Multi-color gallery collection checks passed');
})().catch(error => { console.error(error); process.exitCode = 1; });

// Regression: some CDNs re-serve the exact same photo under a different URL
// each time (cache-busting query param etc.) — confirmed on Tommy Hilfiger,
// where the gallery ended up with the same picture repeated many times.
(async () => {
  const sameImage = 'https://cdn.tommy.test/img/product-front.jpg';
  let clickCount = 0;
  const page = {
    evaluate: async () => [`${sameImage}?v=${clickCount}`],
    waitForTimeout: async () => {},
    locator: () => ({
      count: async () => 3,
      nth: () => ({ isVisible: async () => true, evaluate: async () => false, click: async () => { clickCount++; } }),
    }),
  };
  const result = await collectGalleryImages(page);
  assert.equal(result.images.length, 1,
    'Dedupe the same photo served under different cache-busting query strings');
  console.log('Gallery dedup-by-path (cache-busting query string) check passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
