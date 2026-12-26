// Tra tỷ giá từ Basso Partner API (GET /partner/getWebsiteOrders, GET /partner/getCountryRates)
// để tự fill ô "Tỷ giá" khi lấy deal — xem docs/... (API Đối tác Basso).
const logger = require('./utils/logger');

const BASE_URL = (process.env.BASSO_PARTNER_API_BASE_URL || '').replace(/\/+$/, '');
const API_KEY = process.env.BASSO_PARTNER_API_KEY || '';
const EMAIL = process.env.BASSO_PARTNER_EMAIL || '';
const PASSWORD = process.env.BASSO_PARTNER_PASSWORD || '';
// Website_orders trả tỷ giá theo nhiều nhóm khách (CTV, Sỉ nhỏ, Sỉ vừa, Sỉ to...)
// — mặc định Xeko lấy đúng nhóm theo TÊN này (so khớp không phân biệt hoa/thường).
const normalizeGroup = value => String(value || '').normalize('NFC').trim().toLowerCase();
const CUSTOMER_GROUP_NAME = normalizeGroup(process.env.BASSO_PARTNER_CUSTOMER_GROUP_NAME || 'CTV');
// Tên nhóm khách lẻ — có thể khai nhiều tên, cách nhau bằng dấu phẩy.
const RETAIL_GROUP_NAMES = (process.env.BASSO_PARTNER_RETAIL_GROUP_NAME || 'Khách lẻ,Lẻ').split(',').map(normalizeGroup).filter(Boolean);
// Brand dùng khi fallback tỷ giá quốc gia Mỹ (website không có tỷ giá riêng).
const BRAND = process.env.BASSO_PARTNER_BRAND || 'shipus';
const US_COUNTRY_ID = 1;

const WEBSITE_ORDERS_TTL_MS = 10 * 60 * 1000;
const COUNTRY_RATE_TTL_MS = 10 * 60 * 1000;
const TOKEN_REFRESH_BUFFER_MS = 60 * 1000;

let tokenCache = null; // { accessToken, expiresAt }
let websiteOrdersCache = null; // { data, fetchedAt }
const countryRatesCache = new Map(); // countryId -> { data, fetchedAt } (response thô getCountryRates)

function configured() {
  return !!(BASE_URL && API_KEY && EMAIL && PASSWORD);
}

async function getFetch() {
  if (typeof fetch !== 'undefined') return fetch;
  const { default: nodeFetch } = await import('node-fetch');
  return nodeFetch;
}

async function login(fetchFn) {
  const res = await fetchFn(`${BASE_URL}/partner/login`, {
    method: 'POST',
    headers: { 'X-Partner-Api-Key': API_KEY, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email: EMAIL, pass: PASSWORD }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success || !data.data?.access_token) {
    throw new Error(data.message || `Login Basso Partner API thất bại (HTTP ${res.status})`);
  }
  tokenCache = { accessToken: data.data.access_token, expiresAt: (data.data.expires_at || 0) * 1000 };
  return tokenCache.accessToken;
}

async function getAccessToken(fetchFn) {
  if (tokenCache && tokenCache.expiresAt - TOKEN_REFRESH_BUFFER_MS > Date.now()) return tokenCache.accessToken;
  return login(fetchFn);
}

async function partnerGet(pathAndQuery) {
  const fetchFn = await getFetch();
  const token = await getAccessToken(fetchFn);
  const res = await fetchFn(`${BASE_URL}${pathAndQuery}`, {
    headers: { 'X-Partner-Api-Key': API_KEY, Authorization: `Bearer ${token}` },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) throw new Error(data.message || `Basso Partner API lỗi (HTTP ${res.status})`);
  return data.data;
}

function normalizeHostname(value) {
  if (!value) return '';
  return String(value).trim().toLowerCase()
    .replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
}

async function fetchWebsiteOrders() {
  if (websiteOrdersCache && Date.now() - websiteOrdersCache.fetchedAt < WEBSITE_ORDERS_TTL_MS) {
    return websiteOrdersCache.data;
  }
  const data = await partnerGet('/partner/getWebsiteOrders?include_rates=1');
  websiteOrdersCache = { data: data?.website_orders || [], fetchedAt: Date.now() };
  return websiteOrdersCache.data;
}

async function fetchCountryRates(countryId) {
  const cached = countryRatesCache.get(countryId);
  if (cached && Date.now() - cached.fetchedAt < COUNTRY_RATE_TTL_MS) return cached.data;
  const data = await partnerGet(`/partner/getCountryRates?country_id=${countryId}`);
  countryRatesCache.set(countryId, { data, fetchedAt: Date.now() });
  return data;
}

async function fetchCountryBrandRate(countryId, brand) {
  const data = await fetchCountryRates(countryId);
  let rate = data?.country?.customer_rate ?? null;
  const match = Array.isArray(data?.rates) ? data.rates.find(r => r.brand === brand) : null;
  if (match) rate = match.rate;
  return rate;
}

// Danh sách brand có tỷ giá riêng cho quốc gia (hiện chỉ Mỹ có rate_detail_by = "brand")
// — để giao diện cho chọn brand kế bên "Loại khách".
async function getCountryBrandOptions(countryId = US_COUNTRY_ID) {
  if (!configured()) return [];
  try {
    const data = await fetchCountryRates(countryId);
    if (!Array.isArray(data?.rates)) return [];
    return data.rates.map(r => ({ brand: r.brand, name: r.brand_name || r.brand })).filter(o => o.brand);
  } catch (e) {
    logger.warn(`[basso-partner-api] Không lấy được danh sách brand quốc gia ${countryId}: ${e.message}`);
    return [];
  }
}

function pickWebsiteRate(entry, group) {
  if (!Array.isArray(entry.rates) || !entry.rates.length) return null;
  if (group === 'retail') {
    // Không lấy đại nhóm khác: báo nhầm tỷ giá CTV/sỉ cho khách lẻ là sai giá.
    return entry.rates.find(r => RETAIL_GROUP_NAMES.includes(normalizeGroup(r.customer_group_name)))?.rate ?? null;
  }
  const match = entry.rates.find(r => normalizeGroup(r.customer_group_name) === CUSTOMER_GROUP_NAME);
  return (match || entry.rates[0]).rate;
}

// Trả { rate, source: 'website'|'country', label } hoặc null nếu chưa cấu hình / không tra được.
// group: 'ctv' (mặc định) | 'retail'. brand: chỉ dùng cho fallback tỷ giá quốc gia (Mỹ phân theo
// brand) — mặc định lấy theo BASSO_PARTNER_BRAND, giao diện có thể chọn brand khác.
// Website có bảng tỷ giá nhưng thiếu nhóm khách lẻ → fallback tỷ giá quốc gia (Mỹ) giống trường
// hợp web chưa có bảng tỷ giá, thay vì bắt nhập tay.
async function getExchangeRateForWebsite(urlOrHostname, group = 'ctv', brand = BRAND) {
  if (!configured()) return null;
  const hostname = normalizeHostname(urlOrHostname);
  if (!hostname) return null;
  try {
    const websiteOrders = await fetchWebsiteOrders();
    const entry = websiteOrders.find(w => normalizeHostname(w.domain) === hostname);
    if (entry) {
      const rate = pickWebsiteRate(entry, group);
      if (rate) return { rate, source: 'website', label: entry.name };
      if (group === 'retail' && entry.rates?.length) {
        const availableGroups = entry.rates.map(r => r.customer_group_name).filter(Boolean);
        logger.warn(`[basso-partner-api] "${hostname}" không có nhóm khách lẻ (có: ${availableGroups.join(', ')}), dùng tỷ giá Mỹ mặc định`);
      }
    }
    const countryRate = await fetchCountryBrandRate(US_COUNTRY_ID, brand);
    if (countryRate) return { rate: countryRate, source: 'country', label: 'Mỹ' };
    return null;
  } catch (e) {
    logger.warn(`[basso-partner-api] Không lấy được tỷ giá cho "${hostname}": ${e.message}`);
    return null;
  }
}

module.exports = { DEFAULT_BRAND: BRAND, getExchangeRateForWebsite, getCountryBrandOptions, configured };
