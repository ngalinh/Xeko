const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');

function extractAfter(source, marker, from) {
  const start = source.indexOf(marker, from) + marker.length;
  const end = source.indexOf('\n});\n', start) + '\n}'.length;
  return { source: source.slice(start, end), end };
}

function extractHandlers(source) {
  const start = extractAfter(source, "app.post('/api/quick-post-start', ", 0);
  const jobs = extractAfter(source, "app.get('/api/quick-post-jobs', ", start.end);
  const jobById = extractAfter(source, "app.get('/api/quick-post-jobs/:id', ", jobs.end);
  const claim = extractAfter(source, "app.post('/api/quick-post-jobs/:id/claim', ", jobById.end);
  const finish = extractAfter(source, "app.post('/api/quick-post-jobs/:id/finish', ", claim.end);
  return { startHandler: start.source, jobsHandler: jobs.source, jobByIdHandler: jobById.source, claimHandler: claim.source, finishHandler: finish.source };
}

function makeContext(overrides = {}) {
  const created = [];
  const scanCalls = [];
  const logs = [];
  const updateCalls = [];
  const context = {
    URL,
    crypto: { randomBytes: () => ({ toString: () => overrides.jobId || 'job-abc' }) },
    quickPostJobStore: {
      create: args => { created.push(args); return { id: args.id, ...args }; },
      list: args => (overrides.listResult ? overrides.listResult(args) : []),
      getById: id => (overrides.getByIdResult ? overrides.getByIdResult(id) : null),
      claim: id => (overrides.claimResult ? overrides.claimResult(id) : null),
      update: (id, fields) => { updateCalls.push({ id, fields }); },
    },
    runQuickPostScan: (jobId, params) => { scanCalls.push({ jobId, params }); return overrides.scanResult || Promise.resolve(); },
    logger: { error: (...args) => logs.push(args) },
  };
  vm.createContext(context);
  return { context, created, scanCalls, logs, updateCalls };
}

function runHandler(handlerSource, context, req) {
  const fn = vm.runInContext('(' + handlerSource + ')', context);
  const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(data) { this.data = data; return this; } };
  const result = fn(req, res);
  return { res, result };
}

test('POST /api/quick-post-start validates the URL, creates a running job row and kicks off the scan without waiting for it', () => {
  const source = read('server/index.js');
  const { startHandler } = extractHandlers(source);
  const { context, created, scanCalls } = makeContext({ jobId: 'job-xyz' });

  const { res: missing } = runHandler(startHandler, context, { body: {} });
  assert.equal(missing.statusCode, 400);
  assert.match(missing.data.error, /Thiếu link/);
  assert.equal(created.length, 0);

  const { res: badUrl } = runHandler(startHandler, context, { body: { url: 'not a url' } });
  assert.equal(badUrl.statusCode, 400);
  assert.match(badUrl.data.error, /không hợp lệ/);

  const { res: ok } = runHandler(startHandler, context, {
    body: { url: 'https://www.macys.com/shop/sale/beauty?id=1', engine: 'chrome', allColors: true, style: 'long' },
  });
  assert.equal(ok.data.jobId, 'job-xyz');
  assert.equal(created.length, 1);
  assert.equal(created[0].id, 'job-xyz');
  assert.equal(created[0].url, 'https://www.macys.com/shop/sale/beauty?id=1');
  assert.equal(created[0].website, 'www.macys.com');
  assert.equal(scanCalls.length, 1);
  assert.equal(scanCalls[0].jobId, 'job-xyz');
  assert.equal(JSON.stringify(scanCalls[0].params), JSON.stringify({ url: 'https://www.macys.com/shop/sale/beauty?id=1', engine: 'chrome', proxy: undefined, allColors: true, style: 'long' }));
});

test('POST /api/quick-post-start defaults engine/style and reports an unawaited scan failure via logger instead of crashing the request', async () => {
  const source = read('server/index.js');
  const { startHandler } = extractHandlers(source);
  const { context, scanCalls, logs } = makeContext({ jobId: 'job-1', scanResult: Promise.reject(new Error('boom')) });
  const { res } = runHandler(startHandler, context, { body: { url: 'https://shop.example/p' } });
  assert.equal(res.data.jobId, 'job-1');
  assert.equal(JSON.stringify(scanCalls[0].params), JSON.stringify({ url: 'https://shop.example/p', engine: 'firefox', proxy: undefined, allColors: false, style: 'short' }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(logs.length, 1);
  assert.match(logs[0][0], /boom/);
});

test('GET /api/quick-post-jobs forwards limit/status query params to the store', () => {
  const source = read('server/index.js');
  const { jobsHandler } = extractHandlers(source);
  let captured = null;
  const { context } = makeContext({ listResult: args => { captured = args; return [{ id: 'a' }]; } });
  const { res } = runHandler(jobsHandler, context, { query: { limit: '10', status: 'running' } });
  assert.equal(JSON.stringify(captured), JSON.stringify({ limit: '10', status: 'running' }));
  assert.equal(JSON.stringify(res.data), JSON.stringify([{ id: 'a' }]));

  const { res: noStatus } = runHandler(jobsHandler, context, { query: {} });
  assert.equal(captured.status, undefined);
  void noStatus;
});

test('POST /api/quick-post-start forwards client-resolved targets/profileName onto the job row for later posting', () => {
  const source = read('server/index.js');
  const { startHandler } = extractHandlers(source);
  const { context, created } = makeContext({ jobId: 'job-1' });
  const targets = [{ label: 'Profile', path: '/api/post', fields: { target: 'personal', profile: 'chosen' } }];
  runHandler(startHandler, context, { body: { url: 'https://shop.example/p', targets, profileName: 'Chosen Name' } });
  assert.equal(JSON.stringify(created[0].targets), JSON.stringify({ profileName: 'Chosen Name', list: targets }));
});

test('POST /api/quick-post-start stores null targets when the client sends none', () => {
  const source = read('server/index.js');
  const { startHandler } = extractHandlers(source);
  const { context, created } = makeContext({ jobId: 'job-1' });
  runHandler(startHandler, context, { body: { url: 'https://shop.example/p' } });
  assert.equal(created[0].targets, null);
});

test('GET /api/quick-post-jobs/:id returns the job or 404 when missing', () => {
  const source = read('server/index.js');
  const { jobByIdHandler } = extractHandlers(source);
  const { context } = makeContext({ getByIdResult: id => (id === 'job-1' ? { id: 'job-1', status: 'success' } : null) });

  const { res: found } = runHandler(jobByIdHandler, context, { params: { id: 'job-1' } });
  assert.equal(found.data.status, 'success');

  const { res: missing } = runHandler(jobByIdHandler, context, { params: { id: 'nope' } });
  assert.equal(missing.statusCode, 404);
});

test('POST /api/quick-post-jobs/:id/claim returns ok with the job when claimed, 409 when not claimable', () => {
  const source = read('server/index.js');
  const { claimHandler } = extractHandlers(source);
  const { context } = makeContext({ claimResult: id => (id === 'job-1' ? { id: 'job-1', status: 'posting' } : null) });

  const { res: ok } = runHandler(claimHandler, context, { params: { id: 'job-1' } });
  assert.equal(ok.data.ok, true);
  assert.equal(ok.data.job.status, 'posting');

  const { res: conflict } = runHandler(claimHandler, context, { params: { id: 'job-2' } });
  assert.equal(conflict.statusCode, 409);
  assert.equal(conflict.data.ok, false);
});

test('POST /api/quick-post-jobs/:id/finish marks a successful post as posted, keeping the scan results and adding the outcome', () => {
  const source = read('server/index.js');
  const { finishHandler } = extractHandlers(source);
  const scanResults = { title: 'Áo khoác', message: 'Caption', images: ['/api/image/a.jpg'], category: null };
  const { context, updateCalls } = makeContext({ getByIdResult: id => (id === 'job-1' ? { id: 'job-1', results: scanResults } : null) });
  const { res } = runHandler(finishHandler, context, { params: { id: 'job-1' }, body: { ok: true, outcome: ['Profile: đã gửi yêu cầu'] } });
  assert.equal(res.data.ok, true);
  assert.equal(updateCalls.length, 1);
  assert.equal(updateCalls[0].fields.status, 'posted');
  assert.equal(updateCalls[0].fields.error, null);
  const { postedAt, ...results } = updateCalls[0].fields.results;
  assert.equal(JSON.stringify(results), JSON.stringify({ ...scanResults, postOutcome: ['Profile: đã gửi yêu cầu'] }));
  assert.ok(!Number.isNaN(Date.parse(postedAt)), 'records when the post went out');
});

test('POST /api/quick-post-jobs/:id/finish marks a failed post as post-error with the error message, and 404s on a missing job', () => {
  const source = read('server/index.js');
  const { finishHandler } = extractHandlers(source);
  const { context, updateCalls } = makeContext({ getByIdResult: id => (id === 'job-1' ? { id: 'job-1', results: { title: 'X' } } : null) });
  runHandler(finishHandler, context, { params: { id: 'job-1' }, body: { ok: false, error: 'Server không xác nhận yêu cầu' } });
  assert.equal(updateCalls[0].fields.status, 'post-error');
  assert.equal(updateCalls[0].fields.error, 'Server không xác nhận yêu cầu');

  const { res: missing } = runHandler(finishHandler, context, { params: { id: 'nope' }, body: { ok: true } });
  assert.equal(missing.statusCode, 404);
});

test('POST /api/quick-post-start only forwards known price modes', () => {
  const { startHandler } = extractHandlers(read('server/index.js'));
  const { context, scanCalls } = makeContext();
  for (const priceMode of ['exact', 'masked', 'bogus', undefined]) runHandler(startHandler, context, { body: { url: 'https://a.example/p', priceMode } });
  assert.equal(JSON.stringify(scanCalls.map(c => c.params.priceMode || null)), JSON.stringify(['exact', 'masked', null, null]));
});

test('POST /api/quick-post-start chuyển Brand + Loại khách để tra tỷ giá, bỏ giá trị lạ', () => {
  const { startHandler } = extractHandlers(read('server/index.js'));
  const { context, scanCalls } = makeContext();
  for (const extra of [{ rateGroup: 'retail', rateBrand: ' checkout ' }, { rateGroup: 'bogus', rateBrand: {} }, {}]) runHandler(startHandler, context, { body: { url: 'https://a.example/p', ...extra } });
  assert.equal(JSON.stringify(scanCalls.map(c => [c.params.rateGroup || null, c.params.rateBrand || null])), JSON.stringify([['retail', 'checkout'], [null, null], [null, null]]));
});

test('POST /api/quick-post-start: "Tùy chỉnh" chưa có giọng văn thì báo lỗi ngay, có rồi thì chạy', () => {
  const { startHandler } = extractHandlers(read('server/index.js'));
  const body = { url: 'https://shop.example/p', style: 'custom' };
  let guides = JSON.stringify({ 'short|': 'mẫu ngắn' });
  const { context, created, scanCalls } = makeContext();
  context.settingsStore = { get: (key, fallback) => key === 'ai_content_guides' ? guides : fallback };
  const { res } = runHandler(startHandler, context, { body });
  assert.equal(res.statusCode, 400);
  assert.match(res.data.error, /Giọng văn AI/);
  assert.equal(created.length, 0);
  guides = JSON.stringify({ '': 'Xưng mình' });
  runHandler(startHandler, context, { body });
  assert.equal(scanCalls[0].params.style, 'custom');
});
