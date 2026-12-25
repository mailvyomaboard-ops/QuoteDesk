'use strict';

const { VALID_COMPANIES, VALID_ROLES, VALID_STATUSES } = require('./config');

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SAFE_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;
const EMAIL_RE = /^[^\s@]{1,64}@[^\s@]{1,255}\.[^\s@]{2,63}$/;
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z)?$/;
const RASTER_DATA_URI_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
const MAX_IMAGE_URI_LEN = 600 * 1024; // ~450 KB raw image after base64 overhead.
const MAX_DEPTH = 10;
const MAX_ARRAY_LEN = 1000;
const MAX_OBJECT_KEYS = 2000;
const MAX_MONEY = 1e12;

/**
 * Strips ASCII control characters (except \n, \r, \t when multiline=true) and caps length.
 * Time Complexity: O(L). Space Complexity: O(L).
 */
function cleanString(value, maxLen = 500, multiline = false) {
  if (value === null || value === undefined) return '';
  let s = String(value);
  if (multiline) {
    s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  } else {
    s = s.replace(/[\u0000-\u001F\u007F]/g, ' ');
  }
  s = s.trim();
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

/**
 * Clamps numeric values safely, eliminating NaN, Infinity, and out-of-range inputs.
 * Time Complexity: O(1). Space Complexity: O(1).
 */
function clampNum(value, min = 0, max = MAX_MONEY, fallback = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

/**
 * Validates raster image data URIs and safe relative/HTTPS paths.
 * Explicitly blocks SVG data URIs (stored XSS vector), javascript:, vbscript:, data:text/html.
 * Time Complexity: O(L). Space Complexity: O(1).
 */
function sanitizeImageUri(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  if (s.length > MAX_IMAGE_URI_LEN) return '';
  if (RASTER_DATA_URI_RE.test(s)) return s;
  if (/^https?:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        return u.href.slice(0, 1024);
      }
    } catch {
      return '';
    }
  }
  if (s.startsWith('/') && !s.startsWith('//') && !/[<>"'\s]/.test(s)) {
    return s.slice(0, 512);
  }
  return '';
}

/**
 * Deeply strips prototype-pollution keys and enforces nesting/size budgets.
 * Throws a 400 error object if attacker sends a JSON bomb.
 * Time Complexity: O(N) where N is total nodes visited (bounded by budget).
 * Space Complexity: O(N).
 */
function sanitizeDeep(value, state = { depth: 0, keys: 0 }) {
  if (state.depth > MAX_DEPTH) {
    const err = new Error('Payload exceeds maximum allowed nesting depth');
    err.statusCode = 400;
    throw err;
  }
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === 'string') {
    return value.length > MAX_IMAGE_URI_LEN ? value.slice(0, MAX_IMAGE_URI_LEN) : value;
  }
  if (t === 'number') {
    return Number.isFinite(value) ? value : 0;
  }
  if (t === 'boolean') return value;
  if (t !== 'object') return undefined;

  if (Array.isArray(value)) {
    if (value.length > MAX_ARRAY_LEN) {
      const err = new Error(`Array exceeds maximum allowed length (${MAX_ARRAY_LEN})`);
      err.statusCode = 400;
      throw err;
    }
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i++) {
      out[i] = sanitizeDeep(value[i], { depth: state.depth + 1, keys: state.keys });
    }
    return out;
  }

  const out = {};
  for (const k of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(k)) continue;
    state.keys += 1;
    if (state.keys > MAX_OBJECT_KEYS) {
      const err = new Error(`Payload exceeds maximum allowed property count (${MAX_OBJECT_KEYS})`);
      err.statusCode = 400;
      throw err;
    }
    const cleaned = sanitizeDeep(value[k], { depth: state.depth + 1, keys: state.keys });
    if (cleaned !== undefined) {
      out[k] = cleaned;
    }
  }
  return out;
}

/**
 * Validates record ID format to prevent path traversal, SQL/log quirks, and control chars.
 * Time Complexity: O(L). Space Complexity: O(1).
 */
function isSafeId(id) {
  return (
    typeof id === 'string' &&
    SAFE_ID_RE.test(id) &&
    id !== '.' &&
    id !== '..' &&
    !id.includes('..')
  );
}

/**
 * Validates and normalizes an email address.
 * Time Complexity: O(L). Space Complexity: O(L).
 */
function validateEmail(raw) {
  const email = cleanString(raw, 254).toLowerCase();
  if (!email || !EMAIL_RE.test(email)) return null;
  return email;
}

/**
 * Validates password strength policy (10-128 chars; >=2 char classes OR >=14 char passphrase).
 * Time Complexity: O(L). Space Complexity: O(1).
 */
function validatePassword(raw) {
  const pw = typeof raw === 'string' ? raw : '';
  if (pw.length < 10) {
    return { ok: false, error: 'Password must be at least 10 characters long.' };
  }
  if (pw.length > 128) {
    return { ok: false, error: 'Password must not exceed 128 characters.' };
  }
  if (pw.length < 14) {
    let classes = 0;
    if (/[a-z]/.test(pw)) classes += 1;
    if (/[A-Z]/.test(pw)) classes += 1;
    if (/\d/.test(pw)) classes += 1;
    if (/[^a-zA-Z0-9]/.test(pw)) classes += 1;
    if (classes < 2) {
      return {
        ok: false,
        error: 'Password under 14 chars must mix at least 2 of: lowercase, uppercase, digits, symbols.'
      };
    }
  }
  return { ok: true, value: pw };
}

/**
 * Validates role and company assignment list for user management.
 * Time Complexity: O(C). Space Complexity: O(C).
 */
function validateRoleAndCompanies(role, companies) {
  const cleanRole = cleanString(role, 20).toLowerCase();
  if (!VALID_ROLES.has(cleanRole)) {
    return { ok: false, error: 'Role must be one of: owner, admin, editor, viewer.' };
  }
  if (!Array.isArray(companies) || companies.length === 0) {
    return { ok: false, error: 'At least one valid company must be assigned.' };
  }
  const uniq = [...new Set(companies.filter((c) => VALID_COMPANIES.has(String(c))))];
  if (!uniq.length) {
    return { ok: false, error: 'At least one valid company must be assigned.' };
  }
  return { ok: true, role: cleanRole, companies: uniq };
}

/**
 * Authoritative server-side quotation recalculation.
 * Mirrors public/app.js calc() + quoteTotals() so tampered client totals are never trusted.
 * Time Complexity: O(I) where I is line item count. Space Complexity: O(I).
 */
function sanitizeAndRecalcQuote(raw, company, id) {
  const src = sanitizeDeep(raw);
  if (!src || typeof src !== 'object' || Array.isArray(src)) {
    throw Object.assign(new Error('Quotation must be a JSON object'), { statusCode: 400 });
  }

  const rawItems = Array.isArray(src.items) ? src.items : [];
  if (rawItems.length > 250) {
    throw Object.assign(new Error('Quotation cannot exceed 250 line items'), { statusCode: 400 });
  }

  let sub = 0;
  let disc = 0;
  let tax = 0;
  const items = rawItems.map((item) => {
    const it = item && typeof item === 'object' && !Array.isArray(item) ? item : {};
    const qty = clampNum(it.qty, 0, 1e7, 0);
    const rate = clampNum(it.rate, 0, 1e10, 0);
    const discount = clampNum(it.discount, 0, 100, 0);
    const gst = clampNum(it.gst, 0, 100, 0);
    const base = qty * rate;
    const d = (base * discount) / 100;
    const tx = ((base - d) * gst) / 100;
    sub += base;
    disc += d;
    tax += tx;

    const cleanItem = {
      name: cleanString(it.name, 300),
      description: cleanString(it.description, 2000, true),
      hsn: cleanString(it.hsn, 40),
      code: cleanString(it.code, 64),
      unit: cleanString(it.unit || 'Nos', 32) || 'Nos',
      qty,
      rate,
      discount,
      gst,
      amount: Math.round((base - d + tx) * 100) / 100
    };
    const img = sanitizeImageUri(it.image);
    if (img) cleanItem.image = img;
    return cleanItem;
  });

  const extra = clampNum(src.extra, 0, 1e10, 0);
  const roundoff = clampNum(src.roundoff, -1000, 1000, 0);
  const overallDiscount = clampNum(src.overallDiscount, 0, 100, 0);
  const taxable = sub - disc;
  const overallDiscountAmount = (taxable * overallDiscount) / 100;
  const adjustedTax = tax * (1 - overallDiscount / 100);
  const total = taxable - overallDiscountAmount + adjustedTax + extra + roundoff;

  const rawStatus = cleanString(src.status, 20);
  const status = !rawStatus || rawStatus === 'Draft' ? 'Pending' : VALID_STATUSES.has(rawStatus) ? rawStatus : 'Pending';

  // Sanitize optional custom fields dictionary.
  const custom = {};
  if (src.custom && typeof src.custom === 'object' && !Array.isArray(src.custom)) {
    for (const [k, v] of Object.entries(src.custom).slice(0, 60)) {
      if (DANGEROUS_KEYS.has(k)) continue;
      custom[cleanString(k, 80)] = cleanString(v, 1000, true);
    }
  }

  // Optional bank snapshot on the quote.
  let bankDetails = null;
  if (src.bankDetails && typeof src.bankDetails === 'object' && !Array.isArray(src.bankDetails)) {
    bankDetails = {
      id: cleanString(src.bankDetails.id, 128),
      label: cleanString(src.bankDetails.label, 120),
      bank: cleanString(src.bankDetails.bank, 160),
      holder: cleanString(src.bankDetails.holder, 160),
      account: cleanString(src.bankDetails.account, 64),
      ifsc: cleanString(src.bankDetails.ifsc, 32).toUpperCase()
    };
  }

  const created = ISO_DATE_RE.test(String(src.created || ''))
    ? String(src.created)
    : new Date().toISOString();
  const due = /^\d{4}-\d{2}-\d{2}$/.test(String(src.due || '')) ? String(src.due) : '';

  return {
    id,
    company,
    clientId: cleanString(src.clientId, 128),
    clientCompany: cleanString(src.clientCompany || src.clientName, 240),
    clientName: cleanString(src.clientName || src.clientCompany, 240),
    contactPerson: cleanString(src.contactPerson, 160),
    clientEmail: cleanString(src.clientEmail, 254),
    clientPhone: cleanString(src.clientPhone, 40),
    clientState: cleanString(src.clientState, 80),
    clientGstin: cleanString(src.clientGstin, 32).toUpperCase(),
    clientAddress: cleanString(src.clientAddress, 600, true),
    subject: cleanString(src.subject, 300),
    reference: cleanString(src.reference, 120),
    paymentTerms: cleanString(src.paymentTerms, 160),
    bankId: cleanString(src.bankId, 128),
    bank: cleanString(src.bank, 160),
    holder: cleanString(src.holder, 160),
    account: cleanString(src.account, 64),
    ifsc: cleanString(src.ifsc, 32).toUpperCase(),
    note: cleanString(src.note ?? src.notes, 4000, true),
    notes: cleanString(src.notes ?? src.note, 4000, true),
    terms: cleanString(src.terms, 6000, true),
    status,
    created,
    due,
    updated: ISO_DATE_RE.test(String(src.updated || '')) ? String(src.updated) : new Date().toISOString(),
    items,
    custom,
    ...(bankDetails ? { bankDetails } : {}),
    extra,
    roundoff,
    overallDiscount,
    subtotal: Math.round(sub * 100) / 100,
    discount: Math.round(disc * 100) / 100,
    lineDiscount: Math.round(disc * 100) / 100,
    taxable: Math.round(taxable * 100) / 100,
    overallDiscountAmount: Math.round(overallDiscountAmount * 100) / 100,
    tax: Math.round(adjustedTax * 100) / 100,
    total: Math.round(Math.max(0, total) * 100) / 100
  };
}

/**
 * Validates and sanitizes a client directory record.
 * Time Complexity: O(1). Space Complexity: O(1).
 */
function sanitizeClient(raw, company, id) {
  const src = sanitizeDeep(raw);
  if (!src || typeof src !== 'object' || Array.isArray(src)) {
    throw Object.assign(new Error('Client must be a JSON object'), { statusCode: 400 });
  }
  const companyName = cleanString(src.companyName || src.name, 240);
  if (!companyName) {
    throw Object.assign(new Error('Client name is required'), { statusCode: 400 });
  }
  return {
    id,
    company,
    companyName,
    name: companyName,
    contactPerson: cleanString(src.contactPerson, 160),
    email: cleanString(src.email, 254),
    phone: cleanString(src.phone, 40),
    state: cleanString(src.state, 80),
    gstin: cleanString(src.gstin, 32).toUpperCase(),
    address: cleanString(src.address, 600, true),
    notes: cleanString(src.notes, 2000, true)
  };
}

/**
 * Validates and sanitizes a catalogue product record (blocks SVG/XSS image URIs).
 * Time Complexity: O(1). Space Complexity: O(1).
 */
function sanitizeProduct(raw, company, id) {
  const src = sanitizeDeep(raw);
  if (!src || typeof src !== 'object' || Array.isArray(src)) {
    throw Object.assign(new Error('Product must be a JSON object'), { statusCode: 400 });
  }
  const name = cleanString(src.name, 240);
  if (!name) {
    throw Object.assign(new Error('Product name is required'), { statusCode: 400 });
  }
  const out = {
    id,
    company,
    name,
    code: cleanString(src.code, 64),
    hsn: cleanString(src.hsn, 40),
    unit: cleanString(src.unit || 'Nos', 32) || 'Nos',
    rate: clampNum(src.rate, 0, 1e10, 0),
    gst: clampNum(src.gst, 0, 100, 0),
    description: cleanString(src.description, 2000, true)
  };
  const img = sanitizeImageUri(src.image);
  if (img) out.image = img;
  else out.image = '';
  return out;
}

/**
 * Validates and sanitizes company settings record.
 * Time Complexity: O(B + P) where B is banks count and P is custom params count.
 * Space Complexity: O(B + P).
 */
function sanitizeSettings(raw, company, id) {
  const src = sanitizeDeep(raw);
  if (!src || typeof src !== 'object' || Array.isArray(src)) {
    throw Object.assign(new Error('Settings must be a JSON object'), { statusCode: 400 });
  }
  const banks = Array.isArray(src.banks)
    ? src.banks.slice(0, 20).map((b) => ({
        id: isSafeId(String(b?.id || '')) ? String(b.id) : 'bank-default',
        label: cleanString(b?.label, 120),
        bank: cleanString(b?.bank, 160),
        holder: cleanString(b?.holder, 160),
        account: cleanString(b?.account, 64),
        ifsc: cleanString(b?.ifsc, 32).toUpperCase(),
        isDefault: Boolean(b?.isDefault)
      }))
    : [];

  const params = Array.isArray(src.params)
    ? src.params.slice(0, 60).map((p) => ({
        key: cleanString(p?.key, 64),
        label: cleanString(p?.label, 120),
        type: ['text', 'number', 'date', 'select', 'dropdown', 'textarea'].includes(String(p?.type))
          ? String(p.type)
          : 'text',
        options: Array.isArray(p?.options)
          ? p.options.slice(0, 50).map((o) => cleanString(o, 120)).filter(Boolean)
          : cleanString(p?.options, 1000),
        defaultValue: cleanString(p?.defaultValue, 240),
        required: Boolean(p?.required),
        visible: p?.visible !== false
      }))
    : [];

  return {
    id: id || 'company-settings',
    company,
    name: cleanString(src.name, 200),
    legalName: cleanString(src.legalName, 240),
    prefix: cleanString(src.prefix || (company === 'alliance' ? 'ALL' : 'GG'), 12).toUpperCase(),
    email: cleanString(src.email, 254),
    phone: cleanString(src.phone, 40),
    website: cleanString(src.website, 256),
    state: cleanString(src.state, 80),
    gstin: cleanString(src.gstin, 32).toUpperCase(),
    address: cleanString(src.address, 600, true),
    validity: Math.round(clampNum(src.validity, 1, 365, 15)),
    paymentTerms: cleanString(src.paymentTerms, 300),
    notes: cleanString(src.notes, 4000, true),
    terms: cleanString(src.terms, 6000, true),
    bank: cleanString(src.bank, 160),
    holder: cleanString(src.holder, 160),
    account: cleanString(src.account, 64),
    ifsc: cleanString(src.ifsc, 32).toUpperCase(),
    banks,
    params
  };
}

/**
 * Dispatcher for validating any record payload by collection kind.
 * Time Complexity: O(P) proportional to record payload size. Space Complexity: O(P).
 */
function validateRecord(kind, raw, company, id) {
  if (kind === 'quotes') return sanitizeAndRecalcQuote(raw, company, id);
  if (kind === 'clients') return sanitizeClient(raw, company, id);
  if (kind === 'products') return sanitizeProduct(raw, company, id);
  if (kind === 'settings') return sanitizeSettings(raw, company, id);
  throw Object.assign(new Error('Invalid collection'), { statusCode: 400 });
}

/**
 * RFC4180 + CSV formula-injection safe cell encoder.
 * Prefixes cells starting with =, +, -, @, \t, \r with a single quote.
 * Time Complexity: O(L). Space Complexity: O(L).
 */
function csvCell(val) {
  const s = String(val ?? '')
    .replace(/^(\s*[=+\-@\t\r])/, "'$1")
    .replace(/"/g, '""');
  return `"${s}"`;
}

module.exports = {
  SAFE_ID_RE,
  cleanString,
  clampNum,
  sanitizeImageUri,
  sanitizeDeep,
  isSafeId,
  validateEmail,
  validatePassword,
  validateRoleAndCompanies,
  sanitizeAndRecalcQuote,
  sanitizeClient,
  sanitizeProduct,
  sanitizeSettings,
  validateRecord,
  csvCell
};
