const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const read = name => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');

function extractHandlers(source) {
  const startMarker = "app.post('/api/quick-post-start', ";
  const start = source.indexOf(startMarker) + startMarker.length;
  const startEnd = source.indexOf('\n});\n', start) + '\n}'.length;
  const jobsMarker = "app.get('/api/quick-post-jobs', ";
  const jobsStart = source.indexOf(jobsMarker, startEnd) + jobsMarker.length;
  const jobsEnd = source.indexOf('\n});\n', jobsStart) + '\n}'.length;
  return { startHandler: source.slice(start, startEnd), jobsHandler: source.slice(jobsStart, jobsEnd) };
}

function makeContext(overrides = {}) {
  const created = [];
  const scanCalls = [];
  const logs = [];
  const context = {
    URL,
    crypto: { randomBytes: () => ({ toString: () => overrides.jobId || 'job-abc' }) },
    quickPostJobStore: {
      create: args => { created.push(args); return { id: args.id, ...args }; },
      list: args => (overrides.listResult ? overrides.listResult(args) : []),
    },
    runQuickPostScan: (jobId, params) => { scanCalls.push({ jobId, params }); return overrides.scanResult || Promise.resolve(); },
    logger: { error: (...args) => logs.push(args) },
  };
  vm.createContext(context);
  return { context, created, scanCalls, logs };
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
