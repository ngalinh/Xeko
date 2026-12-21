const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');

const https = require('node:https');
const dns = require('node:dns');
const { isIP, BlockList } = require('node:net');

const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24],
  ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
]) blocked.addSubnet(address, prefix, 'ipv4');
const globalV6 = new BlockList();
globalV6.addSubnet('2000::', 3, 'ipv6');
for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) {
  blocked.addSubnet(address, prefix, 'ipv6');
}
function isPublicAddress(address) {
  const family = isIP(address);
  return family === 4 ? !blocked.check(address, 'ipv4')
    : family === 6 && globalV6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
}
function validateImageUrl(value) {
  const url = new URL(value);
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (url.protocol !== 'https:' || url.port || url.username || url.password
      || !host.includes('.') && !isIP(host)
      || /(^|\.)(localhost|local|internal|home|lan)\.?$/i.test(host)
      || isIP(host) && !isPublicAddress(host)) {
    throw new Error('Cần URL ảnh HTTPS công khai, không dùng địa chỉ nội bộ hoặc cổng riêng.');
  }
  return url.href;
}

// Validate DNS inside the actual connection lookup: no second resolution/rebinding.
function publicLookup(hostname, options, callback) {
  dns.lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
    if (error) return callback(error);
    if (!addresses.length || addresses.some(item => !isPublicAddress(item.address))) {
      return callback(new Error('Không tải ảnh từ địa chỉ mạng nội bộ hoặc dành riêng.'));
    }
    const candidates = options.family ? addresses.filter(item => item.family === options.family) : addresses;
    if (!candidates.length) return callback(new Error('Không tìm được địa chỉ ảnh phù hợp.'));
    if (options.all) callback(null, candidates);
    else callback(null, candidates[0].address, candidates[0].family);
  });
}
function fetchPublicImage(value, options) {
  return new Promise((resolve, reject) => {
    const request = https.get(validateImageUrl(value), {
      lookup: publicLookup, agent: false, signal: options.signal,
    }, response => {
      // Redirects are deliberately not followed; never connect to an unchecked target.
      resolve({
        ok: response.statusCode >= 200 && response.statusCode < 300,
        headers: { get: name => response.headers[name.toLowerCase()] },
        body: response,
      });
    });
    request.on('error', reject);
  });
}

async function downloadImage(url, destination, fetchFn = fetchPublicImage) {
  const response = await fetchFn(validateImageUrl(url), {
    redirect: 'error', signal: AbortSignal.timeout(30000),
  });
  const type = (response.headers.get('content-type') || '').split(';')[0];
  const ext = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' }[type];
  if (!response.ok || !ext || !response.body) {
    response.body?.destroy?.();
    throw new Error('Không tải được ảnh sản phẩm hợp lệ.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 12 * 1024 * 1024) throw new Error('Ảnh vượt quá giới hạn 12 MB.');
    chunks.push(chunk);
  }
  if (!size) throw new Error('Ảnh sản phẩm rỗng.');
  const file = destination + '.' + ext;
  await fs.writeFile(file, Buffer.concat(chunks));
  return file;
}

async function createProductDraft(input, deps) {
  const title = typeof input.title === 'string' ? input.title.trim().slice(0, 500) : '';
  if (!title) throw new Error('Cần tên sản phẩm để viết nội dung.');
  if (!Array.isArray(input.images) || !input.images.length || input.images.length > 30) {
    throw new Error('Chọn từ 1 đến 30 ảnh sản phẩm.');
  }
  // Nội dung do người dùng tự gõ (có thể nhờ nút AI gợi ý rồi chỉnh sửa) —
  // dùng thẳng làm bài đăng cuối cùng, không gọi AI viết lại ở bước này.
  const body = typeof input.description === 'string' ? input.description.trim() : '';
  if (!body) throw new Error('Nhập nội dung bài đăng trước khi tạo bản nháp.');
  const urls = [...new Set(input.images.map(validateImageUrl))];
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xeko-product-'));
  try {
    const files = [];
    for (const url of urls) files.push(await downloadImage(url, path.join(dir, randomUUID()), deps.fetchFn));
    const images = await deps.persistImages(files);
    if (images.length !== files.length) throw new Error('Chưa lưu đủ ảnh, chưa tạo bản nháp.');
    // Content library is passive: no post queue, profile assignment or schedule.
    const link = typeof input.url === 'string' ? input.url.trim().slice(0, 2000) : '';
    const price = typeof input.price === 'string' ? input.price.trim().slice(0, 300) : '';
    return deps.create({ title, body, images, tags: [], platform: 'all', profiles: [], link, price });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

module.exports = { validateImageUrl, downloadImage, createProductDraft, isPublicAddress, publicLookup };
