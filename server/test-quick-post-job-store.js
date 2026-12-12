const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const Database = require('better-sqlite3');
const read = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');

function loadStore(db) {
  const module = { exports: {} };
  vm.runInNewContext(read('server/src/database/quick-post-job-store.js'), { module, require: () => db });
  return module.exports;
}

test('create stores a running job immediately retrievable by its caller-provided id', () => {
  const db = new Database(':memory:');
  try {
    const store = loadStore(db);
    const targets = [{ label: 'Profile', path: '/api/post' }];
    const job = store.create({ id: 'job-1', url: 'https://example.com/item', website: 'example.com', title: 'Áo khoác', targets });
    assert.equal(job.id, 'job-1');
    assert.equal(job.status, 'running');
    assert.equal(job.stage, '');
    assert.equal(JSON.stringify(job.targets), JSON.stringify(targets));
    assert.equal(job.results, null);
    assert.equal(job.error, null);
    assert.equal(store.getById('job-1').title, 'Áo khoác');
  } finally { db.close(); }
});

test('update only overwrites the fields passed in, keeps the rest, and bumps updatedAt', async () => {
  const db = new Database(':memory:');
  try {
    const store = loadStore(db);
    const job = store.create({ id: 'job-1', url: 'https://example.com/item' });
    await new Promise(resolve => setTimeout(resolve, 2));
    const afterStage = store.update('job-1', { stage: 'tải ảnh 1/3' });
    assert.equal(afterStage.status, 'running');
    assert.equal(afterStage.stage, 'tải ảnh 1/3');
    assert.notEqual(afterStage.updatedAt, job.createdAt);
    const results = ['Profile: đã gửi yêu cầu, đang xử lý'];
    const done = store.update('job-1', { status: 'success', results });
    assert.equal(done.status, 'success');
    assert.equal(done.stage, 'tải ảnh 1/3', 'stage not passed this time stays as-is');
    assert.equal(JSON.stringify(done.results), JSON.stringify(results));
    assert.equal(store.update('missing-id', { status: 'error' }), null);
  } finally { db.close(); }
});

test('claim only succeeds exactly once on a success job, moving it to posting', () => {
  const db = new Database(':memory:');
  try {
    const store = loadStore(db);
    store.create({ id: 'job-1', url: 'https://example.com/item' });
    assert.equal(store.claim('job-1'), null, 'still running, not claimable yet');
    store.update('job-1', { status: 'success' });
    const claimed = store.claim('job-1');
    assert.equal(claimed.status, 'posting');
    assert.equal(store.claim('job-1'), null, 'second claim on the same job loses');
    assert.equal(store.getById('job-1').status, 'posting');
    assert.equal(store.claim('missing-id'), null);
  } finally { db.close(); }
});

test('a job stuck in "posting" past the stale threshold can be claimed again; a fresh one cannot', () => {
  const db = new Database(':memory:');
  try {
    const store = loadStore(db);
    store.create({ id: 'job-1', url: 'https://example.com/item' });
    store.update('job-1', { status: 'success' });
    assert.ok(store.claim('job-1'), 'first claim succeeds');
    // Still fresh (just claimed) — the tab could legitimately still be posting.
    assert.equal(store.claim('job-1'), null, 'not stale yet, stays locked');
    const sixMinutesAgo = new Date(Date.now() - 6 * 60 * 1000).toISOString();
    db.prepare('UPDATE quick_post_jobs SET updated_at=? WHERE id=?').run(sixMinutesAgo, 'job-1');
    const reclaimed = store.claim('job-1');
    assert.ok(reclaimed, 'abandoned past the stale window can be claimed again');
    assert.equal(reclaimed.status, 'posting');
  } finally { db.close(); }
});

test('list returns jobs newest first and supports filtering by status', () => {
  const db = new Database(':memory:');
  try {
    const store = loadStore(db);
    store.create({ id: 'a', url: 'https://x/1' });
    store.create({ id: 'b', url: 'https://x/2' });
    store.update('a', { status: 'error', error: 'Failed to fetch' });
    const all = store.list();
    assert.deepEqual(all.map(j => j.id), ['b', 'a']);
    const running = store.list({ status: 'running' });
    assert.deepEqual(running.map(j => j.id), ['b']);
    const errored = store.list({ status: 'error' });
    assert.equal(errored[0].error, 'Failed to fetch');
  } finally { db.close(); }
});
