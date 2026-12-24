// Chuỗi giá VNĐ chèn vào bài "Đăng nhanh". Cùng cách tính/định dạng với màn
// Lấy deal (vndAmount + groupVndDigits trong product-deal.js).

// Giá do product-price.js trả về: "Sale $39.75 Orig. $79.50 50% off" hoặc "$39.75".
function parseSaleUsd(price) {
  const match = String(price || '').trim().match(/^(?:sale\s*)?(?:US\s*)?\$\s*(\d[\d,]*(?:\.\d+)?)/i);
  const amount = match ? parseFloat(match[1].replace(/,/g, '')) : NaN;
  return amount > 0 ? amount : null;
}

// masked: giữ nhóm đầu, che nhóm giữa thành "xxx", bỏ hẳn nhóm cuối (luôn là
// "000" do quy đổi làm tròn nghìn) và không ghi "đ" — kiểu giá "4.xxx" hay
// dùng khi bán hàng để gây tò mò. Dưới 1 triệu chỉ có 2 nhóm, không có nhóm
// giữa để che — che bớt số trong nhóm đầu (giữ lại chữ số đầu) thay. Cùng quy
// ước với groupVndDigits trong product-deal.js.
function formatVnd(amount, masked) {
  const groups = String(amount).replace(/\B(?=(\d{3})+$)/g, '.').split('.');
  if (!masked) return groups.join('.') + 'đ';
  if (groups.length >= 3) return groups.slice(0, -1).map((g, i) => (i === 0 ? g : 'xxx')).join('.');
  if (groups.length === 2) return groups[0][0] + 'x'.repeat(groups[0].length - 1);
  return groups.join('.') + 'đ';
}

module.exports = { parseSaleUsd, formatVnd };
