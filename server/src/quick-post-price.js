// Chuỗi giá VNĐ chèn vào bài "Đăng nhanh". Cùng cách tính/định dạng với màn
// Lấy deal (vndAmount + groupVndDigits trong product-deal.js).

// Giá do product-price.js trả về: "Sale $39.75 Orig. $79.50 50% off" hoặc "$39.75".
function parseSaleUsd(price) {
  const match = String(price || '').trim().match(/^(?:sale\s*)?(?:US\s*)?\$\s*(\d[\d,]*(?:\.\d+)?)/i);
  const amount = match ? parseFloat(match[1].replace(/,/g, '')) : NaN;
  return amount > 0 ? amount : null;
}

// masked: giữ nhóm đầu + cuối, che nhóm giữa ("4.xxx.000"). Dưới 1 triệu chỉ có
// 2 nhóm, không có nhóm giữa để che nên giữ nguyên số.
function formatVnd(amount, masked) {
  const groups = String(amount).replace(/\B(?=(\d{3})+$)/g, '.').split('.');
  if (masked && groups.length >= 3) groups.fill('xxx', 1, -1);
  return groups.join('.') + 'đ';
}

module.exports = { parseSaleUsd, formatVnd };
