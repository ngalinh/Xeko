// Amazon (và nhiều site khác) trộn ảnh chụp thật sản phẩm với banner quảng
// cáo/icon/ảnh trống ngay trong CÙNG gallery — không có selector/attribute
// nào phân biệt được 2 loại này, phải nhờ AI nhìn ảnh để phân loại. Fail-open
// triệt để: bất kỳ lỗi/timeout nào cũng trả về indices=[] (không loại ảnh
// nào) chứ không được chặn việc lấy deal — `status` chỉ để chẩn đoán, không
// ảnh hưởng ảnh nào bị loại.
const logger = require('../utils/logger');

const GEMINI_API_URL = 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent';
const MAX_IMAGES = 40;
const FETCH_TIMEOUT_MS = 8000;
const CALL_TIMEOUT_MS = 20000;

async function urlToInlinePart(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    const type = (res.headers.get('content-type') || '').split(';')[0].trim();
    if (!type.startsWith('image/')) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (!buf.length) return null;
    return { inline_data: { mime_type: type, data: buf.toString('base64') } };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function buildPrompt(productName, count) {
  const focus = productName ? ` của sản phẩm "${productName}"` : '';
  return `Đây là ${count} ảnh đánh số thứ tự từ 1, lấy từ gallery ảnh trên trang bán sản phẩm${focus}.
GIỮ LẠI: ảnh chụp thật sản phẩm (mọi góc độ, có người đang dùng, có chữ chú thích ngắn cạnh sản phẩm thật, ảnh so sánh kích thước giữa các phiên bản CÙNG sản phẩm).
CẦN LOẠI: banner/slide quảng cáo gần như toàn chữ, icon/biểu tượng (vd icon mũi tên 360°), ảnh trắng/trống không có nội dung, bảng thông số dạng đồ hoạ, ảnh so sánh với một sản phẩm KHÁC hẳn.
Chỉ trả về JSON thuần — một mảng số thứ tự (bắt đầu từ 1) của các ảnh CẦN LOẠI, không kèm giải thích. Không có ảnh nào cần loại thì trả về [].`;
}

// `status` là chuỗi ngắn để CHẨN ĐOÁN khi không thấy ảnh nào bị loại dù đáng
// lẽ phải có — không tự đọc được log server trực tiếp nên để nhân viên đọc
// dòng này trên UI (product-deal.js) và báo lại là cách duy nhất biết được
// bước này có thực sự chạy/lỗi ở đâu.
async function findIrrelevantImages(imageUrls, productName = '') {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return { indices: [], status: 'no-api-key' };
  if (!Array.isArray(imageUrls) || !imageUrls.length) return { indices: [], status: 'no-images' };
  const urls = imageUrls.slice(0, MAX_IMAGES);
  const fetched = await Promise.all(urls.map(u => urlToInlinePart(u, FETCH_TIMEOUT_MS)));
  const loadedCount = fetched.filter(Boolean).length;
  const parts = [{ text: buildPrompt(productName, urls.length) }];
  fetched.forEach((part, i) => {
    parts.push({ text: `Ảnh ${i + 1}:` });
    parts.push(part || { text: '(ảnh này không tải được — bỏ qua, đừng đưa vào danh sách loại)' });
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CALL_TIMEOUT_MS);
  try {
    const res = await fetch(`${GEMINI_API_URL}?key=${apiKey}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [{ parts }],
        generationConfig: { temperature: 0, maxOutputTokens: 1024 },
      }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      logger.warn(`[product-image-filter] Gemini HTTP ${res.status}: ${body.slice(0, 300)}`);
      return { indices: [], status: `http-${res.status}` };
    }
    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const finishReason = data?.candidates?.[0]?.finishReason || '';
    const match = text.match(/\[[\s\S]*\]/);
    if (!match) {
      logger.warn(`[product-image-filter] không tìm thấy mảng JSON trong phản hồi (finishReason=${finishReason}, loadedCount=${loadedCount}/${urls.length}): ${text.slice(0, 300)}`);
      return { indices: [], status: `no-json-array(finish=${finishReason || 'unknown'})` };
    }
    let nums;
    try { nums = JSON.parse(match[0]); } catch (e) {
      logger.warn(`[product-image-filter] JSON.parse lỗi: ${e.message} — raw: ${match[0].slice(0, 300)}`);
      return { indices: [], status: 'json-parse-failed' };
    }
    if (!Array.isArray(nums)) return { indices: [], status: 'not-an-array' };
    const indices = [...new Set(
      nums.map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= urls.length).map(n => n - 1)
    )];
    return { indices, status: `ok(loaded=${loadedCount}/${urls.length})` };
  } catch (e) {
    logger.warn(`[product-image-filter] lỗi gọi Gemini: ${e.message}`);
    return { indices: [], status: `error: ${e.message}`.slice(0, 120) };
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { findIrrelevantImages };
