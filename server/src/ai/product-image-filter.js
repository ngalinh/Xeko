// Amazon (và nhiều site khác) trộn ảnh chụp thật sản phẩm với banner quảng
// cáo/icon/ảnh trống ngay trong CÙNG gallery — không có selector/attribute
// nào phân biệt được 2 loại này, phải nhờ AI nhìn ảnh để phân loại. Fail-open
// triệt để: bất kỳ lỗi/timeout nào cũng trả về [] (không loại ảnh nào) chứ
// không được chặn việc lấy deal.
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

async function findIrrelevantImages(imageUrls, productName = '') {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || !Array.isArray(imageUrls) || !imageUrls.length) return [];
  const urls = imageUrls.slice(0, MAX_IMAGES);
  const fetched = await Promise.all(urls.map(u => urlToInlinePart(u, FETCH_TIMEOUT_MS)));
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
    if (!res.ok) return [];
    const data = await res.json();
    const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
    const match = text.match(/\[[\s\S]*\]/);
    if (!match) return [];
    const nums = JSON.parse(match[0]);
    if (!Array.isArray(nums)) return [];
    return [...new Set(
      nums.map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= urls.length).map(n => n - 1)
    )];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { findIrrelevantImages };
