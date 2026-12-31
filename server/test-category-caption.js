const { test } = require('node:test');
const assert = require('node:assert/strict');
const { suggestContent } = require('./src/ai/gemini');

test('category prompt stays category-focused across styles; product prompt remains unchanged', async () => {
  const originalFetch = global.fetch;
  const originalKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = 'test-placeholder';
  let prompt;
  global.fetch = async (_url, options) => {
    prompt = JSON.parse(options.body).contents[0].parts.map(p => p.text || '').join('\n');
    return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: 'Caption' }] } }] }) };
  };
  try {
    for (const style of ['short', 'detailed', 'story', 'promo', 'viral', 'custom']) {
      await suggestContent([], 'Giọng vui vẻ', [], style, '', 'Skechers Glide-Step', {
        type: 'category', categoryName: 'Womens Shoes', website: 'Macys',
      });
      assert.match(prompt, /TOÀN BỘ DANH MỤC/);
      assert.match(prompt, /Womens Shoes/);
      assert.match(prompt, /Macys/);
      assert.match(prompt, /không nói sale, giảm giá/);
      assert.doesNotMatch(prompt, /Sản phẩm cần tập trung|Skechers Glide-Step|tạo urgency/);
    }
    // Yêu cầu riêng cho link danh mục: bắt buộc làm theo, không lẫn cờ nội bộ vào dữ liệu.
    await suggestContent([], 'Luôn kèm #HangMy', [], 'short', '', '', { type: 'category', categoryName: 'Womens Shoes', website: 'Macys', ownGuide: true });
    assert.match(prompt, /PHẢI làm theo đầy đủ[\s\S]*Luôn kèm #HangMy/);
    assert.match(prompt, /TOÀN BỘ DANH MỤC/);
    assert.doesNotMatch(prompt, /ownGuide|chỉ áp dụng cho văn phong/);

    await suggestContent([], '', [], 'short', '', 'Skechers Glide-Step');
    assert.match(prompt, /Sản phẩm cần tập trung: "Skechers Glide-Step"/);
    assert.doesNotMatch(prompt, /TOÀN BỘ DANH MỤC/);

    // Giá VNĐ của 1 sản phẩm (không phải danh mục) — kể cả dạng che số
    // "4.xxx.000đ" (xem product-deal.js: ô "Giá cụ thể"/"Giá xx") phải được
    // dặn viết nguyên văn, không tự "sửa" số xxx hay bịa thêm giá khác.
    await suggestContent([], '', [], 'short', '', 'Skechers Glide-Step', { type: 'product', priceText: '4.xxx.000đ' });
    assert.match(prompt, /4\.xxx\.000đ/);
    assert.match(prompt, /không phải lỗi/);
    await suggestContent([], '', [], 'short', '', 'Skechers Glide-Step', { type: 'product', priceText: '' });
    assert.doesNotMatch(prompt, /Quy tắc giá/);
    await suggestContent([], '', [], 'short', '', 'Skechers Glide-Step', { type: 'product', noPrice: true });
    assert.match(prompt, /KHÔNG kèm giá/);
  } finally {
    global.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalKey;
  }
});
