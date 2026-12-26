const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');
const read = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');

test('API: chọn tỷ giá theo nhóm, không báo nhầm nhóm khác cho khách lẻ', async t => {
  Object.assign(process.env, { BASSO_PARTNER_API_BASE_URL: 'https://partner.test', BASSO_PARTNER_API_KEY: 'k', BASSO_PARTNER_EMAIL: 'e', BASSO_PARTNER_PASSWORD: 'p', BASSO_PARTNER_CUSTOMER_GROUP_NAME: 'CTV', BASSO_PARTNER_RETAIL_GROUP_NAME: 'Khách lẻ' });
  const original = global.fetch;
  t.after(() => { global.fetch = original; });
  const ctv = { customer_group_name: 'CTV', rate: 28300 };
  global.fetch = async url => ({ ok: true, json: async () => ({ success: true, data:
    url.includes('login') ? { access_token: 'x', expires_at: Date.now() / 1000 + 3600 }
    : url.includes('getWebsiteOrders') ? { website_orders: [
      { domain: 'a.com', name: 'A', rates: [ctv, { customer_group_name: 'khách LẺ', rate: 29000 }] },
      { domain: 'b.com', name: 'B', rates: [ctv] },
    ] }
    : { country: { customer_rate: 27000 }, rates: [] } }) });
  const { getExchangeRateForWebsite: rate } = require('./src/basso-partner-api');
  assert.equal((await rate('www.a.com')).rate, 28300);
  assert.equal((await rate('www.a.com', 'retail')).rate, 29000);
  assert.equal((await rate('b.com', 'retail')).rate, 27000); // thiếu nhóm khách lẻ -> fallback tỷ giá Mỹ
  assert.equal((await rate('c.com', 'retail')).rate, 27000);
});

for (const file of ['index.html', 'get-deal-test.html']) test(file + ': đổi loại khách nhảy tỷ giá và giá VNĐ', async () => {
  const dom = new JSDOM(read(file), { url: 'https://example.com/', runScripts: 'outside-only' });
  const w = dom.window;
  const get = id => w.document.querySelector('[data-deal-app] [data-deal-id="' + id + '"]');
  const tick = () => new Promise(r => setTimeout(r, 10));
  const rates = { ctv: 28300, retail: 29000 };
  let gate = null;
  w.fetch = async url => {
    if (url.includes('exchange-rate')) {
      const group = new URL(url, 'https://example.com').searchParams.get('group');
      if (gate && group === 'retail') await gate;
      return { ok: true, json: async () => ({ rate: rates[group] }) };
    }
    return { ok: true, json: async () => url.includes('deal-history') ? []
      : url.includes('/api/deal-job/') ? { status: 'done', ok: true, result: { price: '$10', images: [], debug: {} } }
      : { jobId: 'j' } };
  };
  w.eval(read('product-deal.js'));
  const pick = value => { get('customer-group').value = value; get('customer-group').dispatchEvent(new w.Event('change')); };
  const deal = async () => { get('url').value = 'https://a.com/p'; get('go').click(); await tick(); };
  await deal();
  assert.equal(get('price-vnd').textContent, '283.000 VNĐ');
  pick('retail'); await tick();
  assert.equal(get('exchange-rate').value, '1 USD = 29,000 VND');
  assert.equal(get('price-vnd').textContent, '290.000 VNĐ');

  // Phản hồi chậm của nhóm cũ không được đè nhóm mới chọn.
  pick('ctv'); await tick();
  let release; gate = new Promise(r => { release = r; });
  pick('retail'); pick('ctv'); await tick(); release(); await tick(); gate = null;
  assert.equal(get('price-vnd').textContent, '283.000 VNĐ');

  // Nhập tay được giữ khi lấy deal mới.
  get('exchange-rate').value = '1 USD = 25.000 VND';
  await deal();
  assert.equal(get('price-vnd').textContent, '250.000 VNĐ');

  // Thiếu tỷ giá khách lẻ: để trống và báo, không giữ tỷ giá CTV.
  rates.retail = null;
  pick('retail'); await tick();
  assert.equal(get('exchange-rate').value, '');
  assert.match(get('exchange-rate').placeholder, /Khách lẻ/);
  assert.equal(get('price-vnd').textContent, '—');
  w.close();
});
