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
    for (const style of ['short', 'detailed', 'story', 'promo', 'viral']) {
      await suggestContent([], 'Giọng vui vẻ', [], style, '', 'Skechers Glide-Step', {
        type: 'category', categoryName: 'Womens Shoes', website: 'Macys',
      });
      assert.match(prompt, /TOÀN BỘ DANH MỤC/);
      assert.match(prompt, /Womens Shoes/);
      assert.match(prompt, /Macys/);
      assert.match(prompt, /không nói sale, giảm giá/);
      assert.doesNotMatch(prompt, /Sản phẩm cần tập trung|Skechers Glide-Step|tạo urgency/);
    }
    await suggestContent([], '', [], 'short', '', 'Skechers Glide-Step');
    assert.match(prompt, /Sản phẩm cần tập trung: "Skechers Glide-Step"/);
    assert.doesNotMatch(prompt, /TOÀN BỘ DANH MỤC/);
  } finally {
    global.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = originalKey;
  }
});
