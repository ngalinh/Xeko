const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { validateImageUrl, createProductDraft, isPublicAddress, publicLookup, downloadImage } = require('./src/ai/product-draft');
const url = 'https://slimages.macysassets.com/is/image/MCY/products/1/optimized/41107501_fpx.tif?wid=2000&fmt=jpg';
const response = () => new Response(Buffer.from([255, 216, 255, 217]), { headers: { 'content-type': 'image/jpeg' } });
test('accepts new public image hosts and paths without a CDN list', () => {
  for (const value of [url, 'https://new-shop.example/photo.jpg?signature=abc', 'https://cdn.example/any/path']) {
    assert.equal(validateImageUrl(value), value);
  }
});
test('rejects unsafe URLs including normalized and IPv6 loopback addresses', () => {
  for (const value of ['http://example.com/image', 'https://localhost/image', 'https://foo.local/image',
    'https://127.1/image', 'https://2130706433/image', 'https://10.0.0.1/image',
    'https://169.254.169.254/image', 'https://[::1]/image', 'https://[::ffff:127.0.0.1]/image',
    'file:///image', url.replace('https://', 'https://user@'), url.replace('.com/', '.com:444/')]) {
    assert.throws(() => validateImageUrl(value), value);
  }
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

test('public address policy blocks private, reserved and transition ranges', () => {
  for (const address of ['0.0.0.0', '100.64.1.1', '172.16.0.1', '192.168.1.1', '198.18.0.1',
    '224.0.0.1', '::', 'fc00::1', 'fe80::1', '2001:db8::1', '2002:7f00:1::', '::ffff:8.8.8.8']) {
    assert.equal(isPublicAddress(address), false, address);
  }
  for (const address of ['8.8.8.8', '1.1.1.1', '2606:4700:4700::1111']) {
    assert.equal(isPublicAddress(address), true, address);
  }
});
test('connection lookup rejects private DNS and mixed answers; returns checked address', async t => {
  const dns = require('node:dns');
  let records = [];
  t.mock.method(dns, 'lookup', (_host, options, callback) => {
    assert.equal(options.all, true);
    callback(null, records);
  });
  const lookup = (options = {}) => new Promise((resolve, reject) => {
    publicLookup('cdn.new-shop.example', options, (error, address, family) => {
      if (error) reject(error); else resolve({ address, family });
    });
  });
  for (const addresses of [['127.0.0.1'], ['8.8.8.8', '10.0.0.1'], ['169.254.169.254']]) {
    records = addresses.map(address => ({ address, family: 4 }));
    await assert.rejects(lookup(), /nội bộ/);
  }
  records = [{ address: '8.8.8.8', family: 4 }];
  assert.deepEqual(await lookup(), { address: '8.8.8.8', family: 4 });
  assert.deepEqual((await lookup({ all: true })).address, records);
});
test('new website image saves without adding configuration', async () => {
  const result = await createProductDraft({ title: 'New shop', description: 'Caption', images: ['https://cdn.new-shop.example/image.webp'] }, {
    fetchFn: async () => new Response(Buffer.from('mock'), { headers: { 'content-type': 'image/webp' } }),
    persistImages: async files => { assert.match(files[0], /\.webp$/); return ['/api/image/new.webp']; },
    create: item => item,
  });
  assert.equal(result.images.length, 1);
});
test('invalid image types, empty bodies and oversized downloads fail before saving', async () => {
  for (const mockResponse of [
    () => new Response('html', { headers: { 'content-type': 'text/html' } }),
    () => new Response('', { headers: { 'content-type': 'image/png' } }),
    () => new Response(Buffer.alloc(12 * 1024 * 1024 + 1), { headers: { 'content-type': 'image/jpeg' } }),
  ]) {
    await assert.rejects(createProductDraft({ title: 'Product', description: 'Caption', images: [url] }, {
      fetchFn: async () => mockResponse(),
      persistImages: () => assert.fail('Must not persist'), create: () => assert.fail('Must not create'),
    }));
  }
});
test('default transport uses guarded lookup and rejects redirects without following them', async t => {
  const https = require('node:https');
  const { Readable } = require('node:stream');
  const { EventEmitter } = require('node:events');
  let calls = 0;
  t.mock.method(https, 'get', (value, options, callback) => {
    calls++;
    assert.equal(value, url);
    assert.equal(options.lookup, publicLookup);
    assert.equal(options.agent, false);
    assert.ok(options.signal instanceof AbortSignal);
    const body = Readable.from(['redirect']);
    body.statusCode = 302;
    body.headers = { location: 'https://127.0.0.1/private', 'content-type': 'image/jpeg' };
    queueMicrotask(() => callback(body));
    return new EventEmitter();
  });
  await assert.rejects(downloadImage(url, 'unused'), /Không tải được ảnh/);
  assert.equal(calls, 1);
});
