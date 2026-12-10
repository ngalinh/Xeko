const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const vm = require('node:vm');
const downloader = require('./src/ai/product-draft');
const source = fs.readFileSync(path.join(__dirname, 'index.js'), 'utf8');
const route = source.slice(source.indexOf("app.get('/api/product-image',"), source.indexOf("app.post('/api/product-drafts',"));
for (const scenario of ['success', 'blocked host', 'upstream error']) {
  test('product image route: ' + scenario, async () => {
    const dir = await fsp.mkdtemp(path.join(__dirname, '../temp/image-route-test-'));
    let handler, requests = 0;
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      type(value) { this.mime = value; return this; },
      send(value) { this.body = value; },
      json(value) { this.body = value; },
    };
    try {
      vm.runInNewContext(route, {
        app: { get: (_, fn) => { handler = fn; } }, path, TEMP_DIR: dir,
        require: name => name === 'node:fs/promises' ? fsp : {
          validateImageUrl: downloader.validateImageUrl,
          downloadImage: (url, destination) => downloader.downloadImage(url, destination, async (_, options) => {
            requests++;
            assert.equal(options.redirect, 'error');
            if (scenario === 'upstream error') throw new Error('Network lost');
            return { ok: true, headers: new Headers({ 'content-type': 'image/jpeg' }), body: [Buffer.from('image')] };
          }),
        },
      });
      await handler({ query: { url: scenario === 'blocked host' ? 'https://example.com/photo.jpg' : 'https://slimages.macysassets.com/is/image/MCY/products/photo' } }, res);
      assert.deepEqual(await fsp.readdir(dir), []);
      if (scenario === 'success') {
        assert.equal(res.statusCode, 200);
        assert.equal(res.mime, '.jpg');
        assert.equal(res.body.toString(), 'image');
      } else {
        assert.equal(res.statusCode, 400);
        assert.match(res.body.error, /Không tải được ảnh/);
      }
      assert.equal(requests, scenario === 'blocked host' ? 0 : 1);
    } finally { await fsp.rm(dir, { recursive: true, force: true }); }
  });
}
