const db = require('./db');
const history = require('./deal-history-store');
const jobs = require('./quick-post-job-store');
// Link by job ID only: repeated scans of the same URL are separate activities.
const source = `WITH activity AS (
  SELECT 'job' AS source, id, created_at,
    CASE WHEN status IN ('running','success','posting') THEN 'processing'
         WHEN status IN ('error','post-error') THEN 'error' ELSE 'done' END AS bucket
  FROM quick_post_jobs
  UNION ALL
  SELECT 'history', h.id, h.created_at,
    CASE WHEN json_extract(h.log, '$.status') = 'error' THEN 'error' ELSE 'done' END
  FROM deal_history h WHERE NOT EXISTS (
    SELECT 1 FROM quick_post_jobs j WHERE j.id = json_extract(h.log, '$.quickPostJobId')
  )
)`;
function page({ page = 1, limit = 20, filter = 'all' } = {}) {
  const size = Math.min(100, Math.max(1, Math.floor(Number(limit) || 20)));
  const bucket = ['processing', 'done', 'error'].includes(filter) ? filter : 'all';
  const where = " WHERE (@bucket = 'all' OR bucket = @bucket)";
  const counts = { all: 0, processing: 0, done: 0, error: 0 };
  for (const row of db.prepare(source + ' SELECT bucket, COUNT(*) AS count FROM activity GROUP BY bucket').all()) {
    counts[row.bucket] = row.count; counts.all += row.count;
  }
  const total = counts[bucket];
  const pages = Math.max(1, Math.ceil(total / size));
  const current = Math.min(pages, Math.max(1, Math.floor(Number(page) || 1)));
  const refs = db.prepare(source + ' SELECT * FROM activity' + where +
    " ORDER BY (bucket = 'processing') DESC, created_at DESC, source, id DESC LIMIT @size OFFSET @offset")
    .all({ bucket, size, offset: (current - 1) * size });
  const rows = refs.map(ref => {
    if (ref.source === 'history') {
      const row = history.getById(ref.id);
      return { ...row, activityId: 'history-' + row.id, source: 'history',
        kind: row.log?.action === 'category' ? 'category' : 'product',
        status: row.log?.status === 'error' ? 'error' : 'scanned', error: row.log?.error };
    }
    const job = jobs.getById(ref.id);
    const linked = db.prepare("SELECT id FROM deal_history WHERE json_extract(log, '$.quickPostJobId') = ? ORDER BY id DESC LIMIT 1").get(job.id);
    const record = linked ? history.getById(linked.id) : null;
    return { ...job, title: job.results?.title || job.title || record?.title,
      price: job.results?.price || record?.price || '', activityId: 'job-' + job.id, source: 'job', log: record?.log,
      kind: job.results ? (job.results.category ? 'category' : 'product') :
        (record?.log?.action === 'category' ? 'category' : (job.status === 'running' ? 'unknown' : 'product')) };
  });
  return { rows, total, page: current, pages, counts };
}
module.exports = { page };
