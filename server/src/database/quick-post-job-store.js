const db = require('./db');

db.exec(`
  CREATE TABLE IF NOT EXISTS quick_post_jobs (
    id TEXT PRIMARY KEY,
    url TEXT DEFAULT '',
    website TEXT DEFAULT '',
    title TEXT DEFAULT '',
    status TEXT NOT NULL DEFAULT 'running',
    stage TEXT DEFAULT '',
    targets TEXT DEFAULT NULL,
    results TEXT DEFAULT NULL,
    error TEXT DEFAULT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_quick_post_jobs_created_at ON quick_post_jobs(created_at);
  CREATE INDEX IF NOT EXISTS idx_quick_post_jobs_status ON quick_post_jobs(status);
`);

const insertStmt = db.prepare(`
  INSERT INTO quick_post_jobs (id, url, website, title, status, stage, targets, created_at, updated_at)
  VALUES (@id, @url, @website, @title, @status, @stage, @targets, @createdAt, @createdAt)
`);

// id do caller tự sinh (vd crypto.randomBytes) để trả về client ngay khi tạo
// job, trước khi orchestrator chạy xong — khác deal-history-store dùng
// AUTOINCREMENT vì ở đó chỉ ghi SAU KHI đã có kết quả.
function create({ id, url = '', website = '', title = '', targets = null }) {
  const now = new Date().toISOString();
  insertStmt.run({ id, url, website, title, status: 'running', stage: '', targets: targets == null ? null : JSON.stringify(targets), createdAt: now });
  return getById(id);
}

const getByIdStmt = db.prepare(`SELECT * FROM quick_post_jobs WHERE id=?`);
function getById(id) {
  const row = getByIdStmt.get(id);
  return row ? deserialize(row) : null;
}

// Cập nhật từng phần — orchestrator gọi lại sau mỗi bước (stage) và khi xong
// (status=success/error), nên chỉ field nào truyền vào mới bị ghi đè.
function update(id, { status, stage, results, error } = {}) {
  const current = getByIdStmt.get(id);
  if (!current) return null;
  const now = new Date().toISOString();
  db.prepare(`UPDATE quick_post_jobs SET status=@status, stage=@stage, results=@results, error=@error, updated_at=@updatedAt WHERE id=@id`).run({
    id,
    status: status !== undefined ? status : current.status,
    stage: stage !== undefined ? stage : current.stage,
    results: results !== undefined ? (results == null ? null : JSON.stringify(results)) : current.results,
    error: error !== undefined ? error : current.error,
    updatedAt: now,
  });
  return getById(id);
}

// Chuyển success -> posting một cách NGUYÊN TỬ (chỉ 1 nơi thắng), để tránh
// đăng trùng khi cả tab vừa bấm "Đăng nhanh" (tự đăng ngay lúc xong) lẫn tab
// "Đang chạy" (tự claim khi thấy job xong) cùng để ý thấy job đã xong.
//
// Cũng cho claim lại job đang "posting" nếu đã kẹt quá STALE_POSTING_MS —
// tab đã claim trước đó có thể đã bị đóng/mất mạng giữa chừng (sau claim,
// trước khi kịp gọi /finish), kẹt job mãi mãi nếu không ai được claim lại.
// Ngưỡng 5 phút đủ rộng so với thời gian đăng thực tế (vài giây tới vài
// chục giây) để không tranh giành với 1 lượt đăng đang chạy thật.
const STALE_POSTING_MS = 5 * 60 * 1000;
function claim(id) {
  const now = new Date().toISOString();
  const staleBefore = new Date(Date.now() - STALE_POSTING_MS).toISOString();
  const info = db.prepare(`
    UPDATE quick_post_jobs SET status='posting', updated_at=@updatedAt
    WHERE id=@id AND (status='success' OR (status='posting' AND updated_at<=@staleBefore))
  `).run({ id, updatedAt: now, staleBefore });
  return info.changes > 0 ? getById(id) : null;
}

function list({ limit = 50, status = null } = {}) {
  const lim = Math.min(Math.max(Number(limit) || 50, 1), 200);
  const rows = status
    ? db.prepare(`SELECT * FROM quick_post_jobs WHERE status=? ORDER BY created_at DESC, id DESC LIMIT ?`).all(status, Math.floor(lim))
    : db.prepare(`SELECT * FROM quick_post_jobs ORDER BY created_at DESC, id DESC LIMIT ?`).all(Math.floor(lim));
  return rows.map(deserialize);
}

function deserialize(row) {
  return {
    id: row.id, url: row.url, website: row.website, title: row.title,
    status: row.status, stage: row.stage,
    targets: row.targets ? JSON.parse(row.targets) : null,
    results: row.results ? JSON.parse(row.results) : null,
    error: row.error,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
}

module.exports = { create, update, getById, list, claim };
