const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { validateImageUrl, createProductDraft } = require('./src/ai/product-draft');
const url = 'https://slimages.macysassets.com/is/image/MCY/products/1/optimized/41107501_fpx.tif?wid=2000&fmt=jpg';
const response = () => new Response(Buffer.from([255, 216, 255, 217]), { headers: { 'content-type': 'image/jpeg' } });
test('rejects arbitrary hosts, credentials, ports and non-product paths', () => {
  for (const value of ['http://localhost/image', 'https://example.com/image', url.replace('https://', 'https://user@'), url.replace('.com/', '.com:444/'), url.replace('/products/', '/other/')]) {
    assert.throws(() => validateImageUrl(value));
  }
  assert.equal(validateImageUrl(url), url);
});
test('downloads all selected images, preserves supplied content, persists a passive draft and cleans temp files', async () => {
  let files;
  const result = await createProductDraft({ title: 'Advent Calendar', images: Array.from({length: 6}, (_, i) => url + '&n=' + i), price: '$99', description: 'Bài nháp' }, {
    fetchFn: async (_, options) => { assert.equal(options.redirect, 'error'); return response(); },
    suggestContent: async () => assert.fail('Must not rewrite supplied content'),
    persistImages: async paths => { files = [...paths]; assert.ok(paths.every(p => fs.existsSync(p))); return paths.map((_, i) => '/api/image/test/' + i + '.jpg'); },
    create: item => { assert.deepEqual(item.profiles, []); assert.equal(item.images.length, 6); assert.equal(item.body, 'Bài nháp'); return { id: 12, ...item }; },
  });
  assert.equal(result.id, 12);
  assert.ok(files.every(p => !fs.existsSync(p)));
});
test('download failure never creates content', async () => {
  await assert.rejects(createProductDraft({ title: 'Product', description: 'Text', images: [url] }, {
    fetchFn: async () => new Response('no', { status: 403 }),
    persistImages: async () => assert.fail('Must not persist'),
    create: () => assert.fail('Must not create'),
  }), /Không tải được ảnh/);
});
test('partial image persistence does not create a draft', async () => {
  await assert.rejects(createProductDraft({ title: 'Product', description: 'Text', images: [url] }, {
    fetchFn: async () => response(), suggestContent: async () => ['Text'],
    persistImages: async () => [], create: () => assert.fail('Must not create'),
  }), /Chưa lưu đủ ảnh/);
});

const additionalImages = [
  'https://calvinklein.scene7.com/is/image/CalvinKlein/47J392G_UB1_main?wid=1200',
  'https://shoptommy.scene7.com/is/image/ShopTommy/XM06111_RBL_main?wid=2000',
  'https://belk.scene7.com/is/image/Belk?layer=0&src=5900516_BLKFL26WMUSTHAVS_A_100&wid=1920&$PDP_REDESIGN_V2_DESKTOP$',
];
test('saves selected Calvin Klein, Tommy and Belk images without changing URLs', async () => {
  const fetched = [];
  const result = await createProductDraft({ title: 'Product', description: 'My caption', images: additionalImages }, {
    fetchFn: async (value, options) => {
      fetched.push(value);
      assert.equal(options.redirect, 'error');
      return response();
    },
    persistImages: async files => files.map((_, i) => '/api/image/' + i + '.jpg'),
    create: item => item,
  });
  assert.deepEqual(fetched, additionalImages);
  assert.equal(result.images.length, 3);
  assert.equal(result.body, 'My caption');
  assert.deepEqual(result.profiles, []);
});
test('rejects lookalike CDN hosts, wrong paths and invalid Belk sources', () => {
  for (const value of [
    additionalImages[0].replace('scene7.com', 'scene7.com.evil.example'),
    additionalImages[0].replace('/CalvinKlein/', '/Other/'),
    additionalImages[1].replace('https:', 'http:'),
    additionalImages[1].replace('https://', 'https://user:pass@'),
    additionalImages[1].replace('.com/', '.com:444/'),
    'https://belk.scene7.com/is/image/Belk',
    'https://belk.scene7.com/is/image/BelkOther?src=abc',
    'https://belk.scene7.com/is/image/Belk?src=https://example.com/image',
    'https://unknown.scene7.com/is/image/CalvinKlein/abc',
  ]) assert.throws(() => validateImageUrl(value), value);
});
test('redirect failures do not persist or create content', async () => {
  await assert.rejects(createProductDraft({ title: 'Product', description: 'Text', images: additionalImages }, {
    fetchFn: async (_, options) => {
      assert.equal(options.redirect, 'error');
      throw new Error('redirect rejected');
    },
    persistImages: () => assert.fail('Must not persist'),
    create: () => assert.fail('Must not create'),
  }), /redirect rejected/);
});
