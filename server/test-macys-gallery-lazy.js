const assert = require('node:assert/strict');
const { collectGalleryImages } = require('./src/playwright/product-images');

async function run({ host = 'www.macys.com', detached = false, budgetMs = 15000 } = {}) {
  const events = [];
  let loaded = false;
  const media = {
    count: async () => 1,
    evaluate: async (fn, block) => {
      events.push(block);
      if (detached) throw new Error('detached');
      if (block === 'end') loaded = true;
    },
  };
  const page = {
    url: () => `https://${host}/shop/product/test`,
    locator: selector => selector.includes('data-xeko-product-thumbnail')
      ? { count: async () => 0 }
      : { first: () => media },
    waitForTimeout: async () => {},
    evaluate: async () => {
      events.push('extract');
      return loaded ? ['https://cdn.test/main.jpg', 'https://cdn.test/detail.jpg'] : ['https://cdn.test/main.jpg'];
    },
  };
  return { result: await collectGalleryImages(page, { budgetMs }), events };
}
(async () => {
  const lazy = await run();
  assert.equal(lazy.result.images.length, 2);
  assert.deepEqual(lazy.events, ['end', 'start', 'extract']);
  const other = await run({ host: 'shop.example.com' });
  assert.deepEqual(other.events, ['extract']);
  const detached = await run({ detached: true });
  assert.equal(detached.result.images.length, 1);
  const limited = await run({ budgetMs: 0 });
  assert.deepEqual(limited.events, ['extract']);
  console.log('Macy’s lazy gallery preparation checks passed');
})().catch(error => { console.error(error); process.exitCode = 1; });
