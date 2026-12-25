(() => {
  'use strict';

  /* =========================================================================
     Core Helpers & Constants
     ========================================================================= */
  const $ = (s, root = document) => root.querySelector(s);
  const $$ = (s, root = document) => [...root.querySelectorAll(s)];
  const uid = () =>
    globalThis.crypto?.randomUUID
      ? crypto.randomUUID()
      : 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  const esc = (s) =>
    String(s ?? '').replace(/[&<>"']/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
    );
  const money = (n) => {
    const val = Number.isFinite(Number(n)) ? Number(n) : 0;
    return '₹' + val.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  };
  const moneyCompact = (n) => {
    const val = Number.isFinite(Number(n)) ? Number(n) : 0;
    if (Math.abs(val) >= 1e7) return '₹' + (val / 1e7).toFixed(2) + 'Cr';
    if (Math.abs(val) >= 1e5) return '₹' + (val / 1e5).toFixed(2) + 'L';
    return '₹' + Math.round(val).toLocaleString('en-IN');
  };
  const safeImgSrc = (url) => {
    const s = String(url || '').trim();
    if (!s) return '';
    if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,/i.test(s)) return s;
    if (/^(https?:\/\/|\/)/i.test(s)) return s;
    return '';
  };
  const initials = (name) => {
    const parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[1][0]).toUpperCase();
  };
  const fmtDate = (d) => {
    const dt = new Date(d);
    if (Number.isNaN(dt.getTime())) return '—';
    return dt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
  };
  const safeNum = (v, min = 0, max = Infinity) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return Math.max(min, 0);
    return Math.min(max, Math.max(min, n));
  };

  const LEGACY_KEYS = [
    'quotedesk-v1',
    'quotedesk-api-token',
    'quotedesk-last-user-id',
    'quotedesk-last-sync',
    'quotedesk-pending-deletes',
    'quotedesk-auto-sync'
  ];
  const API_URL_KEY = 'quotedesk-api-url';
  const STATUSES = ['Pending', 'Sent', 'Accepted', 'Rejected', 'Expired'];
  const COMPANIES = ['alliance', 'green-gallery'];
  const PAGE_ORDER = ['designer', 'products', 'clients', 'quotes', 'dashboard', 'settings'];
  const normalizeStatus = (s) => (!s || s === 'Draft' ? 'Pending' : STATUSES.includes(s) ? s : 'Pending');

  // Zero-persistence policy: purge any legacy business data or tokens from browser storage immediately.
  for (const k of LEGACY_KEYS) {
    try { localStorage.removeItem(k); } catch { /* ignore */ }
  }

  let cloudUser = null;
  let lastUserIdMem = '';
  let lastSyncMem = '';
  let pendingDeletesMem = {};
  let autoSyncEnabledMem = true;
  let cloudAuthStatus = { setupRequired: false, hasUsers: false, apiTokenConfigured: false, checked: false };
  let refreshPromise = null;

  function wipeLocalBusinessData(clearUserTrack = true) {
    for (const k of LEGACY_KEYS) {
      try { localStorage.removeItem(k); } catch { /* ignore */ }
    }
    pendingDeletesMem = {};
    lastSyncMem = '';
    if (clearUserTrack) lastUserIdMem = '';
    db = seed();
    if ('serviceWorker' in navigator && navigator.serviceWorker.controller) {
      navigator.serviceWorker.controller.postMessage({ type: 'CLEAR_CACHE' });
    }
  }

  function applyAuthenticatedUserIsolation(user) {
    if (!user || !user.id) return;
    if (lastUserIdMem && lastUserIdMem !== user.id) {
      wipeLocalBusinessData(false);
    }
    lastUserIdMem = user.id;
    const allowed = new Set(Array.isArray(user.companies) ? user.companies : []);
    if (allowed.size > 0) {
      const freshSeed = seed();
      db.quotes = db.quotes.filter((x) => allowed.has(x.company));
      db.clients = db.clients.filter((x) => allowed.has(x.company));
      db.products = db.products.filter((x) => allowed.has(x.company));
      for (const co of COMPANIES) {
        if (!allowed.has(co)) {
          db.companies[co] = freshSeed.companies[co];
        }
      }
    }
    enforceCompanyScope();
  }

  function isCompanyAllowed(co) {
    if (!cloudUser || !Array.isArray(cloudUser.companies) || !cloudUser.companies.length) return true;
    return cloudUser.companies.includes(co);
  }

  function enforceCompanyScope() {
    if (cloudUser && Array.isArray(cloudUser.companies) && cloudUser.companies.length && !cloudUser.companies.includes(company)) {
      const next = COMPANIES.find((c) => cloudUser.companies.includes(c));
      if (next) company = next;
    }
  }

  function getCookie(name) {
    const prefix = name + '=';
    const parts = document.cookie ? document.cookie.split(';') : [];
    for (const part of parts) {
      const trimmed = part.trim();
      if (trimmed.startsWith(prefix)) {
        try {
          return decodeURIComponent(trimmed.slice(prefix.length));
        } catch {
          return trimmed.slice(prefix.length);
        }
      }
    }
    return '';
  }

  function loadPendingDeletes() {
    return pendingDeletesMem && typeof pendingDeletesMem === 'object' ? pendingDeletesMem : {};
  }

  function savePendingDeletes(map) {
    pendingDeletesMem = map && typeof map === 'object' ? map : {};
  }

  function queuePendingDelete(co, kind, id, baseVersion) {
    if (!id || !co || !kind) return;
    const map = loadPendingDeletes();
    const list = Array.isArray(map[co]) ? map[co] : [];
    if (!list.some((x) => x.kind === kind && x.id === id)) {
      list.push({ kind, id, baseVersion: Number.isFinite(Number(baseVersion)) ? Number(baseVersion) : undefined });
      map[co] = list;
      savePendingDeletes(map);
    }
  }

  function isCloudAuthenticated() {
    return Boolean(cloudUser);
  }

  function apiBaseUrl() {
    const raw = String(localStorage.getItem(API_URL_KEY) || '').trim().replace(/\/+$/, '');
    if (!raw) return location.origin;
    if (/^https?:\/\//i.test(raw)) return raw;
    return location.origin;
  }

  function relTime(iso) {
    const dt = new Date(iso);
    if (Number.isNaN(dt.getTime())) return '—';
    const sec = Math.max(0, Math.round((Date.now() - dt.getTime()) / 1000));
    if (sec < 45) return 'Just now';
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h ago`;
    const days = Math.floor(hr / 24);
    if (days === 1) return 'Yesterday';
    if (days < 7) return `${days}d ago`;
    return fmtDate(iso);
  }

  function dueMeta(q) {
    if (!q?.due || !['Pending', 'Sent'].includes(normalizeStatus(q.status))) return '';
    const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
    const diffDays = Math.round((new Date(q.due + 'T00:00:00') - new Date(todayStr + 'T00:00:00')) / 86400000);
    if (diffDays < 0) return `<span class="due-tag overdue">Overdue ${Math.abs(diffDays)}d</span>`;
    if (diffDays <= 3) return `<span class="due-tag soon">${diffDays === 0 ? 'Due today' : 'Due in ' + diffDays + 'd'}</span>`;
    return '';
  }

  function amountInWords(num) {
    const n = Math.round(Math.max(0, Number(num) || 0));
    if (n === 0) return 'Zero Rupees Only';
    const ones = ['', 'One', 'Two', 'Three', 'Four', 'Five', 'Six', 'Seven', 'Eight', 'Nine', 'Ten',
      'Eleven', 'Twelve', 'Thirteen', 'Fourteen', 'Fifteen', 'Sixteen', 'Seventeen', 'Eighteen', 'Nineteen'];
    const tens = ['', '', 'Twenty', 'Thirty', 'Forty', 'Fifty', 'Sixty', 'Seventy', 'Eighty', 'Ninety'];
    const two = (v) => (v < 20 ? ones[v] : tens[Math.floor(v / 10)] + (v % 10 ? ' ' + ones[v % 10] : ''));
    const three = (v) => (v >= 100 ? ones[Math.floor(v / 100)] + ' Hundred' + (v % 100 ? ' ' + two(v % 100) : '') : two(v));
    let rem = n;
    const parts = [];
    const cr = Math.floor(rem / 1e7); rem %= 1e7;
    const lk = Math.floor(rem / 1e5); rem %= 1e5;
    const th = Math.floor(rem / 1e3); rem %= 1e3;
    if (cr) parts.push(`${two(cr)} Crore`);
    if (lk) parts.push(`${two(lk)} Lakh`);
    if (th) parts.push(`${two(th)} Thousand`);
    if (rem) parts.push(three(rem));
    return `Rupees ${parts.join(' ').trim()} Only`;
  }

  function clockText() {
    return new Date().toLocaleString('en-IN', {
      timeZone: 'Asia/Kolkata',
      weekday: 'short',
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true
    });
  }

  const IN_STATES = [
    'Andhra Pradesh', 'Arunachal Pradesh', 'Assam', 'Bihar', 'Chhattisgarh',
    'Delhi', 'Goa', 'Gujarat', 'Haryana', 'Himachal Pradesh', 'Jammu and Kashmir',
    'Jharkhand', 'Karnataka', 'Kerala', 'Ladakh', 'Madhya Pradesh', 'Maharashtra',
    'Manipur', 'Meghalaya', 'Mizoram', 'Nagaland', 'Odisha', 'Puducherry',
    'Punjab', 'Rajasthan', 'Sikkim', 'Tamil Nadu', 'Telangana', 'Tripura',
    'Uttar Pradesh', 'Uttarakhand', 'West Bengal'
  ];

  const PAYMENT_TERMS = [0, 10, 20, 25, 30, 50, 75, 80, 100].map((p) => ({
    value: `${p}% advance, ${100 - p}% balance on completion`,
    title: `${p}% advance, ${100 - p}% balance on completion`
  }));

  const NOTE_TEMPLATES = [
    {
      title: 'Standard appreciation note',
      text: 'Thank you for the opportunity to submit this quotation. Please feel free to reach out for any clarifications or customizations.'
    },
    {
      title: 'Site verification & measurement',
      text: 'Final quantities and layout are subject to on-site verification and measurement prior to dispatch or execution.'
    },
    {
      title: 'Delivery & lead time (7–10 days)',
      text: 'Estimated delivery / execution timeline is 7–10 working days from order confirmation and advance receipt.'
    },
    {
      title: 'Stock & price validity note',
      text: 'Items quoted are subject to stock availability at the time of order confirmation. Prices remain valid until the due date.'
    },
    {
      title: 'Installation & warranty note',
      text: 'Standard manufacturer warranty applies as per product specifications. Client to ensure site readiness prior to installation.'
    }
  ];

  const TERM_TEMPLATES = [
    {
      title: 'Standard commercial terms',
      text: '1. Prices are valid for 15 days from the quotation date.\n2. GST and applicable taxes will be charged as shown.\n3. Goods once sold will not be taken back or exchanged.\n4. Subject to local jurisdiction.'
    },
    {
      title: 'Supply & installation terms',
      text: '1. Delivery within 7–14 working days after purchase order and advance payment.\n2. Client to ensure site readiness, power, and safe storage prior to installation.\n3. Extra civil or electrical work outside the quoted scope will be billed separately.\n4. Warranty covers manufacturing defects only.'
    },
    {
      title: 'Strict validity & tax terms',
      text: '1. This quotation is valid only until the stated due date.\n2. 100% of applicable taxes are payable along with billing.\n3. Force majeure conditions apply for unforeseen transit or supply delays.'
    }
  ];

  /* =========================================================================
     Inline Lucide SVG Icon Library (100% Offline, Consistent Stroke Weight)
     ========================================================================= */
  const ICON_PATHS = {
    home: '<rect width="7" height="9" x="3" y="3" rx="1"/><rect width="7" height="5" x="14" y="3" rx="1"/><rect width="7" height="9" x="14" y="12" rx="1"/><rect width="7" height="5" x="3" y="16" rx="1"/>',
    file: '<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/><path d="M10 9H8"/><path d="M16 13H8"/><path d="M16 17H8"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    box: '<path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"/><path d="m3.3 7 8.7 5 8.7-5"/><path d="M12 22V12"/>',
    sliders: '<line x1="21" x2="14" y1="4" y2="4"/><line x1="10" x2="3" y1="4" y2="4"/><line x1="21" x2="12" y1="12" y2="12"/><line x1="8" x2="3" y1="12" y2="12"/><line x1="21" x2="16" y1="20" y2="20"/><line x1="12" x2="3" y1="20" y2="20"/><line x1="14" x2="14" y1="2" y2="6"/><line x1="8" x2="8" y1="10" y2="14"/><line x1="16" x2="16" y1="18" y2="22"/>',
    settings: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
    plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
    search: '<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',
    x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    checkCircle: '<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',
    clock: '<circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>',
    wallet: '<path d="M19 7V4a1 1 0 0 0-1-1H5a2 2 0 0 0 0 4h15a1 1 0 0 1 1 1v4h-3a2 2 0 0 0 0 4h3a1 1 0 0 0 1-1v-2a1 1 0 0 0-1-1"/><path d="M3 5v14a2 2 0 0 0 2 2h15a1 1 0 0 0 1-1v-4"/>',
    edit: '<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/><path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z"/>',
    eye: '<path d="M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0"/><circle cx="12" cy="12" r="3"/>',
    eyeOff: '<path d="M10.733 5.076a10.744 10.744 0 0 1 11.205 6.575 1 1 0 0 1 0 .696 10.747 10.747 0 0 1-1.444 2.49"/><path d="M14.084 14.158a3 3 0 0 1-4.242-4.242"/><path d="M17.479 17.499a10.75 10.75 0 0 1-15.417-5.151 1 1 0 0 1 0-.696 10.75 10.75 0 0 1 4.446-5.143"/><path d="m2 2 20 20"/>',
    copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
    trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/>',
    more: '<circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/><circle cx="5" cy="12" r="1"/>',
    download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" x2="12" y1="15" y2="3"/>',
    upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" x2="12" y1="3" y2="15"/>',
    printer: '<path d="M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><path d="M6 9V3a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v6"/><rect x="6" y="14" width="12" height="8" rx="1"/>',
    mail: '<rect width="20" height="16" x="2" y="4" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/>',
    message: '<path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z"/>',
    chevDown: '<path d="m6 9 6 6 6-6"/>',
    chevRight: '<path d="m9 18 6-6-6-6"/>',
    arrowUp: '<path d="m18 15-6-6-6 6"/>',
    arrowDown: '<path d="m6 9 6 6 6-6"/>',
    building: '<rect width="16" height="20" x="4" y="2" rx="2" ry="2"/><path d="M9 22v-4h6v4"/><path d="M8 6h.01"/><path d="M16 6h.01"/><path d="M12 6h.01"/><path d="M12 10h.01"/><path d="M12 14h.01"/><path d="M16 10h.01"/><path d="M16 14h.01"/><path d="M8 10h.01"/><path d="M8 14h.01"/>',
    bank: '<line x1="3" x2="21" y1="22" y2="22"/><line x1="6" x2="6" y1="18" y2="11"/><line x1="10" x2="10" y1="18" y2="11"/><line x1="14" x2="14" y1="18" y2="11"/><line x1="18" x2="18" y1="18" y2="11"/><polygon points="12 2 20 7 4 7"/>',
    shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
    alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
    cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
    refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
    smartphone: '<rect width="14" height="20" x="5" y="2" rx="2" ry="2"/><path d="M12 18h.01"/>',
    image: '<rect width="18" height="18" x="3" y="3" rx="2" ry="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21"/>',
    percent: '<line x1="19" x2="5" y1="5" y2="19"/><circle cx="6.5" cy="6.5" r="2.5"/><circle cx="17.5" cy="17.5" r="2.5"/>',
    receipt: '<path d="M4 2v20l2-1 2 1 2-1 2 1 2-1 2 1 2-1 2 1V2l-2 1-2-1-2 1-2-1-2 1-2-1-2 1Z"/><path d="M16 8h-6a2 2 0 1 0 0 4h4a2 2 0 1 1 0 4H8"/><path d="M12 17.5v-11"/>',
    info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
    sparkles: '<path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/>'
  };
  const ic = (name, cls = '') =>
    `<svg class="ic ${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[name] || ''}</svg>`;
  const tip = (text) =>
    `<span class="tip" tabindex="0" role="note" aria-label="${esc(text)}" data-tip="${esc(text)}">?</span>`;

  /* =========================================================================
     State & Persistence
     ========================================================================= */
  let db = load();
  let company = 'alliance';
  let page = 'dashboard';
  let editing = null;
  let quoteStatusFilter = '';
  let quoteSearchTerm = '';
  let quoteSort = 'newest';
  let productGstFilter = '';
  let productSearchTerm = '';
  let clientSearchTerm = '';
  let syncInProgress = false;
  let activeMenu = null;

  function defaultParams() {
    return [
      { key: 'delivery', label: 'Delivery Location', type: 'text', required: false, visible: true, defaultValue: '' },
      { key: 'notes', label: 'Additional Notes', type: 'textarea', required: false, visible: true, defaultValue: '' }
    ];
  }

  function cleanParams(arr) {
    return Array.isArray(arr)
      ? arr.filter((p) => p && p.key !== 'project' && p.key !== 'payment').map((p) => ({ ...p }))
      : defaultParams();
  }

  function seed() {
    return {
      companies: {
        alliance: {
          name: 'Alliance',
          prefix: 'ALL',
          state: 'Maharashtra',
          gstin: '',
          address: '',
          phone: '',
          email: '',
          bank: '',
          holder: '',
          account: '',
          ifsc: '',
          terms: 'Prices are valid for 15 days. Taxes as applicable.',
          validity: 15,
          params: defaultParams()
        },
        'green-gallery': {
          name: 'Green Gallery',
          prefix: 'GG',
          state: 'Maharashtra',
          gstin: '',
          address: '',
          phone: '',
          email: '',
          bank: '',
          holder: '',
          account: '',
          ifsc: '',
          terms: 'Prices are valid for 15 days. Taxes as applicable.',
          validity: 15,
          params: defaultParams()
        }
      },
      params: defaultParams(),
      clients: [],
      products: [],
      quotes: [],
      counter: {}
    };
  }

  function load() {
    return seed();
  }

  let autoSyncTimer = null;

  function save() {
    scheduleAutoSync();
    return true;
  }

  function scheduleAutoSync() {
    if (!autoSyncEnabledMem) return;
    if (!isCloudAuthenticated() || !navigator.onLine) return;
    clearTimeout(autoSyncTimer);
    autoSyncTimer = setTimeout(() => {
      if (!syncInProgress) cloudSync(null, true);
    }, 600);
  }

  function companyData() {
    return db.companies[company] || db.companies.alliance;
  }
  function companyDataFor(co) {
    return db.companies[co] || companyData();
  }
  function ensureCompanyBanks(coObj) {
    if (!coObj) return [];
    if (!Array.isArray(coObj.banks)) {
      coObj.banks = [];
      if (coObj.bank || coObj.holder || coObj.account || coObj.ifsc) {
        coObj.banks.push({
          id: uid(),
          label: coObj.bank || 'Primary account',
          bank: coObj.bank || '',
          holder: coObj.holder || '',
          account: coObj.account || '',
          ifsc: coObj.ifsc || '',
          isDefault: true
        });
      }
    }
    if (coObj.banks.length && !coObj.banks.some((b) => b.isDefault)) {
      coObj.banks[0].isDefault = true;
    }
    return coObj.banks;
  }
  function syncLegacyBankFields(coObj) {
    const banks = ensureCompanyBanks(coObj);
    const def = banks.find((b) => b.isDefault) || banks[0];
    coObj.bank = def?.bank || '';
    coObj.holder = def?.holder || '';
    coObj.account = def?.account || '';
    coObj.ifsc = def?.ifsc || '';
  }
  function companyBanks(coObj = companyData()) {
    return ensureCompanyBanks(coObj);
  }
  function defaultBankFor(coObj = companyData()) {
    const banks = ensureCompanyBanks(coObj);
    return banks.find((b) => b.isDefault) || banks[0] || { bank: coObj.bank || '', holder: coObj.holder || '', account: coObj.account || '', ifsc: coObj.ifsc || '' };
  }
  function companyParams() {
    const c = companyData();
    if (!Array.isArray(c.params)) c.params = defaultParams();
    return c.params;
  }
  function defaultDue() {
    const days = Math.max(1, Number(companyData().validity) || 15);
    return new Date(Date.now() + days * 86400000).toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  }
  function idFor() {
    const day = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).replaceAll('-', '');
    const k = company + '-' + day;
    db.counter[k] = (db.counter[k] || 0) + 1;
    const prefix = String(companyData().prefix || (company === 'alliance' ? 'ALL' : 'GG')).toUpperCase();
    return `${prefix}-${day}-${String(db.counter[k]).padStart(3, '0')}`;
  }
  async function allocateId() {
    if (isCloudAuthenticated() && navigator.onLine) {
      try {
        const r = await apiFetch(`/api/${company}/next-number`, { method: 'POST' }, 3500);
        if (r.ok) {
          const json = await r.json();
          if (json?.id) return json.id;
        }
      } catch {
        // Fallback silently to local device counter when offline or server unavailable.
      }
    }
    return idFor();
  }

  /* =========================================================================
     Calculation Engine (Single-line definitions preserved for tests/smoke.js)
     ========================================================================= */
function calc(q){let sub=0,disc=0,tax=0;for(const x of q.items||[]){let qty=Math.max(0,Number(x.qty)||0),rate=Math.max(0,Number(x.rate)||0),discount=Math.min(100,Math.max(0,Number(x.discount)||0)),gst=Math.min(100,Math.max(0,Number(x.gst)||0)),base=qty*rate,d=base*discount/100,tx=(base-d)*gst/100;sub+=base;disc+=d;tax+=tx;x.qty=qty;x.rate=rate;x.discount=discount;x.gst=gst;x.amount=base-d+tx}let extra=Math.max(0,Number(q.extra)||0),round=Number(q.roundoff)||0,taxable=sub-disc;let total=taxable+tax+extra+round;return{sub,disc,taxable,tax,extra,round,total,half:tax/2}}
function quoteTotals(q){let c=calc(q),rate=Math.min(100,Math.max(0,Number(q.overallDiscount)||0)),overallDiscountAmount=c.taxable*rate/100,adjustedTax=c.tax*(1-rate/100),total=c.taxable-overallDiscountAmount+adjustedTax+c.extra+c.round;return{...q,calc:{...c,tax:adjustedTax},overallDiscountAmount,total}}

  function isSameState(clientState, companyState) {
    const cs = String(clientState || '').trim().toLowerCase();
    const co = String(companyState || '').trim().toLowerCase();
    return !cs || !co || cs === co;
  }

  /* =========================================================================
     Image Compression Helper (Raster MIME validation + 320px JPEG cap)
     ========================================================================= */
  function readImg(file, cb) {
    if (!file) return;
    if (!/^image\/(png|jpeg|jpg|webp|gif)$/i.test(file.type || '')) {
      toast('Please choose a PNG, JPG, WebP, or GIF image.', 'warn');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      toast('Image is larger than 5 MB. Please choose a smaller file.', 'warn');
      return;
    }
    const r = new FileReader();
    r.onload = () => {
      const img = new Image();
      img.onload = () => {
        const max = 320;
        let w = img.width;
        let h = img.height;
        if (w > max || h > max) {
          const s = max / Math.max(w, h);
          w = Math.round(w * s);
          h = Math.round(h * s);
        }
        const cv = document.createElement('canvas');
        cv.width = w;
        cv.height = h;
        cv.getContext('2d').drawImage(img, 0, 0, w, h);
        try {
          cb(cv.toDataURL('image/jpeg', 0.78));
        } catch {
          cb(safeImgSrc(r.result));
        }
      };
      img.onerror = () => toast('Could not load selected image.', 'err');
      img.src = r.result;
    };
    r.readAsDataURL(file);
  }

  /* =========================================================================
     UI Feedback: Toasts, Spinner->Success Buttons, Shake, Confirm/Hold, Menus
     ========================================================================= */
  function ensureToastStack() {
    let stack = $('#toastStack');
    if (!stack) {
      stack = document.createElement('div');
      stack.id = 'toastStack';
      stack.className = 'toast-stack';
      stack.setAttribute('role', 'status');
      stack.setAttribute('aria-live', 'polite');
      document.body.append(stack);
    }
    return stack;
  }

  function toast(message, type = 'ok', duration = 2400) {
    const stack = ensureToastStack();
    // Single clean toast so rapid actions never clutter or block controls.
    while (stack.children.length >= 1) {
      stack.firstElementChild.remove();
    }
    const el = document.createElement('div');
    el.className = `toast ${type}`;
    const iconName = type === 'err' ? 'alert' : type === 'warn' ? 'info' : 'checkCircle';
    el.innerHTML = `<span class="toast-ic">${ic(iconName, 'ic-sm')}</span><span>${esc(message)}</span>`;
    stack.append(el);
    setTimeout(() => {
      el.classList.add('leaving');
      setTimeout(() => el.remove(), 220);
    }, duration);
  }

  function btnInner(label, iconName = '') {
    return `<span class="btn-spin" aria-hidden="true"></span><span class="btn-check">${ic('check', 'ic-sm')}</span>${iconName ? `<span class="btn-ic">${ic(iconName, 'ic-sm')}</span>` : ''}<span class="btn-label">${esc(label)}</span>`;
  }

  async function runButtonState(btn, workFn, doneLabel = 'Saved', delayMs = 620) {
    if (!btn || btn.classList.contains('is-loading')) return undefined;
    const labelEl = btn.querySelector('.btn-label');
    const originalLabel = labelEl ? labelEl.textContent : btn.textContent;
    btn.classList.add('is-loading');
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    try {
      const result = await workFn();
      if (result === false) {
        btn.classList.remove('is-loading');
        btn.disabled = false;
        btn.removeAttribute('aria-busy');
        return false;
      }
      btn.classList.remove('is-loading');
      btn.classList.add('is-success');
      if (labelEl) labelEl.textContent = doneLabel;
      await new Promise((res) => setTimeout(res, delayMs));
      return result;
    } catch (err) {
      btn.classList.remove('is-loading');
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
      throw err;
    } finally {
      if (btn.isConnected) {
        btn.classList.remove('is-loading', 'is-success');
        btn.disabled = false;
        btn.removeAttribute('aria-busy');
        if (labelEl) labelEl.textContent = originalLabel;
      }
    }
  }

  function clearFieldErrors(root) {
    $$('.field.has-error', root).forEach((f) => f.classList.remove('has-error', 'is-error-shake'));
    $$('.field-err', root).forEach((e) => e.remove());
  }

  function showFieldError(inputEl, message) {
    if (!inputEl) {
      toast(message, 'err');
      return;
    }
    const field = inputEl.closest('.field');
    if (field) {
      field.classList.remove('is-error-shake');
      void field.offsetWidth; // trigger reflow for replayable shake
      field.classList.add('has-error', 'is-error-shake');
      const old = field.querySelector('.field-err');
      if (old) old.remove();
      const err = document.createElement('div');
      err.className = 'field-err';
      err.innerHTML = `${ic('alert', 'ic-sm')}<span>${esc(message)}</span>`;
      field.append(err);
      const onClear = () => {
        field.classList.remove('has-error', 'is-error-shake');
        field.querySelector('.field-err')?.remove();
        inputEl.removeEventListener('input', onClear);
        inputEl.removeEventListener('change', onClear);
      };
      inputEl.addEventListener('input', onClear);
      inputEl.addEventListener('change', onClear);
    }
    inputEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
    inputEl.focus?.();
  }

  function closeMenus() {
    if (activeMenu) {
      activeMenu.remove();
      activeMenu = null;
    }
  }

  function openRowActions(anchorEl, meta, items) {
    closeMenus();
    closeAllDropdowns();
    const isMobile = window.matchMedia('(max-width: 768px)').matches;
    if (isMobile) {
      const wrap = document.createElement('div');
      wrap.className = 'sheet-backdrop';
      wrap.innerHTML = `<div class="action-sheet" role="dialog" aria-modal="true" aria-label="${esc(meta.title)}">
        <div class="sheet-grab"></div>
        <div class="sheet-head"><b>${esc(meta.title)}</b>${meta.subtitle ? `<span>${esc(meta.subtitle)}</span>` : ''}</div>
        ${items
          .filter((x) => x !== 'sep')
          .map(
            (it, idx) => `<button type="button" class="sheet-item ${it.danger ? 'danger' : ''}" data-act="${idx}">${ic(it.icon)}${esc(it.label)}</button>`
          )
          .join('')}
        <button type="button" class="sheet-cancel">Cancel</button>
      </div>`;
      document.body.append(wrap);
      activeMenu = wrap;
      const cleanItems = items.filter((x) => x !== 'sep');
      wrap.querySelectorAll('[data-act]').forEach((b) => {
        b.onclick = () => {
          closeMenus();
          cleanItems[+b.dataset.act]?.onClick();
        };
      });
      wrap.querySelector('.sheet-cancel').onclick = closeMenus;
      wrap.onclick = (e) => {
        if (e.target === wrap) closeMenus();
      };
      // Swipe-down-to-dismiss gesture on mobile bottom sheet.
      const sheetEl = wrap.querySelector('.action-sheet');
      let sy = 0;
      let dy = 0;
      sheetEl.addEventListener('touchstart', (e) => { sy = e.touches[0].clientY; dy = 0; }, { passive: true });
      sheetEl.addEventListener('touchmove', (e) => {
        dy = e.touches[0].clientY - sy;
        if (dy > 0) sheetEl.style.transform = `translateY(${dy}px)`;
      }, { passive: true });
      sheetEl.addEventListener('touchend', () => {
        if (dy > 75) closeMenus();
        else sheetEl.style.transform = '';
      }, { passive: true });
      return;
    }

    const rect = anchorEl.getBoundingClientRect();
    const menu = document.createElement('div');
    menu.className = 'ctx-menu';
    menu.setAttribute('role', 'menu');
    let idx = 0;
    const actionList = [];
    menu.innerHTML = items
      .map((it) => {
        if (it === 'sep') return '<div class="ctx-sep"></div>';
        actionList.push(it);
        return `<button type="button" role="menuitem" class="ctx-item ${it.danger ? 'danger' : ''}" data-act="${idx++}">${ic(it.icon, 'ic-sm')}<span>${esc(it.label)}</span></button>`;
      })
      .join('');
    document.body.append(menu);
    activeMenu = menu;
    const mr = menu.getBoundingClientRect();
    let left = rect.right - mr.width;
    if (left < 10) left = 10;
    if (left + mr.width > window.innerWidth - 10) left = window.innerWidth - mr.width - 10;
    let top = rect.bottom + 6;
    if (top + mr.height > window.innerHeight - 10) top = Math.max(10, rect.top - mr.height - 6);
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    menu.querySelectorAll('[data-act]').forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        closeMenus();
        actionList[+b.dataset.act]?.onClick();
      };
    });
  }

  function confirmDialog({
    title = 'Confirm action',
    message = 'Are you sure?',
    confirmText = 'Confirm',
    holdToConfirm = false,
    holdMs = 850,
    danger = true
  }) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        wrap.remove();
        resolve(val);
      };
      const wrap = document.createElement('div');
      wrap.className = 'modal-backdrop';
      const actionBtn = holdToConfirm
        ? `<button type="button" class="btn btn-hold ${danger ? 'btn-danger' : ''}" id="cfHold">
             <span class="hold-fill"></span>
             <span class="hold-label">${ic(danger ? 'trash' : 'alert', 'ic-sm')}<span>${esc(confirmText)}</span></span>
           </button>`
        : `<button type="button" class="btn ${danger ? 'btn-danger-solid' : 'btn-primary'}" id="cfOk">${esc(confirmText)}</button>`;
      wrap.innerHTML = `<section class="modal confirm-modal" role="alertdialog" aria-modal="true" aria-label="${esc(title)}">
        <div class="modal-head">
          <h2>${esc(title)}</h2>
          <button type="button" class="modal-close" aria-label="Close">${ic('x', 'ic-sm')}</button>
        </div>
        <div class="modal-body">
          <p style="margin:0;color:var(--ink-2);font-size:13.5px;line-height:1.55">${esc(message)}</p>
          ${holdToConfirm ? `<p class="field-hint" style="margin:10px 0 0">Press and hold the button for a moment to confirm.</p>` : ''}
        </div>
        <div class="modal-foot">
          <button type="button" class="btn" id="cfCancel">Cancel</button>
          ${actionBtn}
        </div>
      </section>`;
      document.body.append(wrap);
      wrap.querySelector('.modal-close').onclick = () => finish(false);
      wrap.querySelector('#cfCancel').onclick = () => finish(false);
      wrap.onclick = (e) => {
        if (e.target === wrap) finish(false);
      };

      if (holdToConfirm) {
        const hb = wrap.querySelector('#cfHold');
        const fill = hb.querySelector('.hold-fill');
        let raf = 0;
        let startAt = 0;
        const step = (now) => {
          const pct = Math.min(1, (now - startAt) / holdMs);
          fill.style.transform = `scaleX(${pct})`;
          if (pct >= 1) {
            finish(true);
            return;
          }
          raf = requestAnimationFrame(step);
        };
        const begin = (e) => {
          if (e.type === 'keydown' && e.repeat) return;
          if (e.type === 'keydown' && ![' ', 'Enter'].includes(e.key)) return;
          e.preventDefault();
          hb.classList.add('holding');
          startAt = performance.now();
          raf = requestAnimationFrame(step);
        };
        const stop = () => {
          cancelAnimationFrame(raf);
          hb.classList.remove('holding');
          fill.style.transform = 'scaleX(0)';
        };
        hb.addEventListener('pointerdown', begin);
        hb.addEventListener('pointerup', stop);
        hb.addEventListener('pointerleave', stop);
        hb.addEventListener('pointercancel', stop);
        hb.addEventListener('keydown', begin);
        hb.addEventListener('keyup', stop);
      } else {
        wrap.querySelector('#cfOk').onclick = () => finish(true);
      }
      wrap.dataset.onEscape = 'confirmCancel';
      wrap._cancelConfirm = () => finish(false);
    });
  }

  function modal({ title, badgeHtml = '', body, footer = '', footerCls = '', cls = '', onClose }) {
    const wrap = document.createElement('div');
    wrap.className = 'modal-backdrop';
    wrap.innerHTML = `<section class="modal ${cls}" role="dialog" aria-modal="true" aria-label="${esc(title)}">
      <div class="modal-head">
        <div class="modal-head-left"><h2>${esc(title)}</h2>${badgeHtml}</div>
        <button type="button" class="modal-close" aria-label="Close">${ic('x', 'ic-sm')}</button>
      </div>
      <div class="modal-body">${body}</div>
      ${footer ? `<div class="modal-foot ${footerCls}">${footer}</div>` : ''}
    </section>`;
    document.body.append(wrap);
    const close = () => {
      closeAllDropdowns();
      closeMenus();
      wrap.remove();
      onClose?.();
    };
    wrap.querySelector('.modal-close').onclick = close;
    wrap.onclick = (e) => {
      if (e.target === wrap) close();
    };
    wrap._closeModal = close;
    return { el: wrap, close };
  }

  /* =========================================================================
     Custom Searchable Dropdowns
     ========================================================================= */
  function ddOptionsHtml(options, totalCount, emptyMsg = 'No matching items.') {
    const shown = options.slice(0, 60);
    if (!shown.length) return `<div class="qdd-empty">${esc(emptyMsg)}</div>`;
    return (
      shown
        .map((o) => {
          const safeSrc = safeImgSrc(o.img);
          return `<button type="button" class="qdd-opt ${o.selected ? 'selected' : ''}" data-val="${esc(o.value)}">
            <span class="qdd-opt-row">
              ${safeSrc ? `<img class="qdd-thumb" src="${esc(safeSrc)}" alt="">` : ''}
              <span class="qdd-opt-main">
                <span class="qdd-opt-title">${esc(o.title)}</span>
                ${o.sub ? `<span class="qdd-opt-sub">${esc(o.sub)}</span>` : ''}
              </span>
            </span>
            ${o.selected ? `<span class="qdd-check">${ic('check', 'ic-sm')}</span>` : ''}
          </button>`;
        })
        .join('') +
      (totalCount > shown.length
        ? `<div class="qdd-more">Showing ${shown.length} of ${totalCount} — type to narrow results</div>`
        : '')
    );
  }

  function dropdownHtml({
    id = '',
    attrs = '',
    label = '',
    placeholder = 'Select…',
    options = [],
    createText = '',
    createAttrs = '',
    compact = false,
    alignRight = false
  }) {
    return `<div class="qdd ${compact ? 'qdd-inline' : ''}" ${id ? `id="${esc(id)}"` : ''} ${attrs}>
      <button type="button" class="qdd-btn ${compact ? 'compact' : ''}" aria-expanded="false">
        <span class="qdd-val ${label ? '' : 'placeholder'}">${esc(label || placeholder)}</span>
        <span class="qdd-chev">${ic('chevDown', 'ic-sm')}</span>
      </button>
      <div class="qdd-menu ${alignRight ? 'align-right' : ''}">
        ${createText ? `<button type="button" class="qdd-create" ${createAttrs}>${ic('plus', 'ic-sm')}<span>${esc(createText)}</span></button>` : ''}
        <div class="qdd-list">${ddOptionsHtml(options, options.length, 'No saved items yet.')}</div>
      </div>
    </div>`;
  }

  function closeAllDropdowns(except) {
    $$('.qdd.open').forEach((dd) => {
      if (dd !== except) {
        dd.classList.remove('open');
        dd.querySelector('.qdd-btn,.qdd-toggle')?.setAttribute('aria-expanded', 'false');
      }
    });
  }

  function bindDropdowns(root, onSelect) {
    $$('.qdd', root).forEach((dd) => {
      const btn = dd.querySelector('.qdd-btn');
      const tog = dd.querySelector('.qdd-toggle');
      const toggle = (e) => {
        e.stopPropagation();
        const open = !dd.classList.contains('open');
        closeAllDropdowns(dd);
        closeMenus();
        dd.classList.toggle('open', open);
        (btn || tog)?.setAttribute('aria-expanded', String(open));
      };
      if (btn) btn.onclick = toggle;
      if (tog) tog.onclick = toggle;
      $$('.qdd-opt', dd).forEach((opt) => {
        opt.onclick = (e) => {
          e.stopPropagation();
          closeAllDropdowns();
          onSelect(dd, opt.dataset.val, opt);
        };
      });
    });
  }

  /* =========================================================================
     App Shell & Navigation
     ========================================================================= */
  function navItems() {
    const qCount = db.quotes.filter((q) => q.company === company).length;
    const cCount = db.clients.filter((x) => x.company === company).length;
    const pCount = db.products.filter((x) => x.company === company).length;
    return [
      { id: 'dashboard', icon: 'home', label: 'Dashboard', short: 'Home', badge: '' },
      { id: 'quotes', icon: 'file', label: 'Quotations', short: 'Quotes', badge: qCount || '' },
      { id: 'clients', icon: 'users', label: 'Clients', short: 'Clients', badge: cCount || '' },
      { id: 'products', icon: 'box', label: 'Catalogue', short: 'Items', badge: pCount || '' },
      { id: 'designer', icon: 'sliders', label: 'Form Designer', short: 'Form', badge: '' },
      { id: 'settings', icon: 'settings', label: 'Settings', short: 'Settings', badge: '' }
    ];
  }

  function pageMeta(id) {
    return (
      {
        dashboard: 'Dashboard',
        quotes: 'Quotations',
        clients: 'Clients',
        products: 'Catalogue',
        designer: 'Form Designer',
        settings: 'Company Settings'
      }[id] || 'Dashboard'
    );
  }

  function skeletonAuditHtml(count = 4) {
    return `<div class="audit-list">${Array.from({ length: count })
      .map(
        () => `<div class="skel-audit-row">
          <div class="skel skel-line w60"></div>
          <div class="skel skel-line sm" style="width:72px"></div>
        </div>`
      )
      .join('')}</div>`;
  }

  function skeletonTableHtml(rows = 3) {
    return `<div class="card card-flush">${Array.from({ length: rows })
      .map(
        () => `<div class="skel-row">
          <div class="skel skel-line w80"></div>
          <div class="skel skel-line w60"></div>
          <div class="skel skel-line w40"></div>
          <div class="skel skel-line w60"></div>
        </div>`
      )
      .join('')}</div>`;
  }

  function switchCompany(nextCo) {
    if (!COMPANIES.includes(nextCo) || company === nextCo) return;
    company = nextCo;
    quoteStatusFilter = '';
    quoteSearchTerm = '';
    productSearchTerm = '';
    clientSearchTerm = '';
    closeMoreDropup();
    document.documentElement.dataset.theme = company;
    const tm = document.querySelector('meta[name="theme-color"]');
    if (tm) tm.content = company === 'green-gallery' ? '#0e3d2b' : '#173c9c';

    // Slide the metallic pill smoothly and show brief skeletal refresh before revealing new workspace.
    const track = $('.ws-pill-track');
    if (track) {
      track.dataset.active = company;
      $$('.ws-pill-btn', track).forEach((b) => {
        const active = b.dataset.switchCo === company;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      const mainEl = $('#main');
      if (mainEl && page === 'dashboard') {
        mainEl.innerHTML = `<div class="skel-stack" style="margin-bottom:18px"><div class="skel skel-line sm" style="width:90px"></div><div class="skel skel-line lg" style="width:210px"></div></div>${skeletonTableHtml(4)}`;
      }
      setTimeout(() => {
        refreshShellDataOnly();
        toast(`${companyData().name} workspace`);
      }, 190);
      return;
    }
    render();
    toast(`${companyData().name} workspace`);
  }

  let moreDropupStack = null;
  let moreBackdropEl = null;

  function closeMoreDropup() {
    if (!moreDropupStack) return;
    const stack = moreDropupStack;
    const back = moreBackdropEl;
    moreDropupStack = null;
    moreBackdropEl = null;
    const moreBtn = $('#mnavMoreBtn');
    if (moreBtn) moreBtn.setAttribute('aria-expanded', 'false');
    const pills = $$('.more-pill', stack);
    pills.forEach((pill, i) => {
      pill.style.animationDelay = `${(pills.length - 1 - i) * 28}ms`;
      pill.classList.add('closing');
    });
    if (back) back.style.opacity = '0';
    setTimeout(() => {
      stack.remove();
      back?.remove();
    }, 240);
  }

  function toggleMoreDropup(anchorBtn) {
    if (moreDropupStack) {
      closeMoreDropup();
      return;
    }
    closeMenus();
    closeAllDropdowns();
    const qCnt = db.quotes.filter((q) => q.company === company).length;
    const cCnt = db.clients.filter((x) => x.company === company).length;
    const pCnt = db.products.filter((x) => x.company === company).length;

    const back = document.createElement('div');
    back.className = 'more-backdrop';
    back.onclick = closeMoreDropup;

    const stack = document.createElement('div');
    stack.className = 'more-dropup-stack';
    stack.setAttribute('role', 'menu');

    // column-reverse stacks index 0 right above the More button, rising upward one by one!
    const items = [
      { page: 'quotes', icon: 'file', label: 'Quotations', cnt: qCnt },
      { page: 'clients', icon: 'users', label: 'Clients', cnt: cCnt },
      { page: 'products', icon: 'box', label: 'Catalogue', cnt: pCnt },
      { page: 'designer', icon: 'sliders', label: 'Form Designer', cnt: 0 },
      { action: 'search', icon: 'search', label: 'Quick Search', cnt: 0 }
    ];

    stack.innerHTML = items
      .map(
        (it, idx) => `<button type="button" role="menuitem" class="more-pill ${it.page && page === it.page ? 'active' : ''}" style="animation-delay:${idx * 38}ms" ${it.page ? `data-du-page="${it.page}"` : 'data-du-cmd'}>
          ${ic(it.icon, 'ic-sm')}
          <span>${esc(it.label)}</span>
          ${it.cnt ? `<span class="more-pill-cnt">${it.cnt}</span>` : ''}
        </button>`
      )
      .join('');

    document.body.append(back, stack);
    moreDropupStack = stack;
    moreBackdropEl = back;
    anchorBtn?.setAttribute('aria-expanded', 'true');

    $$('[data-du-page]', stack).forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        closeMoreDropup();
        navigateTo(b.dataset.duPage);
      };
    });
    const cmdDu = $('[data-du-cmd]', stack);
    if (cmdDu) {
      cmdDu.onclick = (e) => {
        e.stopPropagation();
        closeMoreDropup();
        openCommandPalette();
      };
    }
  }

  let pageAnimDir = '';
  let navTransitioning = false;
  function navigateTo(nextPage, dir = '') {
    if (!PAGE_ORDER.includes(nextPage) || navTransitioning) return;
    if (nextPage === page) return;
    const oldIdx = PAGE_ORDER.indexOf(page);
    const newIdx = PAGE_ORDER.indexOf(nextPage);
    const resolvedDir = dir || (newIdx > oldIdx ? 'left' : 'right');
    const mainEl = $('#main');
    if (mainEl && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      navTransitioning = true;
      mainEl.classList.remove('page-enter', 'page-enter-left', 'page-enter-right');
      mainEl.classList.add(resolvedDir === 'left' ? 'page-exit-left' : 'page-exit-right');
      setTimeout(() => {
        pageAnimDir = resolvedDir;
        page = nextPage;
        navTransitioning = false;
        window.scrollTo({ top: 0, behavior: 'instant' });
        refreshDockAndNav();
        renderPage();
      }, 115);
      return;
    }
    pageAnimDir = resolvedDir;
    page = nextPage;
    window.scrollTo({ top: 0, behavior: 'instant' });
    render();
  }

  function activeDockSlot() {
    if (['quotes', 'clients', 'products', 'designer'].includes(page)) return 0;
    if (page === 'settings') return 2;
    return 1;
  }

  function positionDockThumb(slotIdx, dragOffsetPx = null) {
    const thumb = $('.mnav-thumb');
    const pill = $('.mobile-dock-pill');
    if (!thumb || !pill) return;
    const btns = $$('.mnav-btn', pill);
    const targetBtn = btns[Math.max(0, Math.min(2, slotIdx))];
    if (!targetBtn) return;
    // Measure actual button geometry so active pill stays pixel-centered on every screen & page!
    if (targetBtn.offsetWidth > 0) {
      thumb.style.width = `${targetBtn.offsetWidth}px`;
    }
    if (dragOffsetPx !== null) {
      const maxOffset = Math.max(0, pill.clientWidth - 12 - (thumb.offsetWidth || targetBtn.offsetWidth));
      thumb.style.transform = `translate3d(${Math.max(0, Math.min(maxOffset, dragOffsetPx))}px, 0, 0)`;
    } else {
      thumb.style.transform = `translate3d(${Math.max(0, targetBtn.offsetLeft - 6)}px, 0, 0)`;
    }
  }

  function refreshDockAndNav() {
    const items = navItems();
    const inMore = ['quotes', 'clients', 'products', 'designer'].includes(page);
    const crumb = $('.topbar-crumb strong');
    if (crumb) crumb.textContent = pageMeta(page);
    const tnq = $('#topNewQuote');
    if (tnq) tnq.style.display = page !== 'dashboard' ? '' : 'none';
    $$('.nav-item').forEach((btn) => {
      const item = items.find((n) => n.id === btn.dataset.page);
      if (!item) return;
      const oldBadge = btn.querySelector('.nav-badge');
      if (item.badge) {
        if (oldBadge) oldBadge.textContent = item.badge;
        else btn.insertAdjacentHTML('beforeend', `<span class="nav-badge">${item.badge}</span>`);
      } else if (oldBadge) oldBadge.remove();
      const active = page === item.id;
      btn.classList.toggle('active', active);
      if (active) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });
    const btns = $$('.mobile-dock-pill .mnav-btn');
    if (btns.length === 3) {
      btns[0].classList.toggle('active', inMore);
      btns[1].classList.toggle('active', page === 'dashboard');
      btns[2].classList.toggle('active', page === 'settings');
    }
    positionDockThumb(activeDockSlot());
  }

  function refreshShellDataOnly() {
    const coName = companyData().name;
    const crest = company === 'green-gallery' ? 'GG' : 'A';
    $$('.brand-mark-txt').forEach((el) => { el.textContent = crest; });
    const sub = $('.sidebar .brand-sub');
    if (sub) sub.textContent = coName;
    const coCrumb = $('.topbar .co-crumb');
    if (coCrumb) coCrumb.textContent = coName;
    const crumb = $('.topbar-crumb strong');
    if (crumb) crumb.textContent = pageMeta(page);
    const items = navItems();
    $$('.nav-item').forEach((btn) => {
      const item = items.find((n) => n.id === btn.dataset.page);
      if (!item) return;
      const oldBadge = btn.querySelector('.nav-badge');
      if (item.badge) {
        if (oldBadge) oldBadge.textContent = item.badge;
        else btn.insertAdjacentHTML('beforeend', `<span class="nav-badge">${item.badge}</span>`);
      } else if (oldBadge) {
        oldBadge.remove();
      }
      const active = page === item.id;
      btn.classList.toggle('active', active);
      if (active) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });
    renderPage();
  }

  function shell() {
    document.documentElement.dataset.theme = company;
    const tm = document.querySelector('meta[name="theme-color"]');
    if (tm) tm.content = company === 'green-gallery' ? '#0e3d2b' : '#173c9c';
    const items = navItems();
    const online = navigator.onLine;
    const coName = companyData().name;
    const crest = company === 'green-gallery' ? 'GG' : 'A';
    const inMore = ['quotes', 'clients', 'products', 'designer'].includes(page);

    $('#app').innerHTML = `<div class="app-shell">
      <aside class="sidebar" aria-label="Primary navigation">
        <div class="sidebar-brand">
          <div class="brand-mark"><span class="brand-mark-txt">${crest}</span></div>
          <div class="brand-text">
            <div class="brand-name">QuoteDesk</div>
            <div class="brand-sub">${esc(coName)}</div>
          </div>
        </div>

        <div class="nav-section-lbl">Workspace</div>
        <nav class="nav-group">
          ${items
            .map(
              (n) => `<button type="button" class="nav-item ${page === n.id ? 'active' : ''}" data-page="${n.id}" ${page === n.id ? 'aria-current="page"' : ''}>
                ${ic(n.icon)}<span>${n.label}</span>
                ${n.badge ? `<span class="nav-badge">${n.badge}</span>` : ''}
              </button>`
            )
            .join('')}
        </nav>

        <div class="sidebar-foot">
          <div class="sidebar-storage">
            ${ic('shield', 'ic-sm')}
            <span>${cloudUser ? `Signed in as ${esc(cloudUser.name)} (${esc(cloudUser.role)}). Sync ready.` : 'Local mode. Sign in under Settings for secure cloud sync.'}</span>
          </div>
        </div>
      </aside>

      <div class="content-col">
        <header class="topbar">
          <div class="topbar-left">
            <div class="topbar-brand-mobile">
              <div class="brand-mark" style="width:30px;height:30px;border-radius:8px"><span class="brand-mark-txt" style="font-size:12px">${crest}</span></div>
              <span>QuoteDesk</span>
            </div>
            <div class="topbar-crumb">
              <span class="co-crumb">${esc(coName)}</span>
              ${ic('chevRight', 'ic-sm')}
              <strong>${pageMeta(page)}</strong>
            </div>
          </div>
          <div class="topbar-right">
            <span class="live-clock" id="liveClock">${esc(clockText())}</span>
            <button type="button" class="cmd-trigger" id="openCmdPalette" aria-label="Quick search">
              ${ic('search', 'ic-sm')}
              <span class="cmd-txt">Quick search…</span>
              <span class="cmd-kbd">Ctrl K</span>
            </button>
            ${page !== 'dashboard' ? `<button type="button" class="btn btn-primary btn-sm" id="topNewQuote">${ic('plus', 'ic-sm')}<span class="btn-lbl-txt">New quote</span></button>` : `<button type="button" class="btn btn-primary btn-sm" id="topNewQuote" style="display:none">${ic('plus', 'ic-sm')}<span class="btn-lbl-txt">New quote</span></button>`}
          </div>
        </header>

        <div class="offline-banner ${online ? 'hide' : ''}" id="offlineBanner" role="status">
          ${ic('alert', 'ic-sm')}<span>Working offline — changes are saved safely on this device</span>
        </div>

        <div class="ws-rail" aria-label="Company workspace switcher">
          <div class="ws-pill-track" data-active="${company}" role="tablist" aria-label="Switch company workspace">
            <div class="ws-pill-thumb" aria-hidden="true"></div>
            <button type="button" class="ws-pill-btn ${company === 'alliance' ? 'active' : ''}" data-switch-co="alliance" role="tab" aria-selected="${company === 'alliance'}" ${!isCompanyAllowed('alliance') ? 'disabled title="No access to Alliance"' : ''}>Alliance</button>
            <button type="button" class="ws-pill-btn ${company === 'green-gallery' ? 'active' : ''}" data-switch-co="green-gallery" role="tab" aria-selected="${company === 'green-gallery'}" ${!isCompanyAllowed('green-gallery') ? 'disabled title="No access to Green Gallery"' : ''}>Green Gallery</button>
          </div>
        </div>

        <main class="main" id="main"></main>
      </div>
    </div>
    <div class="mobile-dock-wrap" aria-label="Mobile navigation">
      <div class="mobile-dock-inner">
        <nav class="mobile-dock-pill" id="mobileDockPill">
          <div class="mnav-thumb" aria-hidden="true"></div>
          <button type="button" class="mnav-btn ${inMore ? 'active' : ''}" id="mnavMoreBtn" aria-haspopup="menu" aria-expanded="false">
            ${ic('more')}<span>More</span>
          </button>
          <button type="button" class="mnav-btn ${page === 'dashboard' ? 'active' : ''}" data-page="dashboard">
            ${ic('home')}<span>Home</span>
          </button>
          <button type="button" class="mnav-btn ${page === 'settings' ? 'active' : ''}" data-page="settings">
            ${ic('settings')}<span>Settings</span>
          </button>
        </nav>
        <button type="button" class="mnav-fab-out" id="mobileNewFab" aria-label="New quotation">
          ${ic('plus')}
        </button>
      </div>
    </div>`;

    $$('[data-switch-co]').forEach((b) => {
      b.onclick = () => {
        if (!isCompanyAllowed(b.dataset.switchCo)) {
          toast('You do not have access to that workspace.', 'warn');
          return;
        }
        switchCompany(b.dataset.switchCo);
      };
    });
    $$('[data-page]').forEach((b) => {
      b.onclick = () => {
        closeMoreDropup();
        navigateTo(b.dataset.page);
      };
    });
    const tnq = $('#topNewQuote');
    if (tnq) tnq.onclick = () => quoteModal();
    const fab = $('#mobileNewFab');
    if (fab) fab.onclick = () => { closeMoreDropup(); quoteModal(); };
    const moreBtn = $('#mnavMoreBtn');
    if (moreBtn) moreBtn.onclick = (e) => { e.stopPropagation(); toggleMoreDropup(moreBtn); };
    const cmdBtn = $('#openCmdPalette');
    if (cmdBtn) cmdBtn.onclick = openCommandPalette;
    bindSwipeGestures();
    bindNavDockScrub();
    renderPage();
    requestAnimationFrame(() => positionDockThumb(activeDockSlot()));
    setTimeout(() => positionDockThumb(activeDockSlot()), 80);
  }

  function pageHead(eyebrow, title, sub, actionsHtml = '') {
    return `<div class="page-head">
      <div>
        <div class="page-eyebrow">${esc(eyebrow)}</div>
        <h1>${esc(title)}</h1>
        <p class="page-sub">${esc(sub)}</p>
      </div>
      ${actionsHtml ? `<div class="actions">${actionsHtml}</div>` : ''}
    </div>`;
  }

  function renderPage() {
    const m = $('#main');
    if (!m) return;
    document.title = `${pageMeta(page)} — ${companyData().name} | QuoteDesk`;
    m.classList.remove('page-exit-left', 'page-exit-right', 'page-enter', 'page-enter-left', 'page-enter-right');
    if (page === 'dashboard') m.innerHTML = dashboardPage();
    else if (page === 'quotes') m.innerHTML = quotesPage();
    else if (page === 'clients') m.innerHTML = clientsPage();
    else if (page === 'products') m.innerHTML = productsPage();
    else if (page === 'designer') m.innerHTML = designerPage();
    else if (page === 'settings') m.innerHTML = settingsPage();
    void m.offsetWidth;
    const cls = pageAnimDir === 'left' ? 'page-enter-left' : pageAnimDir === 'right' ? 'page-enter-right' : 'page-enter';
    m.classList.add(cls);
    pageAnimDir = '';
    setTimeout(() => m.classList.remove('page-enter', 'page-enter-left', 'page-enter-right'), 360);
    bindPage();
    requestAnimationFrame(() => positionDockThumb(activeDockSlot()));
  }

  /* =========================================================================
     1. Dashboard Screen
     ========================================================================= */
  function buildTrendBuckets(quotes) {
    const now = new Date();
    const buckets = [];
    for (let offset = 5; offset >= 0; offset--) {
      const dt = new Date(now.getFullYear(), now.getMonth() - offset, 1);
      const key = `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`;
      const label = dt.toLocaleDateString('en-IN', { month: 'short' });
      buckets.push({ key, label, value: 0, count: 0 });
    }
    const map = new Map(buckets.map((b) => [b.key, b]));
    for (const q of quotes) {
      const d = new Date(q.created);
      if (Number.isNaN(d.getTime())) continue;
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      const b = map.get(key);
      if (b) {
        b.value += Number(q.total) || 0;
        b.count += 1;
      }
    }
    const maxVal = Math.max(0, ...buckets.map((b) => b.value));
    return { buckets, maxVal };
  }

  function dashboardPage() {
    const co = companyData();
    const qs = db.quotes.filter((q) => q.company === company);
    const totalVal = qs.reduce((s, q) => s + (Number(q.total) || 0), 0);
    const accepted = qs.filter((q) => q.status === 'Accepted');
    const acceptedVal = accepted.reduce((s, q) => s + (Number(q.total) || 0), 0);
    const pending = qs.filter((q) => ['Pending', 'Sent'].includes(normalizeStatus(q.status)));
    const pendingVal = pending.reduce((s, q) => s + (Number(q.total) || 0), 0);
    const overdueCount = pending.filter((q) => {
      if (!q.due) return false;
      const todayStr = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
      return q.due < todayStr;
    }).length;
    const avgVal = qs.length ? totalVal / qs.length : 0;
    const winRate = qs.length ? Math.round((accepted.length / qs.length) * 100) : 0;
    const valShare = totalVal > 0 ? Math.min(100, Math.round((acceptedVal / totalVal) * 100)) : 0;

    const hr = new Date().getHours();
    const greet = hr < 12 ? 'Good morning' : hr < 17 ? 'Good afternoon' : 'Good evening';
    const recent = [...qs].sort((a, b) => String(b.created || '').localeCompare(String(a.created || ''))).slice(0, 5);
    const trend = buildTrendBuckets(qs);

    const dist = STATUSES.map((st) => {
      const list = qs.filter((q) => normalizeStatus(q.status) === st);
      return {
        status: st,
        count: list.length,
        value: list.reduce((s, q) => s + (Number(q.total) || 0), 0),
        pct: qs.length ? (list.length / qs.length) * 100 : 0
      };
    });

    return `${pageHead(
      'Overview',
      greet,
      `${co.name} · ${co.state || 'India'}`,
      `<button type="button" class="btn btn-primary" id="newQuote">${ic('plus', 'ic-sm')}<span>New quotation</span></button>`
    )}

    <div class="kpi-strip">
      <div class="kpi-cell anchor">
        <div class="kpi-label"><span>Quotation Value</span><span>${ic('wallet', 'ic-sm')}</span></div>
        <div class="kpi-num">${money(totalVal)}</div>
        <div class="kpi-sub">${valShare}% accepted · incl. GST</div>
        <div class="kpi-meter" role="progressbar" aria-valuenow="${valShare}" aria-valuemin="0" aria-valuemax="100">
          <div class="kpi-meter-fill" style="width:${valShare}%"></div>
        </div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-label"><span>Quotes Issued</span></div>
        <div class="kpi-num">${qs.length}</div>
        <div class="kpi-sub">Avg. ${moneyCompact(avgVal)}</div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-label"><span>Accepted</span></div>
        <div class="kpi-num">${accepted.length}</div>
        <div class="kpi-sub">${winRate}% · ${moneyCompact(acceptedVal)}</div>
      </div>
      <div class="kpi-cell">
        <div class="kpi-label"><span>Pending</span></div>
        <div class="kpi-num">${pending.length}</div>
        <div class="kpi-sub">${overdueCount ? `<span style="color:var(--bad);font-weight:600">${overdueCount} overdue</span> · ` : ''}${moneyCompact(pendingVal)}</div>
      </div>
    </div>

    <div class="dash-grid">
      <section class="card card-flush">
        <div class="card-head">
          <h3>Recent Quotations</h3>
          <button type="button" class="btn btn-sm btn-ghost" id="viewAll"><span>View all</span>${ic('chevRight', 'ic-sm')}</button>
        </div>
        ${
          recent.length
            ? `<div class="desktop-table-wrap table-wrap">
                <table class="data-table">
                  <thead><tr><th>Quote</th><th>Client</th><th class="num">Amount</th><th>Status</th><th></th></tr></thead>
                  <tbody>
                    ${recent
                      .map((q) => {
                        const st = normalizeStatus(q.status);
                        return `<tr class="clickable" data-preview="${esc(q.id)}">
                          <td style="white-space:nowrap"><div class="cell-primary tnum">${esc(q.id)}</div><div class="cell-sub tnum">${fmtDate(q.created)}</div></td>
                          <td style="min-width:135px"><div class="cell-primary">${esc(q.clientCompany || q.clientName || '—')}</div>${dueMeta(q)}</td>
                          <td class="num" style="white-space:nowrap"><strong>${money(q.total)}</strong></td>
                          <td><span class="pill ${esc(st)}">${esc(st)}</span></td>
                          <td><button type="button" class="btn btn-icon sm btn-ghost" title="Actions" data-qmenu="${esc(q.id)}">${ic('more', 'ic-sm')}</button></td>
                        </tr>`;
                      })
                      .join('')}
                  </tbody>
                </table>
              </div>
              <div class="m-cards">
                ${recent
                  .map((q) => {
                    const st = normalizeStatus(q.status);
                    return `<div class="swipe-wrap">
                      <div class="swipe-actions">
                        <button type="button" class="swipe-act-btn edit" data-editquote="${esc(q.id)}">${ic('edit', 'ic-sm')}<span>Edit</span></button>
                        <button type="button" class="swipe-act-btn del" data-delquote="${esc(q.id)}">${ic('trash', 'ic-sm')}<span>Delete</span></button>
                      </div>
                      <div class="m-card swipe-card" data-preview="${esc(q.id)}">
                        <div class="m-card-top">
                          <div>
                            <div class="m-card-title">${esc(q.clientCompany || q.clientName || '—')}</div>
                            <div class="m-card-sub tnum">${esc(q.id)} · ${fmtDate(q.created)}</div>
                            ${dueMeta(q)}
                          </div>
                          <span class="pill ${esc(st)}">${esc(st)}</span>
                        </div>
                        <div class="m-card-meta">
                          <span class="m-card-amt">${money(q.total)}</span>
                          <button type="button" class="btn btn-icon sm btn-ghost" data-qmenu="${esc(q.id)}" aria-label="More actions">${ic('more', 'ic-sm')}</button>
                        </div>
                      </div>
                    </div>`;
                  })
                  .join('')}
              </div>`
            : `<div class="empty-state">
                <div class="empty-ic">${ic('file', 'ic-lg')}</div>
                <h3>No quotations yet</h3>
                <p>Create your first ${esc(co.name)} quotation to begin.</p>
                <button type="button" class="btn btn-primary btn-sm" id="emptyNewQuote">${ic('plus', 'ic-sm')}Create quotation</button>
              </div>`
        }
      </section>

      <section class="card">
        <div class="card-head">
          <h3>Status Overview</h3>
        </div>
        ${
          qs.length
            ? `<div class="dist-bar" aria-label="Quotation status distribution">
                ${dist.filter((d) => d.count > 0).map((d) => `<div class="dist-seg ${d.status}" style="width:${d.pct}%" title="${d.status}: ${d.count}"></div>`).join('')}
              </div>`
            : `<div class="dist-bar"></div>`
        }
        <div class="dist-list">
          ${dist
            .map(
              (d) => `<div class="dist-row" data-jump-status="${d.status}" role="button" tabindex="0">
                <span class="dist-sw ${d.status}"></span>
                <span class="dist-name">${d.status}</span>
                <span class="dist-count">${d.count}</span>
                <span class="dist-amt">${moneyCompact(d.value)}</span>
              </div>`
            )
            .join('')}
        </div>
      </section>
    </div>

    <section class="card" style="margin-top:16px">
      <div class="card-head">
        <div>
          <h3>6-Month Trend</h3>
          <div class="card-head-sub">Monthly quotation totals for ${esc(co.name)}</div>
        </div>
        <span class="chip brand tnum">${moneyCompact(trend.buckets.reduce((s, b) => s + b.value, 0))}</span>
      </div>
      <div class="trend-bars" role="img" aria-label="Six month quotation value bar chart">
        ${trend.buckets
          .map((b) => {
            const pct = trend.maxVal > 0 ? Math.max(b.value > 0 ? 12 : 4, Math.round((b.value / trend.maxVal) * 100)) : 4;
            return `<div class="trend-col" title="${esc(b.label)}: ${b.count} quote(s) · ${money(b.value)}">
              <span class="trend-val-lbl">${b.value > 0 ? moneyCompact(b.value) : '—'}</span>
              <div class="trend-bar-wrap">
                <div class="trend-bar ${b.value > 0 ? 'has-val' : ''}" style="height:${pct}%"></div>
              </div>
            </div>`;
          })
          .join('')}
      </div>
      <div class="trend-months-row">
        ${trend.buckets.map((b) => `<span class="trend-month-lbl">${esc(b.label)}</span>`).join('')}
      </div>
    </section>`;
  }

  /* =========================================================================
     2. Quotations History Screen
     ========================================================================= */
  function getFilteredQuotes() {
    const term = quoteSearchTerm.trim().toLowerCase();
    const list = db.quotes.filter((q) => {
      if (q.company !== company) return false;
      if (quoteStatusFilter && q.status !== quoteStatusFilter) return false;
      if (!term) return true;
      const hay = [q.id, q.clientCompany, q.clientName, q.subject, q.status, q.clientGstin, q.clientEmail]
        .join(' ')
        .toLowerCase();
      return hay.includes(term);
    });
    if (quoteSort === 'oldest') list.sort((a, b) => String(a.created || '').localeCompare(String(b.created || '')));
    else if (quoteSort === 'highest') list.sort((a, b) => (Number(b.total) || 0) - (Number(a.total) || 0));
    else if (quoteSort === 'lowest') list.sort((a, b) => (Number(a.total) || 0) - (Number(b.total) || 0));
    else if (quoteSort === 'client')
      list.sort((a, b) => String(a.clientCompany || a.clientName || '').localeCompare(String(b.clientCompany || b.clientName || '')));
    else list.sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')));
    return list;
  }

  function quotesPage() {
    const all = db.quotes.filter((q) => q.company === company);
    const filtered = getFilteredQuotes();
    const counts = { '': all.length };
    for (const st of STATUSES) counts[st] = all.filter((q) => q.status === st).length;

    return `${pageHead(
      'Quotation Management',
      'Quotations',
      `Search, sort, update statuses and export quotations for ${companyData().name}.`,
      `<button type="button" class="btn" id="csv">${ic('download', 'ic-sm')}<span>Export CSV</span></button>
       <button type="button" class="btn btn-primary" id="newQuote">${ic('plus', 'ic-sm')}<span>New quotation</span></button>`
    )}

    <div class="filter-tabs" role="tablist" aria-label="Filter by status">
      ${[['', 'All'], ...STATUSES.map((s) => [s, s])]
        .map(
          ([val, lbl]) => `<button type="button" class="ftab ${quoteStatusFilter === val ? 'active' : ''}" data-status-tab="${val}" role="tab" aria-selected="${quoteStatusFilter === val}">
            <span>${lbl}</span><span class="ftab-cnt">${counts[val]}</span>
          </button>`
        )
        .join('')}
    </div>

    <div class="toolbar">
      <div class="toolbar-group">
        <div class="search-box">
          <span class="search-ic">${ic('search', 'ic-sm')}</span>
          <input class="search-input" id="qsearch" value="${esc(quoteSearchTerm)}" placeholder="Search ID, client, subject or GSTIN…">
          ${quoteSearchTerm ? `<button type="button" class="search-clear" id="qsearchClear" aria-label="Clear search">${ic('x', 'ic-sm')}</button>` : ''}
        </div>
        <select class="select-ctrl" id="qSort" aria-label="Sort quotations">
          <option value="newest" ${quoteSort === 'newest' ? 'selected' : ''}>Newest first</option>
          <option value="oldest" ${quoteSort === 'oldest' ? 'selected' : ''}>Oldest first</option>
          <option value="highest" ${quoteSort === 'highest' ? 'selected' : ''}>Highest amount</option>
          <option value="lowest" ${quoteSort === 'lowest' ? 'selected' : ''}>Lowest amount</option>
          <option value="client" ${quoteSort === 'client' ? 'selected' : ''}>Client A–Z</option>
        </select>
      </div>
    </div>

    <section class="card card-flush" id="quotesContainer">${quotesContentHtml(filtered)}</section>`;
  }

  function quotesContentHtml(qs) {
    const sum = qs.reduce((s, q) => s + (Number(q.total) || 0), 0);
    if (!qs.length) {
      return `<div class="empty-state">
        <div class="empty-ic">${ic('search', 'ic-lg')}</div>
        <h3>No matching quotations</h3>
        <p>${quoteSearchTerm || quoteStatusFilter ? 'Try clearing your search or choosing a different status filter.' : 'Create your first quotation to start building your history.'}</p>
        ${quoteSearchTerm || quoteStatusFilter ? `<button type="button" class="btn btn-sm" id="clearQuoteFilters">Reset filters</button>` : `<button type="button" class="btn btn-primary btn-sm" id="emptyNewQuote">${ic('plus', 'ic-sm')}New quotation</button>`}
      </div>`;
    }
    return `<div class="summary-strip">
      <span>Showing <strong>${qs.length}</strong> ${qs.length === 1 ? 'quotation' : 'quotations'}</span>
      <span>Combined value: <strong>${money(sum)}</strong></span>
    </div>
    <div class="desktop-table-wrap table-wrap">
      <table class="data-table">
        <thead>
          <tr><th>Quote ID</th><th>Client</th><th>Date</th><th>Valid Until</th><th class="num">Amount</th><th>Status</th><th></th></tr>
        </thead>
        <tbody>
          ${qs
            .map(
              (q) => `<tr class="clickable" data-preview="${esc(q.id)}">
                <td><div class="cell-primary tnum">${esc(q.id)}</div>${q.subject ? `<div class="cell-sub">${esc(q.subject)}</div>` : ''}</td>
                <td><div class="cell-primary">${esc(q.clientCompany || q.clientName || '—')}</div>${q.clientState ? `<div class="cell-sub">${esc(q.clientState)}</div>` : ''}</td>
                <td class="tnum" style="white-space:nowrap">${fmtDate(q.created)}</td>
                <td class="tnum" style="white-space:nowrap">${q.due ? `<div>${fmtDate(q.due)}</div>${dueMeta(q)}` : '—'}</td>
                <td class="num"><strong>${money(q.total)}</strong></td>
                <td>
                  <select class="status-sel ${esc(q.status)}" data-status-id="${esc(q.id)}" aria-label="Change status for ${esc(q.id)}">
                    ${STATUSES.map((s) => `<option ${q.status === s ? 'selected' : ''}>${s}</option>`).join('')}
                  </select>
                </td>
                <td>
                  <div class="row-actions">
                    <button type="button" class="btn btn-icon sm btn-ghost" title="Edit" data-editquote="${esc(q.id)}">${ic('edit', 'ic-sm')}</button>
                    <button type="button" class="btn btn-icon sm btn-ghost" title="More actions" data-qmenu="${esc(q.id)}">${ic('more', 'ic-sm')}</button>
                  </div>
                </td>
              </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>
    <div class="m-cards">
      ${qs
        .map((q) => {
          const st = normalizeStatus(q.status);
          return `<div class="swipe-wrap">
            <div class="swipe-actions">
              <button type="button" class="swipe-act-btn edit" data-editquote="${esc(q.id)}">${ic('edit', 'ic-sm')}<span>Edit</span></button>
              <button type="button" class="swipe-act-btn del" data-delquote="${esc(q.id)}">${ic('trash', 'ic-sm')}<span>Delete</span></button>
            </div>
            <div class="m-card swipe-card" data-preview="${esc(q.id)}">
              <div class="m-card-top">
                <div style="min-width:0">
                  <div class="m-card-title">${esc(q.clientCompany || q.clientName || '—')}</div>
                  <div class="m-card-sub tnum">${esc(q.id)}${q.subject ? ' · ' + esc(q.subject) : ''}</div>
                  ${dueMeta(q)}
                </div>
                <button type="button" class="btn btn-icon sm btn-ghost" data-qmenu="${esc(q.id)}" aria-label="Actions">${ic('more', 'ic-sm')}</button>
              </div>
              <div class="m-card-meta">
                <span class="m-card-amt">${money(q.total)}</span>
                <select class="status-sel ${esc(st)}" data-status-id="${esc(q.id)}" aria-label="Change status">
                  ${STATUSES.map((s) => `<option ${st === s ? 'selected' : ''}>${s}</option>`).join('')}
                </select>
              </div>
              <div class="m-card-foot">
                <span class="field-hint tnum">${fmtDate(q.created)}${q.due ? ' · Due ' + fmtDate(q.due) : ''}</span>
                <button type="button" class="btn btn-sm btn-soft" data-preview-btn="${esc(q.id)}">Open</button>
              </div>
            </div>
          </div>`;
        })
        .join('')}
    </div>`;
  }

  /* =========================================================================
     3. Clients Screen
     ========================================================================= */
  function getFilteredClients() {
    const term = clientSearchTerm.trim().toLowerCase();
    return db.clients
      .filter((c) => c.company === company)
      .filter((c) => {
        if (!term) return true;
        return [c.companyName, c.name, c.contactPerson, c.email, c.phone, c.gstin, c.state, c.address]
          .join(' ')
          .toLowerCase()
          .includes(term);
      })
      .sort((a, b) => String(a.companyName || a.name || '').localeCompare(String(b.companyName || b.name || '')));
  }

  function clientStatsMap() {
    const map = new Map();
    for (const q of db.quotes) {
      if (q.company !== company) continue;
      const key = String(q.clientCompany || q.clientName || '').trim().toLowerCase();
      if (!key) continue;
      const cur = map.get(key) || { count: 0, total: 0 };
      cur.count += 1;
      cur.total += Number(q.total) || 0;
      map.set(key, cur);
    }
    return map;
  }

  function clientsPage() {
    const list = getFilteredClients();
    return `${pageHead(
      'Contacts',
      'Clients',
      `Manage saved clients and billing details for ${companyData().name}.`,
      `<button type="button" class="btn btn-primary" id="addClient">${ic('plus', 'ic-sm')}<span>Add client</span></button>`
    )}
    <div class="toolbar">
      <div class="search-box">
        <span class="search-ic">${ic('search', 'ic-sm')}</span>
        <input class="search-input" id="clientSearch" value="${esc(clientSearchTerm)}" placeholder="Search company, phone, email or GSTIN…">
        ${clientSearchTerm ? `<button type="button" class="search-clear" id="clientClear" aria-label="Clear search">${ic('x', 'ic-sm')}</button>` : ''}
      </div>
      <span class="chip">${list.length} ${list.length === 1 ? 'client' : 'clients'}</span>
    </div>
    <section class="card card-flush" id="clientsContainer">${clientsContentHtml(list)}</section>`;
  }

  function clientsContentHtml(list) {
    if (!list.length) {
      return `<div class="empty-state">
        <div class="empty-ic">${ic('users', 'ic-lg')}</div>
        <h3>${clientSearchTerm ? 'No matching clients' : 'No clients saved yet'}</h3>
        <p>${clientSearchTerm ? 'Adjust your search to find a client.' : 'Save client billing details, state, and GSTIN for faster quotation creation.'}</p>
        ${clientSearchTerm ? '' : `<button type="button" class="btn btn-primary btn-sm" id="emptyAddClient">${ic('plus', 'ic-sm')}Add client</button>`}
      </div>`;
    }
    const stats = clientStatsMap();
    return `<div class="desktop-table-wrap table-wrap">
      <table class="data-table">
        <thead><tr><th>Client</th><th>Contact</th><th>State / GSTIN</th><th class="num">Quotes</th><th class="num">Value</th><th></th></tr></thead>
        <tbody>
          ${list
            .map((c) => {
              const name = c.companyName || c.name || '—';
              const st = stats.get(name.trim().toLowerCase()) || { count: 0, total: 0 };
              return `<tr>
                <td>
                  <div class="cell-flex">
                    <div class="monogram">${esc(initials(name))}</div>
                    <div style="min-width:0">
                      <div class="cell-primary">${esc(name)}</div>
                      ${c.contactPerson ? `<div class="cell-sub">${esc(c.contactPerson)}</div>` : c.address ? `<div class="cell-sub">${esc(c.address)}</div>` : ''}
                    </div>
                  </div>
                </td>
                <td>
                  <div>${esc(c.email || '—')}</div>
                  ${c.phone ? `<div class="cell-sub tnum">${esc(c.phone)}</div>` : ''}
                </td>
                <td>
                  <div>${esc(c.state || '—')}</div>
                  ${c.gstin ? `<div class="cell-sub tnum">${esc(c.gstin)}</div>` : ''}
                </td>
                <td class="num">${st.count}</td>
                <td class="num"><strong>${st.total ? moneyCompact(st.total) : '—'}</strong></td>
                <td><div class="row-actions">
                  <button type="button" class="btn btn-sm btn-soft" data-quoteclient="${esc(c.id)}" title="New quote for client">${ic('plus', 'ic-sm')}Quote</button>
                  <button type="button" class="btn btn-icon sm btn-ghost" data-editclient="${esc(c.id)}" title="Edit">${ic('edit', 'ic-sm')}</button>
                  <button type="button" class="btn btn-icon sm btn-ghost" style="color:var(--bad)" data-delclient="${esc(c.id)}" title="Delete">${ic('trash', 'ic-sm')}</button>
                </div></td>
              </tr>`;
            })
            .join('')}
        </tbody>
      </table>
    </div>
    <div class="m-cards">
      ${list
        .map((c) => {
          const name = c.companyName || c.name || '—';
          const st = stats.get(name.trim().toLowerCase()) || { count: 0, total: 0 };
          return `<div class="m-card">
            <div class="m-card-top">
              <div class="cell-flex">
                <div class="monogram">${esc(initials(name))}</div>
                <div style="min-width:0">
                  <div class="m-card-title">${esc(name)}</div>
                  <div class="m-card-sub">${esc(c.state || c.email || 'No contact info')}</div>
                </div>
              </div>
              ${st.count ? `<span class="chip brand">${st.count} ${st.count === 1 ? 'quote' : 'quotes'}</span>` : ''}
            </div>
            ${c.phone || c.gstin ? `<div class="field-hint tnum">${[c.phone, c.gstin].filter(Boolean).map(esc).join(' · ')}</div>` : ''}
            <div class="m-card-foot">
              <span class="cell-primary tnum">${st.total ? moneyCompact(st.total) : '—'}</span>
              <div class="actions">
                <button type="button" class="btn btn-sm btn-soft" data-quoteclient="${esc(c.id)}">${ic('plus', 'ic-sm')}Quote</button>
                <button type="button" class="btn btn-icon sm" data-editclient="${esc(c.id)}" aria-label="Edit">${ic('edit', 'ic-sm')}</button>
                <button type="button" class="btn btn-icon sm btn-danger" data-delclient="${esc(c.id)}" aria-label="Delete">${ic('trash', 'ic-sm')}</button>
              </div>
            </div>
          </div>`;
        })
        .join('')}
    </div>`;
  }

  /* =========================================================================
     4. Product & Parameter Catalogue Screen
     ========================================================================= */
  function getFilteredProducts() {
    const term = productSearchTerm.trim().toLowerCase();
    return db.products.filter((p) => {
      if (p.company !== company) return false;
      if (productGstFilter !== '' && String(p.gst ?? 0) !== productGstFilter) return false;
      if (!term) return true;
      return [p.name, p.description, p.code, p.hsn, p.unit].join(' ').toLowerCase().includes(term);
    });
  }

  function productsPage() {
    const all = db.products.filter((x) => x.company === company);
    const gstSet = [...new Set(all.map((p) => String(p.gst ?? 0)))].sort((a, b) => +a - +b);
    const list = getFilteredProducts();
    const hasImg = company === 'alliance';

    return `${pageHead(
      'Catalogue',
      'Products & Parameters',
      `Reusable items, rates and GST defaults for ${companyData().name}.`,
      `<button type="button" class="btn" id="importItemsCsv">${ic('upload', 'ic-sm')}<span>Import CSV</span></button>
       <button type="button" class="btn btn-primary" id="addProduct">${ic('plus', 'ic-sm')}<span>Add item</span></button>`
    )}
    <div class="toolbar">
      <div class="toolbar-group">
        <div class="search-box">
          <span class="search-ic">${ic('search', 'ic-sm')}</span>
          <input class="search-input" id="productSearch" value="${esc(productSearchTerm)}" placeholder="Search name, code, HSN or description…">
          ${productSearchTerm ? `<button type="button" class="search-clear" id="prodClear" aria-label="Clear search">${ic('x', 'ic-sm')}</button>` : ''}
        </div>
        ${
          gstSet.length > 1
            ? `<select class="select-ctrl" id="gstFilter" aria-label="Filter by GST rate">
                <option value="">All GST rates</option>
                ${gstSet.map((g) => `<option value="${esc(g)}" ${productGstFilter === g ? 'selected' : ''}>${esc(g)}% GST</option>`).join('')}
              </select>`
            : ''
        }
      </div>
      <span class="chip">${list.length} ${list.length === 1 ? 'item' : 'items'}</span>
    </div>
    <section class="card card-flush" id="productsContainer">${productsContentHtml(list, false)}</section>`;
  }

  function productsContentHtml(list, showAll = false) {
    if (!list.length) {
      return `<div class="empty-state">
        <div class="empty-ic">${ic('box', 'ic-lg')}</div>
        <h3>${productSearchTerm || productGstFilter ? 'No matching items' : 'Catalogue is empty'}</h3>
        <p>${productSearchTerm || productGstFilter ? 'Try clearing your search or GST filter.' : 'Add reusable products or parameters here, or create them directly while building a quotation.'}</p>
        ${productSearchTerm || productGstFilter ? '' : `<button type="button" class="btn btn-primary btn-sm" id="emptyAddProduct">${ic('plus', 'ic-sm')}Add item</button>`}
      </div>`;
    }
    const hasImg = company === 'alliance';
    const limit = showAll ? list.length : 100;
    const slice = list.slice(0, limit);

    return `<div class="desktop-table-wrap table-wrap">
      <table class="data-table">
        <thead><tr><th>Item</th><th>Code / HSN</th><th>Unit</th><th class="num">Default Rate</th><th class="num">GST</th><th></th></tr></thead>
        <tbody>
          ${slice
            .map((p) => {
              const safeSrc = hasImg ? safeImgSrc(p.image) : '';
              return `<tr>
                <td>
                  <div class="cell-flex">
                    ${hasImg ? (safeSrc ? `<img class="param-thumb-sm" src="${esc(safeSrc)}" alt="">` : `<div class="monogram" style="background:var(--surface-3);color:var(--subtle);border-color:var(--line)">${ic('image', 'ic-sm')}</div>`) : ''}
                    <div style="min-width:0">
                      <div class="cell-primary">${esc(p.name)}</div>
                      ${p.description ? `<div class="cell-sub">${esc(p.description)}</div>` : ''}
                    </div>
                  </div>
                </td>
                <td>${p.code || p.hsn ? `<div class="actions" style="gap:4px">${p.code ? `<span class="chip tnum">${esc(p.code)}</span>` : ''}${p.hsn ? `<span class="chip brand tnum">HSN ${esc(p.hsn)}</span>` : ''}</div>` : '<span style="color:var(--subtle)">—</span>'}</td>
                <td>${esc(p.unit || 'Nos')}</td>
                <td class="num"><strong>${money(p.rate)}</strong></td>
                <td class="num"><span class="chip tnum">${Number(p.gst ?? 0)}%</span></td>
                <td><div class="row-actions">
                  <button type="button" class="btn btn-icon sm btn-ghost" data-editproduct="${esc(p.id)}" title="Edit">${ic('edit', 'ic-sm')}</button>
                  <button type="button" class="btn btn-icon sm btn-ghost" style="color:var(--bad)" data-delproduct="${esc(p.id)}" title="Delete">${ic('trash', 'ic-sm')}</button>
                </div></td>
              </tr>`;
            })
            .join('')}
        </tbody>
      </table>
    </div>
    <div class="m-cards">
      ${slice
        .map((p) => {
          const safeSrc = hasImg ? safeImgSrc(p.image) : '';
          return `<div class="m-card">
            <div class="m-card-top">
              <div class="cell-flex">
                ${safeSrc ? `<img class="param-thumb-sm" src="${esc(safeSrc)}" alt="">` : ''}
                <div style="min-width:0">
                  <div class="m-card-title">${esc(p.name)}</div>
                  ${p.description ? `<div class="m-card-sub">${esc(p.description)}</div>` : ''}
                </div>
              </div>
              <span class="chip tnum">${Number(p.gst ?? 0)}% GST</span>
            </div>
            <div class="m-card-foot">
              <span class="m-card-amt">${money(p.rate)} <span class="field-hint" style="font-weight:500">/ ${esc(p.unit || 'Nos')}</span></span>
              <div class="actions">
                <button type="button" class="btn btn-icon sm" data-editproduct="${esc(p.id)}" aria-label="Edit">${ic('edit', 'ic-sm')}</button>
                <button type="button" class="btn btn-icon sm btn-danger" data-delproduct="${esc(p.id)}" aria-label="Delete">${ic('trash', 'ic-sm')}</button>
              </div>
            </div>
          </div>`;
        })
        .join('')}
    </div>
    ${
      list.length > limit
        ? `<div class="summary-strip" style="justify-content:center">
            <span>Showing <strong>${limit}</strong> of <strong>${list.length}</strong> items</span>
            <button type="button" class="btn btn-sm btn-soft" id="showAllProds">Show all items</button>
          </div>`
        : ''
    }`;
  }

  /* =========================================================================
     5. Form Designer Screen (2-Pane with Live Preview)
     ========================================================================= */
  function designerPreviewHtml(params) {
    const visible = params.filter((p) => p.visible);
    if (!visible.length) {
      return `<div class="field-hint" style="text-align:center;padding:18px 8px">No visible custom fields. Toggle a field visible or add one.</div>`;
    }
    return `<div class="form-grid" style="grid-template-columns:1fr">
      ${visible
        .map((p) => {
          const lbl = `${esc(p.label || 'Untitled field')}${p.required ? ' <span class="req">*</span>' : ''}`;
          if (p.type === 'textarea') {
            return `<div class="field"><label>${lbl}</label><textarea disabled placeholder="${esc(p.defaultValue || 'Long text response…')}"></textarea></div>`;
          }
          if (p.type === 'select') {
            const opts = String(p.options || '').split(',').map((v) => v.trim()).filter(Boolean);
            return `<div class="field"><label>${lbl}</label><select disabled><option>${opts.length ? esc(opts[0]) : 'Choose option…'}</option>${opts.slice(1).map((o) => `<option>${esc(o)}</option>`).join('')}</select></div>`;
          }
          return `<div class="field"><label>${lbl}</label><input disabled type="${p.type === 'number' || p.type === 'date' ? p.type : 'text'}" value="${esc(p.defaultValue || '')}" placeholder="Enter ${esc((p.label || 'value').toLowerCase())}…"></div>`;
        })
        .join('')}
    </div>`;
  }

  function designerPage() {
    const params = companyParams();
    return `${pageHead(
      'Customization',
      'Form Designer',
      `Configure extra fields shown on ${companyData().name} quotations. Existing saved quotes keep their values.`,
      `<button type="button" class="btn" id="addParam">${ic('plus', 'ic-sm')}<span>Add field</span></button>
       <button type="button" class="btn btn-primary" id="saveParams">${btnInner('Save fields', 'check')}</button>`
    )}
    <div class="designer-grid">
      <section class="card">
        <div class="card-head">
          <div>
            <h3>${esc(companyData().name)} Custom Fields</h3>
            <div class="card-head-sub">Separate per company · edits preview live on the right</div>
          </div>
          <span class="chip brand tnum">${params.length} ${params.length === 1 ? 'field' : 'fields'}</span>
        </div>
        <div id="paramList">
          ${
            params.length
              ? params
                  .map(
                    (p, i) => `<div class="param-card" data-index="${i}">
                      <div class="param-card-top">
                        <div class="field">
                          <label>Field label</label>
                          <input data-param="label" value="${esc(p.label)}" placeholder="e.g. Delivery Location">
                        </div>
                        <div class="field">
                          <label>Input type</label>
                          <select data-param="type">
                            <option value="text" ${p.type === 'text' ? 'selected' : ''}>Short text</option>
                            <option value="textarea" ${p.type === 'textarea' ? 'selected' : ''}>Long text</option>
                            <option value="number" ${p.type === 'number' ? 'selected' : ''}>Number</option>
                            <option value="date" ${p.type === 'date' ? 'selected' : ''}>Date</option>
                            <option value="select" ${p.type === 'select' ? 'selected' : ''}>Dropdown</option>
                          </select>
                        </div>
                        <div class="actions" style="gap:4px">
                          <button type="button" class="btn btn-icon sm" data-up="${i}" ${i === 0 ? 'disabled' : ''} title="Move up" aria-label="Move up">${ic('arrowUp', 'ic-sm')}</button>
                          <button type="button" class="btn btn-icon sm" data-down="${i}" ${i === params.length - 1 ? 'disabled' : ''} title="Move down" aria-label="Move down">${ic('arrowDown', 'ic-sm')}</button>
                          <button type="button" class="btn btn-icon sm btn-danger" data-rmparam="${i}" title="Remove field" aria-label="Remove field">${ic('trash', 'ic-sm')}</button>
                        </div>
                      </div>
                      <div class="param-card-mid">
                        <div class="field ${p.type === 'select' ? '' : 'span-2'}">
                          <label>Default value</label>
                          <input data-param="defaultValue" value="${esc(p.defaultValue || '')}" placeholder="Optional prefilled value">
                        </div>
                        <div class="field ${p.type === 'select' ? '' : 'hide'}" data-opts-wrap>
                          <label>Dropdown choices ${tip('Separate choices with commas, e.g. Standard, Express, Site Pickup')}</label>
                          <input data-param="options" value="${esc(p.options || '')}" placeholder="Choice 1, Choice 2, Choice 3">
                        </div>
                      </div>
                      <div class="param-card-foot">
                        <div class="param-toggles">
                          <label class="switch">
                            <input type="checkbox" data-param="required" ${p.required ? 'checked' : ''}>
                            <span class="switch-track"></span>
                            <span>Required</span>
                          </label>
                          <label class="switch">
                            <input type="checkbox" data-param="visible" ${p.visible ? 'checked' : ''}>
                            <span class="switch-track"></span>
                            <span>Visible</span>
                          </label>
                        </div>
                        <span class="field-hint">${p.visible ? 'Shown on new quotes' : 'Hidden on new quotes'}</span>
                      </div>
                    </div>`
                  )
                  .join('')
              : `<div class="empty-state" style="padding:28px 16px">
                  <div class="empty-ic">${ic('sliders', 'ic-lg')}</div>
                  <h3>No custom fields</h3>
                  <p>Add fields like Delivery Location, Site Engineer, or Reference PO Number.</p>
                </div>`
          }
        </div>
        <div class="actions" style="margin-top:14px;justify-content:space-between">
          <button type="button" class="btn btn-sm" id="resetParams">${ic('refresh', 'ic-sm')}Restore starter fields</button>
          <span class="field-hint">Click <strong>Save fields</strong> to persist changes</span>
        </div>
      </section>

      <aside class="preview-sticky">
        <section class="card">
          <div class="card-head">
            <div>
              <h3>Live Form Preview</h3>
              <div class="card-head-sub">How fields appear inside a quotation</div>
            </div>
            ${ic('eye', 'ic-sm')}
          </div>
          <div class="live-preview-box" id="designerLivePreview">${designerPreviewHtml(params)}</div>
          <div class="callout neutral" style="margin-top:14px">
            ${ic('info', 'ic-sm')}
            <span>Built-in client details, payment terms, line items, GST, and bank details are always included automatically.</span>
          </div>
        </section>
      </aside>
    </div>`;
  }

  function syncParamsFromDom() {
    const params = companyParams();
    $$('.param-card').forEach((row) => {
      const i = +row.dataset.index;
      const p = params[i];
      if (!p) return;
      $$('[data-param]', row).forEach((el) => {
        p[el.dataset.param] = el.type === 'checkbox' ? el.checked : el.value;
      });
      p.label = String(p.label || '').trim() || 'Untitled field';
    });
  }

  /* =========================================================================
     6. Company Settings Screen
     ========================================================================= */
  function settingsPage() {
    const c = companyData();
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).replaceAll('-', '');
    const lastSync = lastSyncMem || '';

    return `${pageHead(
      'Workspace Configuration',
      'Company Settings',
      `Configure business identity, GST state, bank details, backups and cloud sync for ${c.name}.`,
      `<button type="button" class="btn btn-primary" id="saveSettings">${btnInner('Save settings', 'check')}</button>`
    )}
    <div class="settings-stack">
      <section class="card">
        <div class="card-head">
          <div class="acc-title">${ic('building')}<div><h3>Business Identity & Fixed "From" Details</h3><div class="card-head-sub">Printed on every ${esc(c.name)} quotation document</div></div></div>
        </div>
        <div class="form-grid">
          <div class="field">
            <label>Display name</label>
            <input id="coName" value="${esc(c.name)}" placeholder="Company legal/display name">
          </div>
          <div class="field">
            <label>Quotation ID prefix ${tip('2–6 uppercase letters/digits used at the start of quote numbers.')}</label>
            <input id="coPrefix" maxlength="6" value="${esc(c.prefix)}" placeholder="ALL">
            <div class="prefix-preview">Format: <code id="prefixPreview">${esc(c.prefix || 'QTE')}-${today}-001</code></div>
          </div>
          <div class="field span-2">
            <label>Business address</label>
            <textarea id="coAddress" placeholder="Full registered office address">${esc(c.address || '')}</textarea>
          </div>
          <div class="field">
            <label>State (GST origin) ${tip('Used to automatically determine CGST + SGST (same state) vs IGST (inter-state).')}</label>
            <input id="coState" list="inStatesList" value="${esc(c.state || '')}" placeholder="e.g. Maharashtra">
            <datalist id="inStatesList">${IN_STATES.map((s) => `<option value="${s}">`).join('')}</datalist>
          </div>
          <div class="field">
            <label>GSTIN</label>
            <input id="coGstin" value="${esc(c.gstin || '')}" placeholder="27AAAAA0000A1Z5">
          </div>
          <div class="field">
            <label>Phone</label>
            <input id="coPhone" type="tel" value="${esc(c.phone || '')}" placeholder="+91 98765 43210">
          </div>
          <div class="field">
            <label>Email</label>
            <input id="coEmail" type="email" value="${esc(c.email || '')}" placeholder="sales@company.com">
          </div>
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <div class="acc-title">${ic('bank')}<div><h3>Bank Accounts & Quotation Defaults</h3><div class="card-head-sub">Save multiple bank accounts for ${esc(c.name)} and choose one per quotation</div></div></div>
          <button type="button" class="btn btn-sm btn-soft" id="addBankBtn">${ic('plus', 'ic-sm')}<span>Add account</span></button>
        </div>
        <div id="bankListBox">
          ${(() => {
            const banks = companyBanks(c);
            if (!banks.length) {
              return `<div class="callout" style="margin-bottom:14px">${ic('info', 'ic-sm')}<span>No bank accounts saved yet. Click <strong>Add account</strong> to add your first account.</span></div>`;
            }
            return `<div class="bank-list" style="margin-bottom:16px">${banks
              .map(
                (b) => `<div class="bank-card ${b.isDefault ? 'is-default' : ''}">
                  <div class="bank-card-main">
                    <div class="bank-card-title">
                      <span>${esc(b.label || b.bank || 'Bank account')}</span>
                      ${b.isDefault ? '<span class="chip brand">Default</span>' : ''}
                    </div>
                    <div class="bank-card-meta">${[b.bank, b.holder, b.account ? 'A/C ' + b.account : '', b.ifsc ? 'IFSC ' + b.ifsc : ''].filter(Boolean).map(esc).join(' · ') || 'No details yet'}</div>
                  </div>
                  <div class="actions">
                    ${b.isDefault ? '' : `<button type="button" class="btn btn-sm" data-setbank="${esc(b.id)}">Set default</button>`}
                    <button type="button" class="btn btn-icon sm btn-ghost" data-editbank="${esc(b.id)}" title="Edit account" aria-label="Edit account">${ic('edit', 'ic-sm')}</button>
                    <button type="button" class="btn btn-icon sm btn-ghost" style="color:var(--bad)" data-delbank="${esc(b.id)}" title="Delete account" aria-label="Delete account">${ic('trash', 'ic-sm')}</button>
                  </div>
                </div>`
              )
              .join('')}</div>`;
          })()}
        </div>
        <div class="form-grid" style="margin-top:6px">
          <div class="field"><label>Default validity (days)</label><input id="coValidity" type="number" min="1" max="365" value="${Number(c.validity) || 15}"></div>
        </div>
        <div class="field" style="margin-top:14px">
          <label>Default terms and conditions</label>
          <textarea id="coTerms" rows="4">${esc(c.terms || '')}</textarea>
        </div>
      </section>

      <div class="accordion" id="accBackup">
        <button type="button" class="acc-head" data-settings-acc>
          <span class="acc-title">${ic('download')}Data Backup & Restore</span>
          <span class="acc-chev">${ic('chevDown', 'ic-sm')}</span>
        </button>
        <div class="acc-collapse"><div class="acc-inner"><div class="acc-body">
          <p class="field-hint" style="margin:0 0 12px">Export full JSON backups of both Alliance and Green Gallery.</p>
          <div class="actions">
            <button type="button" class="btn" id="backup">${ic('download', 'ic-sm')}<span>Download JSON backup</span></button>
            <label class="btn" for="restoreFile">${ic('upload', 'ic-sm')}<span>Restore backup</span></label>
            <input id="restoreFile" type="file" accept="application/json,.json" class="hide">
          </div>
        </div></div></div>
      </div>

      <div class="accordion" id="accCloud">
        <button type="button" class="acc-head" data-settings-acc>
          <span class="acc-title">${ic('cloud')}Cloud Account &amp; Synchronization</span>
          <div class="actions" style="gap:8px">
            <span class="sync-status ${cloudUser ? 'ok' : ''}" id="syncBadge">${cloudUser ? esc(`${cloudUser.email} (${cloudUser.role})`) : lastSync ? 'Synced ' + esc(relTime(lastSync)) : 'Local only'}</span>
            <span class="acc-chev">${ic('chevDown', 'ic-sm')}</span>
          </div>
        </button>
        <div class="acc-collapse"><div class="acc-inner"><div class="acc-body">
          <div class="callout ${cloudUser ? 'neutral' : 'warn'}" style="margin-bottom:14px">
            ${ic(cloudUser ? 'shield' : 'info', 'ic-sm')}
            <span>${
              cloudUser
                ? `Signed in as <strong>${esc(cloudUser.name)}</strong> (${esc(cloudUser.email)}) · Role: <strong>${esc(cloudUser.role)}</strong>`
                : cloudAuthStatus.setupRequired
                ? 'First-run setup is ready. Create your workspace <strong>owner</strong> account to enable secure cloud sync.'
                : 'Sign in with your QuoteDesk account for encrypted cloud sync, audit logs, and multi-device backup.'
            }</span>
          </div>
          <div class="actions" style="margin-bottom:16px">
            ${
              cloudUser
                ? `<button type="button" class="btn" id="openChangePwBtn">${ic('shield', 'ic-sm')}<span>Change password</span></button>
                   ${['owner', 'admin'].includes(cloudUser.role) ? `<button type="button" class="btn" id="openTeamBtn">${ic('users', 'ic-sm')}<span>Manage team</span></button>` : ''}
                   <button type="button" class="btn" id="cloudSignOutBtn">${ic('x', 'ic-sm')}<span>Sign out</span></button>
                   <button type="button" class="btn btn-danger" id="cloudSignOutAllBtn">${ic('alert', 'ic-sm')}<span>Sign out all devices</span></button>`
                : cloudAuthStatus.setupRequired
                ? `<button type="button" class="btn btn-primary" id="openSetupBtn">${ic('shield', 'ic-sm')}<span>Create owner account</span></button>
                   <button type="button" class="btn" id="openSignInBtn">${ic('cloud', 'ic-sm')}<span>Sign in</span></button>`
                : `<button type="button" class="btn btn-primary" id="openSignInBtn">${ic('cloud', 'ic-sm')}<span>Sign in</span></button>
                   <button type="button" class="btn" id="openSetupBtn" style="display:none">${ic('shield', 'ic-sm')}<span>Create owner account</span></button>`
            }
          </div>
          <div class="form-grid">
            <div class="field span-2">
              <label>Cloud API base URL ${tip('Leave blank to use this server automatically (same origin). Or paste your hosted HTTPS API URL.')}</label>
              <input id="apiUrl" type="url" placeholder="Same origin (default)" value="${esc(localStorage.getItem(API_URL_KEY) || '')}">
            </div>
          </div>
          <p class="field-hint" style="margin:8px 0 0">Authentication uses <strong>HttpOnly, SameSite=Strict</strong> session cookies with CSRF protection and rotating refresh tokens. Owner-level bearer tokens are disabled in the browser.</p>
          <div style="margin-top:12px">
            <label class="switch">
              <input type="checkbox" id="autoSyncToggle" ${autoSyncEnabledMem ? 'checked' : ''}>
              <span class="switch-track"></span>
              <span>Auto-sync changes in background when online</span>
            </label>
          </div>
          <div class="actions" style="margin-top:14px">
            <button type="button" class="btn btn-primary" id="cloudSync">${btnInner('Sync now', 'refresh')}</button>
            <button type="button" class="btn" id="checkHealth">${ic('shield', 'ic-sm')}<span>Test connection</span></button>
            <button type="button" class="btn" id="loadAuditBtn">${ic('clock', 'ic-sm')}<span>Server audit log</span></button>
          </div>
          <div id="auditLogBox"></div>
        </div></div></div>
      </div>
    </div>`;
  }

  /* =========================================================================
     7. Quotation Creation & Editing Modal (2-Column Workspace)
     ========================================================================= */
  function clientPickerOptions(selectedName) {
    const sel = String(selectedName || '').trim().toLowerCase();
    return db.clients
      .filter((c) => c.company === company)
      .sort((a, b) => String(a.companyName || a.name || '').localeCompare(String(b.companyName || b.name || '')))
      .map((c) => {
        const name = c.companyName || c.name || '';
        return {
          value: c.id,
          title: name,
          sub: [c.state, c.phone || c.email, c.gstin].filter(Boolean).join(' · '),
          selected: Boolean(sel) && name.trim().toLowerCase() === sel
        };
      });
  }

  function itemRowsHtml(items) {
    if (!items.length) {
      return `<div class="empty-state" style="padding:22px 12px;border:1px dashed var(--line-strong);border-radius:var(--r-md)">
        <p>No line items yet. Click <strong>Add line item</strong> below.</p>
      </div>`;
    }
    const prods = db.products.filter((p) => p.company === company);
    const hasImg = company === 'alliance';
    return items
      .map((x, i) => {
        const linked = prods.find((p) => p.id === x.productId || (x.name && p.name === x.name));
        const nameLabel = x.name || linked?.name || '';
        const descLabel = x.description || '';
        const imgSrc = safeImgSrc(x.image || linked?.image || '');
        const base = safeNum(x.qty) * safeNum(x.rate);
        const discAmt = base * (safeNum(x.discount, 0, 100) / 100);
        const taxAmt = (base - discAmt) * (safeNum(x.gst, 0, 100) / 100);
        const rowTotal = base - discAmt + taxAmt;

        const nameOpts = prods.map((p) => ({
          value: p.id,
          title: p.name,
          sub: `${money(p.rate)} · ${Number(p.gst ?? 0)}% GST${p.description ? ' · ' + p.description : ''}`,
          img: hasImg ? p.image || '' : '',
          selected: linked ? linked.id === p.id : false
        }));
        const imgRow = hasImg
          ? `<div class="param-img-row">
              ${imgSrc ? `<img class="param-thumb-sm" src="${esc(imgSrc)}" alt="">` : ''}
              <label class="btn btn-sm" for="lineImg_${i}">${ic('image', 'ic-sm')}<span>${imgSrc ? 'Change image' : 'Add image'}</span></label>
              <input id="lineImg_${i}" data-lineimg="${i}" type="file" accept="image/png,image/jpeg,image/webp,image/gif" class="hide">
              ${imgSrc ? `<button type="button" class="btn btn-sm btn-danger" data-clearlineimg="${i}">Remove</button>` : ''}
            </div>`
          : '';

        return `<div class="line-item" data-line-idx="${i}">
          <div class="line-item-head">
            <span class="line-num">Item #${i + 1}</span>
            <div class="actions" style="gap:6px">
              <span class="line-amount-pill" data-rowtotal="${i}">${money(rowTotal)}</span>
              <button type="button" class="btn btn-icon sm btn-ghost" data-dupitem="${i}" title="Duplicate row" aria-label="Duplicate row">${ic('copy', 'ic-sm')}</button>
              <button type="button" class="btn btn-icon sm btn-ghost" style="color:var(--bad)" data-removeitem="${i}" title="Remove row" aria-label="Remove row">${ic('trash', 'ic-sm')}</button>
            </div>
          </div>
          <div class="line-top">
            <div class="field">
              <label>Product / Parameter name</label>
              <div class="qdd" data-dd="name" data-i="${i}">
                <div class="qdd-inputwrap">
                  <input type="text" class="qdd-input" data-item-search="${i}" value="${esc(nameLabel)}" placeholder="Search catalogue or type custom…" autocomplete="off">
                  <button type="button" class="qdd-toggle" aria-label="Toggle product list" aria-expanded="false">${ic('chevDown', 'ic-sm')}</button>
                </div>
                <div class="qdd-menu">
                  <button type="button" class="qdd-create" data-createparam="${i}">${ic('plus', 'ic-sm')}<span>Create new catalogue item</span></button>
                  <div class="qdd-list">${ddOptionsHtml(nameOpts, prods.length, 'No saved items yet. Click above to create one.')}</div>
                </div>
              </div>
            </div>
            <div class="field">
              <label>Description / Specification</label>
              <input type="text" data-item="description" data-i="${i}" value="${esc(descLabel)}" placeholder="Optional scope, size or spec">
            </div>
          </div>
          ${imgRow}
          <div class="line-nums">
          <div class="field"><label>Qty</label><input data-item="qty" data-i="${i}" type="number" min="0" step="0.01" value="${x.qty ?? 1}"></div>
          <div class="field"><label>Unit</label><input data-item="unit" data-i="${i}" value="${esc(x.unit || 'Nos')}" placeholder="Nos"></div>
          <div class="field"><label>Rate (₹)</label><input data-item="rate" data-i="${i}" type="number" min="0" step="0.01" value="${x.rate ?? 0}"></div>
          <div class="field"><label>Disc (%)</label><input data-item="discount" data-i="${i}" type="number" min="0" max="100" step="0.1" value="${x.discount ?? 0}"></div>
          <div class="field"><label>GST (%)</label><input data-item="gst" data-i="${i}" type="number" min="0" max="100" step="0.1" value="${x.gst ?? 18}"></div>
        </div>
        <div class="line-calc-hint" data-rowhint="${i}">Taxable ${money(base - discAmt)} + GST ${money(taxAmt)}</div>
        </div>`;
      })
      .join('');
  }

  async function quoteModal(q, prefillClient = null) {
    editing = q || null;
    const co = companyData();
    const defBank = defaultBankFor(co);
    const savedBanks = companyBanks(co);
    const current = q
      ? JSON.parse(JSON.stringify(q))
      : {
          id: await allocateId(),
          company,
          created: new Date().toISOString(),
          status: 'Pending',
          clientCompany: prefillClient?.companyName || prefillClient?.name || '',
          clientEmail: prefillClient?.email || '',
          clientPhone: prefillClient?.phone || '',
          clientState: prefillClient?.state || co.state || '',
          clientAddress: prefillClient?.address || '',
          clientGstin: prefillClient?.gstin || '',
          subject: '',
          due: defaultDue(),
          paymentTerms: '',
          items: [{ productId: '', name: '', description: '', image: '', qty: 1, unit: 'Nos', rate: 0, discount: 0, gst: 18 }],
          extra: 0,
          roundoff: 0,
          overallDiscount: 0,
          bank: defBank.bank || '',
          holder: defBank.holder || '',
          account: defBank.account || '',
          ifsc: defBank.ifsc || '',
          terms: co.terms || '',
          note: '',
          custom: {}
        };
    if (!Array.isArray(current.items)) current.items = [];
    let items = JSON.parse(JSON.stringify(current.items));
    let paymentTerms = current.paymentTerms || '';
    let noteTemplate = '';
    let termTemplate = '';
    const params = companyParams().filter((p) => p.visible);

    const paymentDD = () =>
      dropdownHtml({
        id: 'qPaymentDD',
        label: paymentTerms,
        placeholder: 'Select payment terms…',
        options: PAYMENT_TERMS.map((o) => ({ value: o.value, title: o.title, selected: paymentTerms === o.value }))
      });
    const noteDD = () =>
      dropdownHtml({
        id: 'qNoteDD',
        label: noteTemplate || 'Note template',
        options: NOTE_TEMPLATES.map((t) => ({ value: t.title, title: t.title, selected: noteTemplate === t.title })),
        compact: true,
        alignRight: true
      });
    const termDD = () =>
      dropdownHtml({
        id: 'qTermDD',
        label: termTemplate || 'Terms template',
        options: TERM_TEMPLATES.map((t) => ({ value: t.title, title: t.title, selected: termTemplate === t.title })),
        compact: true,
        alignRight: true
      });

    const mObj = modal({
      title: q ? 'Edit Quotation' : 'New Quotation',
      cls: 'wide',
      badgeHtml: `<span class="chip brand tnum">${esc(current.id)}</span>`,
      body: `<div class="q-workspace">
        <div class="q-main-col">
          <section class="q-section">
            <div class="q-sec-head">
              <h3 class="q-sec-title">${ic('users', 'ic-sm')}Client & Billing</h3>
              <button type="button" class="btn btn-sm btn-ghost" id="saveAsClientBtn">${ic('plus', 'ic-sm')}Save to clients</button>
            </div>
            <div class="form-grid three">
              <div class="field span-2">
                <label>Client / Company name <span class="req">*</span></label>
                <div class="qdd" id="qClientDD">
                  <div class="qdd-inputwrap">
                    <input type="text" class="qdd-input" id="qClientCompany" value="${esc(current.clientCompany || current.clientName || '')}" placeholder="Search saved clients or type new name…" autocomplete="off">
                    <button type="button" class="qdd-toggle" aria-label="Show saved clients" aria-expanded="false">${ic('chevDown', 'ic-sm')}</button>
                  </div>
                  <div class="qdd-menu">
                    <div class="qdd-list">${ddOptionsHtml(clientPickerOptions(current.clientCompany || current.clientName), db.clients.filter((c) => c.company === company).length, 'No saved clients yet — type a name above.')}</div>
                  </div>
                </div>
              </div>
              <div class="field">
                <label>State (GST) ${tip('Same state as your company uses CGST + SGST; different state uses IGST.')}</label>
                <input id="qClientState" list="qStatesList" value="${esc(current.clientState || '')}" placeholder="${esc(co.state || 'e.g. Maharashtra')}">
                <datalist id="qStatesList">${IN_STATES.map((s) => `<option value="${s}">`).join('')}</datalist>
              </div>
              <div class="field"><label>Email</label><input id="qClientEmail" type="email" value="${esc(current.clientEmail || '')}" placeholder="billing@client.com"></div>
              <div class="field"><label>Phone</label><input id="qClientPhone" type="tel" value="${esc(current.clientPhone || '')}" placeholder="+91 98765 43210"></div>
              <div class="field"><label>GSTIN</label><input id="qClientGstin" value="${esc(current.clientGstin || '')}" placeholder="Optional GSTIN"></div>
              <div class="field span-3"><label>Billing address</label><textarea id="qClientAddress" rows="2" placeholder="Street, city, PIN code">${esc(current.clientAddress || '')}</textarea></div>
            </div>
          </section>

          <section class="q-section">
            <div class="q-sec-head">
              <h3 class="q-sec-title">${ic('file', 'ic-sm')}Quotation Details</h3>
              <span class="field-hint tnum">Issued ${fmtDate(current.created)}</span>
            </div>
            <div class="form-grid three">
              <div class="field span-2"><label>Subject / Project title</label><input id="qSubject" value="${esc(current.subject || '')}" placeholder="e.g. Supply & installation of lighting fixtures"></div>
              <div class="field"><label>Valid until</label><input id="qDue" type="date" value="${esc(current.due || '')}"></div>
              <div class="field span-3"><label>Payment terms</label><div id="paymentTermsWrap">${paymentDD()}</div></div>
              ${params
                .map(
                  (p) => `<div class="field ${p.type === 'textarea' ? 'span-3' : ''}">
                    <label>${esc(p.label)} ${p.required ? '<span class="req">*</span>' : ''}</label>
                    ${
                      p.type === 'textarea'
                        ? `<textarea data-custom="${esc(p.key)}" rows="2">${esc(current.custom?.[p.key] ?? p.defaultValue ?? '')}</textarea>`
                        : p.type === 'select'
                        ? `<select data-custom="${esc(p.key)}"><option value="">Choose…</option>${String(p.options || '').split(',').map((v) => v.trim()).filter(Boolean).map((v) => `<option value="${esc(v)}" ${String(current.custom?.[p.key] ?? p.defaultValue ?? '') === v ? 'selected' : ''}>${esc(v)}</option>`).join('')}</select>`
                        : `<input data-custom="${esc(p.key)}" type="${p.type === 'number' || p.type === 'date' ? p.type : 'text'}" value="${esc(current.custom?.[p.key] ?? p.defaultValue ?? '')}">`
                    }
                  </div>`
                )
                .join('')}
            </div>
          </section>

          <section class="q-section">
            <div class="q-sec-head">
              <h3 class="q-sec-title">${ic('box', 'ic-sm')}Line Items & Parameters</h3>
              <span class="chip tnum" id="itemCountBadge">${items.length} ${items.length === 1 ? 'row' : 'rows'}</span>
            </div>
            <div id="quoteItems">${itemRowsHtml(items)}</div>
            <button type="button" class="btn btn-soft" id="addLine" style="width:100%;margin-top:4px">${ic('plus', 'ic-sm')}<span>Add line item</span></button>
          </section>

          <section class="q-section">
            <div class="q-sec-head">
              <h3 class="q-sec-title">${ic('percent', 'ic-sm')}Discounts & Adjustments</h3>
            </div>
            <div class="adj-grid">
              <div class="field">
                <label>Overall discount (%) ${tip('Apportioned across taxable value and GST before extra charges and round-off.')}</label>
                <input id="qOverallDisc" type="number" min="0" max="100" step="0.1" value="${current.overallDiscount || 0}">
              </div>
              <div class="field">
                <label>Additional charges (₹) ${tip('Freight, packing, handling, or miscellaneous charges.')}</label>
                <input id="qExtra" type="number" min="0" step="0.01" value="${current.extra || 0}">
              </div>
              <div class="field">
                <label>Round-off (₹) ${tip('Small positive or negative adjustment to round the grand total.')}</label>
                <div class="input-with-btn">
                  <input id="qRound" type="number" step="0.01" value="${current.roundoff || 0}">
                  <button type="button" class="btn btn-sm" id="autoRoundBtn" title="Round total to nearest rupee">Auto</button>
                </div>
              </div>
            </div>
          </section>

          <div class="accordion ${current.note || current.terms ? 'open' : ''}" id="accNotes">
            <button type="button" class="acc-head" data-acc-toggle>
              <span class="acc-title">${ic('receipt', 'ic-sm')}Notes & Terms and Conditions</span>
              <span class="acc-chev">${ic('chevDown', 'ic-sm')}</span>
            </button>
            <div class="acc-collapse"><div class="acc-inner"><div class="acc-body">
              <div class="field">
                <div class="field-label"><label>Quotation note</label><div id="noteTemplateWrap">${noteDD()}</div></div>
                <textarea id="qNote" rows="3" placeholder="Optional note displayed on quotation">${esc(current.note || '')}</textarea>
              </div>
              <div class="field" style="margin-top:12px">
                <div class="field-label"><label>Terms & conditions</label><div id="termTemplateWrap">${termDD()}</div></div>
                <textarea id="qTerms" rows="4">${esc(current.terms ?? co.terms ?? '')}</textarea>
              </div>
            </div></div></div>
          </div>

          <div class="accordion" id="accBank">
            <button type="button" class="acc-head" data-acc-toggle>
              <span class="acc-title">${ic('bank', 'ic-sm')}Bank Payment Details (Footer)</span>
              <span class="acc-chev">${ic('chevDown', 'ic-sm')}</span>
            </button>
            <div class="acc-collapse"><div class="acc-inner"><div class="acc-body">
              ${
                savedBanks.length
                  ? `<div class="field" style="margin-bottom:12px">
                      <label>Choose saved bank account</label>
                      <select id="qBankSelect">
                        <option value="">— Custom / edit below —</option>
                        ${savedBanks.map((b) => `<option value="${esc(b.id)}" ${(current.account && current.account === b.account) ? 'selected' : ''}>${esc(b.label || b.bank)}${b.account ? ' · ' + esc(b.account.slice(-4).padStart(b.account.length, '•')) : ''}${b.isDefault ? ' (Default)' : ''}</option>`).join('')}
                      </select>
                    </div>`
                  : ''
              }
              <div class="form-grid">
                <div class="field"><label>Bank name</label><input id="qBank" value="${esc(current.bank ?? defBank.bank ?? '')}"></div>
                <div class="field"><label>Account holder</label><input id="qHolder" value="${esc(current.holder ?? defBank.holder ?? '')}"></div>
                <div class="field"><label>Account number</label><input id="qAccount" value="${esc(current.account ?? defBank.account ?? '')}"></div>
                <div class="field"><label>IFSC / Branch code</label><input id="qIfsc" value="${esc(current.ifsc ?? defBank.ifsc ?? '')}"></div>
              </div>
            </div></div></div>
          </div>
        </div>

        <aside class="q-summary-col">
          <div class="summary-card">
            <div class="summary-card-head">
              <h3>Summary</h3>
              <span class="tax-mode-badge" id="taxModeBadge">CGST + SGST</span>
            </div>
            <div id="quoteTotalsBox"></div>
            <div class="sum-actions">
              <button type="button" class="btn btn-primary btn-lg" id="saveQuote">${btnInner('Save quotation', 'check')}</button>
              <button type="button" class="btn btn-lg" id="savePreview">${btnInner('Save & preview PDF', 'printer')}</button>
            </div>
          </div>
        </aside>
      </div>`,
      footerCls: 'mobile-q-foot',
      footer: `<div class="mobile-q-bar" id="mobileQBar">
        <button type="button" class="mqb-total" id="openMobileSum">
          <span class="mqb-label">Grand Total ${ic('chevDown', 'ic-sm')}</span>
          <span class="mqb-val" id="mobileGrandVal">₹0.00</span>
        </button>
        <div class="actions">
          <button type="button" class="btn btn-sm" id="savePreviewMob" aria-label="Save and preview">${ic('printer', 'ic-sm')}</button>
          <button type="button" class="btn btn-primary" id="saveQuoteMob">${btnInner('Save', 'check')}</button>
        </div>
      </div>`
    });

    const m = mObj.el;

    const applyClient = (c) => {
      if (!c) return;
      $('#qClientCompany', m).value = c.companyName || c.name || '';
      $('#qClientEmail', m).value = c.email || '';
      $('#qClientPhone', m).value = c.phone || '';
      $('#qClientState', m).value = c.state || co.state || '';
      $('#qClientGstin', m).value = c.gstin || '';
      $('#qClientAddress', m).value = c.address || '';
      updateTotals();
    };

    const bindClientPicker = () => {
      const dd = $('#qClientDD', m);
      const inp = $('#qClientCompany', m);
      const tog = dd.querySelector('.qdd-toggle');
      const refresh = () => {
        const term = inp.value.trim().toLowerCase();
        const opts = clientPickerOptions(inp.value).filter(
          (o) => !term || o.title.toLowerCase().includes(term) || o.sub.toLowerCase().includes(term)
        );
        dd.querySelector('.qdd-list').innerHTML = ddOptionsHtml(
          opts,
          opts.length,
          'No matching saved client — keep typing to use as new.'
        );
        $$('.qdd-opt', dd).forEach((opt) => {
          opt.onclick = (e) => {
            e.stopPropagation();
            closeAllDropdowns();
            const found = db.clients.find((x) => x.id === opt.dataset.val);
            applyClient(found);
          };
        });
      };
      tog.onclick = (e) => {
        e.stopPropagation();
        const open = !dd.classList.contains('open');
        closeAllDropdowns(dd);
        dd.classList.toggle('open', open);
        tog.setAttribute('aria-expanded', String(open));
        if (open) refresh();
      };
      inp.onclick = (e) => {
        e.stopPropagation();
        closeAllDropdowns(dd);
        dd.classList.add('open');
        tog.setAttribute('aria-expanded', 'true');
        refresh();
      };
      inp.onfocus = () => {
        closeAllDropdowns(dd);
        dd.classList.add('open');
        tog.setAttribute('aria-expanded', 'true');
        refresh();
      };
      inp.oninput = () => {
        closeAllDropdowns(dd);
        dd.classList.add('open');
        tog.setAttribute('aria-expanded', 'true');
        refresh();
      };
    };

    const bindPayment = () => {
      bindDropdowns($('#paymentTermsWrap', m), (_dd, val) => {
        paymentTerms = val;
        $('#paymentTermsWrap', m).innerHTML = paymentDD();
        bindPayment();
      });
    };
    const bindNoteTpl = () => {
      bindDropdowns($('#noteTemplateWrap', m), (_dd, val) => {
        const found = NOTE_TEMPLATES.find((t) => t.title === val);
        if (found) {
          noteTemplate = val;
          $('#qNote', m).value = found.text;
          $('#qNote', m).focus();
          $('#noteTemplateWrap', m).innerHTML = noteDD();
          bindNoteTpl();
        }
      });
    };
    const bindTermTpl = () => {
      bindDropdowns($('#termTemplateWrap', m), (_dd, val) => {
        const found = TERM_TEMPLATES.find((t) => t.title === val);
        if (found) {
          termTemplate = val;
          $('#qTerms', m).value = found.text;
          $('#qTerms', m).focus();
          $('#termTemplateWrap', m).innerHTML = termDD();
          bindTermTpl();
        }
      });
    };

    const linkProduct = (idx, prod) => {
      items[idx] = {
        ...items[idx],
        productId: prod.id,
        name: prod.name,
        description: prod.description || '',
        image: company === 'alliance' ? prod.image || '' : '',
        unit: prod.unit || 'Nos',
        rate: prod.rate,
        gst: prod.gst,
        hsn: prod.hsn || ''
      };
      redraw();
    };

    const updateTotals = () => {
      const temp = {
        items,
        extra: safeNum($('#qExtra', m).value),
        roundoff: Number($('#qRound', m).value) || 0,
        overallDiscount: safeNum($('#qOverallDisc', m).value, 0, 100)
      };
      const totals = quoteTotals(temp);
      const c = totals.calc;
      const clientState = $('#qClientState', m)?.value || '';
      const same = isSameState(clientState, co.state);

      // Update per-row live amount pills & taxable/GST breakdown without destroying focus
      items.forEach((it, idx) => {
        const pill = m.querySelector(`[data-rowtotal="${idx}"]`);
        if (pill) pill.textContent = money(it.amount || 0);
        const hint = m.querySelector(`[data-rowhint="${idx}"]`);
        if (hint) {
          const base = safeNum(it.qty) * safeNum(it.rate);
          const discAmt = base * (safeNum(it.discount, 0, 100) / 100);
          const taxAmt = (base - discAmt) * (safeNum(it.gst, 0, 100) / 100);
          hint.textContent = `Taxable ${money(base - discAmt)} + GST ${money(taxAmt)}`;
        }
      });

      const badge = $('#taxModeBadge', m);
      if (badge) badge.textContent = same ? 'CGST + SGST' : 'IGST';

      const rowsHtml = `<div class="sum-row"><span>Subtotal</span><b>${money(c.sub)}</b></div>
        ${c.disc > 0 ? `<div class="sum-row deduct"><span>Line discounts</span><b>− ${money(c.disc)}</b></div>` : ''}
        <div class="sum-row"><span>Taxable value</span><b>${money(c.taxable)}</b></div>
        ${totals.overallDiscountAmount > 0 ? `<div class="sum-row deduct"><span>Overall discount (${safeNum(temp.overallDiscount, 0, 100)}%)</span><b>− ${money(totals.overallDiscountAmount)}</b></div>` : ''}
        <div class="sum-row"><span>Total GST</span><b>${money(c.tax)}</b></div>
        ${
          same
            ? `<div class="sum-row sub-indent"><span>CGST</span><b>${money(c.tax / 2)}</b></div>
               <div class="sum-row sub-indent"><span>SGST</span><b>${money(c.tax / 2)}</b></div>`
            : `<div class="sum-row sub-indent"><span>IGST</span><b>${money(c.tax)}</b></div>`
        }
        ${c.extra > 0 ? `<div class="sum-row"><span>Additional charges</span><b>${money(c.extra)}</b></div>` : ''}
        ${c.round !== 0 ? `<div class="sum-row"><span>Round-off</span><b>${c.round > 0 ? '+' : '−'} ${money(Math.abs(c.round))}</b></div>` : ''}
        <div class="sum-grand"><span>Total</span><strong>${money(totals.total)}</strong></div>`;

      const box = $('#quoteTotalsBox', m);
      if (box) box.innerHTML = rowsHtml;
      const mg = $('#mobileGrandVal', m);
      if (mg) mg.textContent = money(totals.total);
      const icb = $('#itemCountBadge', m);
      if (icb) icb.textContent = `${items.length} ${items.length === 1 ? 'row' : 'rows'}`;
      return totals;
    };

    const bindItems = () => {
      const box = $('#quoteItems', m);
      const prods = db.products.filter((p) => p.company === company);
      const hasImg = company === 'alliance';

      $$('[data-item]', box).forEach((el) => {
        el.oninput = () => {
          const i = +el.dataset.i;
          const k = el.dataset.item;
          if (k === 'unit' || k === 'description') items[i][k] = el.value;
          else items[i][k] = el.value === '' ? 0 : Number(el.value);
          updateTotals();
        };
      });
      $$('[data-removeitem]', box).forEach((b) => {
        b.onclick = () => {
          items.splice(+b.dataset.removeitem, 1);
          redraw();
        };
      });
      $$('[data-dupitem]', box).forEach((b) => {
        b.onclick = () => {
          const idx = +b.dataset.dupitem;
          items.splice(idx + 1, 0, JSON.parse(JSON.stringify(items[idx])));
          redraw();
          toast('Line item duplicated');
        };
      });
      $$('[data-lineimg]', box).forEach((inp) => {
        inp.onchange = (e) => {
          const f = e.target.files?.[0];
          const i = +inp.dataset.lineimg;
          if (!f) return;
          readImg(f, (url) => {
            items[i].image = url;
            redraw();
          });
          e.target.value = '';
        };
      });
      $$('[data-clearlineimg]', box).forEach((b) => {
        b.onclick = () => {
          items[+b.dataset.clearlineimg].image = '';
          redraw();
        };
      });

      const attachOptClicks = (dd, idx) => {
        $$('.qdd-opt', dd).forEach((opt) => {
          opt.onclick = (e) => {
            e.stopPropagation();
            closeAllDropdowns();
            const prod = prods.find((p) => p.id === opt.dataset.val);
            if (prod) linkProduct(idx, prod);
          };
        });
      };
      bindDropdowns(box, (dd, val) => {
        const idx = +dd.dataset.i;
        const prod = prods.find((p) => p.id === val);
        if (prod) linkProduct(idx, prod);
      });
      $$('[data-item-search]', box).forEach((inp) => {
        const idx = +inp.dataset.itemSearch;
        const dd = inp.closest('.qdd');
        const refreshList = (filterTerm) => {
          const term = filterTerm.trim().toLowerCase();
          const filtered = term
            ? prods.filter(
                (p) =>
                  p.name.toLowerCase().includes(term) ||
                  (p.description || '').toLowerCase().includes(term) ||
                  (p.code || '').toLowerCase().includes(term)
              )
            : prods;
          const opts = filtered.map((p) => ({
            value: p.id,
            title: p.name,
            sub: `${money(p.rate)} · ${Number(p.gst ?? 0)}% GST${p.description ? ' · ' + p.description : ''}`,
            img: hasImg ? p.image || '' : '',
            selected: items[idx].productId === p.id
          }));
          dd.querySelector('.qdd-list').innerHTML = ddOptionsHtml(
            opts,
            filtered.length,
            prods.length ? 'No matching items.' : 'No saved items yet. Click above to create one.'
          );
          attachOptClicks(dd, idx);
        };
        inp.onclick = (e) => {
          e.stopPropagation();
          closeAllDropdowns(dd);
          dd.classList.add('open');
          dd.querySelector('.qdd-toggle')?.setAttribute('aria-expanded', 'true');
          refreshList(inp.value);
        };
        inp.onfocus = () => {
          closeAllDropdowns(dd);
          dd.classList.add('open');
          dd.querySelector('.qdd-toggle')?.setAttribute('aria-expanded', 'true');
          refreshList(inp.value);
        };
        inp.oninput = () => {
          items[idx].name = inp.value;
          if (items[idx].productId) {
            const linked = prods.find((p) => p.id === items[idx].productId);
            if (!linked || linked.name !== inp.value) items[idx].productId = '';
          }
          closeAllDropdowns(dd);
          dd.classList.add('open');
          dd.querySelector('.qdd-toggle')?.setAttribute('aria-expanded', 'true');
          refreshList(inp.value);
        };
      });
      $$('[data-createparam]', box).forEach((b) => {
        b.onclick = (e) => {
          e.stopPropagation();
          closeAllDropdowns();
          const idx = +b.dataset.createparam;
          openCreateParameterModal((prod) => linkProduct(idx, prod), items[idx]?.name || '');
        };
      });
    };

    const redraw = () => {
      $('#quoteItems', m).innerHTML = itemRowsHtml(items);
      bindItems();
      updateTotals();
    };

    $$('[data-acc-toggle]', m).forEach((btn) => {
      btn.onclick = () => btn.closest('.accordion').classList.toggle('open');
    });
    const bankSel = $('#qBankSelect', m);
    if (bankSel) {
      bankSel.onchange = () => {
        const picked = savedBanks.find((b) => b.id === bankSel.value);
        if (!picked) return;
        $('#qBank', m).value = picked.bank || '';
        $('#qHolder', m).value = picked.holder || '';
        $('#qAccount', m).value = picked.account || '';
        $('#qIfsc', m).value = picked.ifsc || '';
        toast(`Selected ${picked.label || picked.bank}`);
      };
    }

    $('#addLine', m).onclick = () => {
      items.push({ productId: '', name: '', description: '', image: '', qty: 1, unit: 'Nos', rate: 0, discount: 0, gst: 18 });
      redraw();
      const last = m.querySelector(`[data-item-search="${items.length - 1}"]`);
      last?.focus();
    };

    $('#autoRoundBtn', m).onclick = () => {
      const temp = {
        items,
        extra: safeNum($('#qExtra', m).value),
        roundoff: 0,
        overallDiscount: safeNum($('#qOverallDisc', m).value, 0, 100)
      };
      const t = quoteTotals(temp).total;
      const delta = +(Math.round(t) - t).toFixed(2);
      $('#qRound', m).value = delta;
      updateTotals();
      toast(`Rounded by ${delta >= 0 ? '+' : ''}${delta.toFixed(2)}`);
    };

    $('#saveAsClientBtn', m).onclick = () => {
      const name = $('#qClientCompany', m).value.trim();
      if (!name) return showFieldError($('#qClientCompany', m), 'Enter a client name first');
      const existing = db.clients.find((x) => x.company === company && (x.companyName || x.name || '').toLowerCase() === name.toLowerCase());
      const payload = {
        id: existing?.id || uid(),
        company,
        companyName: name,
        email: $('#qClientEmail', m).value.trim(),
        phone: $('#qClientPhone', m).value.trim(),
        state: $('#qClientState', m).value.trim(),
        gstin: $('#qClientGstin', m).value.trim(),
        address: $('#qClientAddress', m).value.trim()
      };
      if (existing) Object.assign(existing, payload);
      else db.clients.push(payload);
      save();
      toast(existing ? 'Client details updated' : 'Saved to client directory');
    };

    const saveQuote = async (goPreview, triggerBtn) => {
      clearFieldErrors(m);
      const clientInput = $('#qClientCompany', m);
      const clientCompany = clientInput.value.trim();
      if (!clientCompany) {
        showFieldError(clientInput, 'Client / company name is required');
        return false;
      }
      if (!items.length) {
        toast('Add at least one line item before saving.', 'warn');
        return false;
      }
      const customObj = Object.fromEntries($$('[data-custom]', m).map((el) => [el.dataset.custom, el.value]));
      for (const p of params) {
        if (p.required && !String(customObj[p.key] || '').trim()) {
          const el = m.querySelector(`[data-custom="${p.key}"]`);
          showFieldError(el, `${p.label} is required`);
          return false;
        }
      }
      return runButtonState(
        triggerBtn,
        async () => {
          const data = {
            ...current,
            clientCompany,
            clientEmail: $('#qClientEmail', m).value.trim(),
            clientPhone: $('#qClientPhone', m).value.trim(),
            clientState: $('#qClientState', m).value.trim(),
            clientGstin: $('#qClientGstin', m).value.trim(),
            clientAddress: $('#qClientAddress', m).value.trim(),
            subject: $('#qSubject', m).value.trim(),
            due: $('#qDue', m).value,
            paymentTerms,
            bank: $('#qBank', m).value.trim(),
            holder: $('#qHolder', m).value.trim(),
            account: $('#qAccount', m).value.trim(),
            ifsc: $('#qIfsc', m).value.trim(),
            custom: customObj,
            items: JSON.parse(JSON.stringify(items)),
            extra: safeNum($('#qExtra', m).value),
            roundoff: Number($('#qRound', m).value) || 0,
            overallDiscount: safeNum($('#qOverallDisc', m).value, 0, 100),
            note: $('#qNote', m).value,
            terms: $('#qTerms', m).value,
            updated: new Date().toISOString()
          };
          const calcData = quoteTotals(data);
          data.subtotal = calcData.calc.sub;
          data.lineDiscount = calcData.calc.disc;
          data.taxable = calcData.calc.taxable;
          data.tax = calcData.calc.tax;
          data.extra = calcData.calc.extra;
          data.roundoff = calcData.calc.round;
          data.overallDiscount = Math.min(100, Math.max(0, Number(data.overallDiscount) || 0));
          data.overallDiscountAmount=calcData.overallDiscountAmount;
          data.total = calcData.total;
          data.status = normalizeStatus(current.status);

          if (editing) {
            let ix = db.quotes.findIndex((x) => x.id === editing.id && x.company === company);
            if (ix < 0) ix = db.quotes.findIndex((x) => x.id === editing.id);
            if (ix >= 0) db.quotes[ix] = data;
            else db.quotes.push(data);
          } else {
            db.quotes.push(data);
          }
          if (!save()) return false;
          toast(editing ? 'Quotation updated' : 'Quotation saved');
          setTimeout(() => {
            mObj.close();
            render();
            if (goPreview) showPreview(data.id);
          }, 50);
          return true;
        },
        'Saved!',
        420
      );
    };

    $('#openMobileSum', m).onclick = () => {
      const totals = updateTotals();
      const c = totals.calc;
      const same = isSameState($('#qClientState', m)?.value || '', co.state);
      const sheet = document.createElement('div');
      sheet.className = 'sheet-backdrop';
      sheet.innerHTML = `<div class="action-sheet" role="dialog" aria-modal="true" aria-label="Financial summary">
        <div class="sheet-grab"></div>
        <div class="sheet-head"><b>Financial Summary</b><span>Tax mode: ${same ? 'CGST + SGST (intra-state)' : 'IGST (inter-state)'}</span></div>
        <div class="sum-row"><span>Subtotal</span><b>${money(c.sub)}</b></div>
        ${c.disc > 0 ? `<div class="sum-row deduct"><span>Line discounts</span><b>− ${money(c.disc)}</b></div>` : ''}
        <div class="sum-row"><span>Taxable value</span><b>${money(c.taxable)}</b></div>
        ${totals.overallDiscountAmount > 0 ? `<div class="sum-row deduct"><span>Overall discount</span><b>− ${money(totals.overallDiscountAmount)}</b></div>` : ''}
        <div class="sum-row"><span>GST</span><b>${money(c.tax)}</b></div>
        ${c.extra > 0 ? `<div class="sum-row"><span>Additional charges</span><b>${money(c.extra)}</b></div>` : ''}
        ${c.round !== 0 ? `<div class="sum-row"><span>Round-off</span><b>${c.round > 0 ? '+' : '−'} ${money(Math.abs(c.round))}</b></div>` : ''}
        <div class="sum-grand"><span>Grand Total</span><strong>${money(totals.total)}</strong></div>
        <button type="button" class="sheet-cancel">Close</button>
      </div>`;
      document.body.append(sheet);
      sheet.querySelector('.sheet-cancel').onclick = () => sheet.remove();
      sheet.onclick = (e) => { if (e.target === sheet) sheet.remove(); };
    };

    $('#qExtra', m).oninput = updateTotals;
    $('#qRound', m).oninput = updateTotals;
    $('#qOverallDisc', m).oninput = updateTotals;
    $('#qClientState', m).oninput = updateTotals;
    $('#saveQuote', m).onclick = (e) => saveQuote(false, e.currentTarget);
    $('#savePreview', m).onclick = (e) => saveQuote(true, e.currentTarget);
    $('#saveQuoteMob', m).onclick = (e) => saveQuote(false, e.currentTarget);
    $('#savePreviewMob', m).onclick = (e) => saveQuote(true, e.currentTarget);

    bindClientPicker();
    bindPayment();
    bindNoteTpl();
    bindTermTpl();
    bindItems();
    updateTotals();
  }

  /* =========================================================================
     8. Quotation Preview & Printable A4 Document
     ========================================================================= */
  function showPreview(id) {
    const q = db.quotes.find((x) => x.id === id && x.company === company) || db.quotes.find((x) => x.id === id);
    if (!q) return;
    const c = companyDataFor(q.company);
    const recipient = q.clientCompany || q.clientName || 'Customer';
    const live = quoteTotals(JSON.parse(JSON.stringify(q)));
    const lc = live.calc;
    const hasLineDisc = (q.items || []).some((x) => safeNum(x.discount) > 0);
    const same = isSameState(q.clientState, c.state);
    const bank = q.bank ?? c.bank;
    const holder = q.holder ?? c.holder;
    const account = q.account ?? c.account;
    const ifsc = q.ifsc ?? c.ifsc;
    const cParams = Array.isArray(c.params) ? c.params : companyParams();
    const customEntries = Object.entries(q.custom || {}).filter(([, v]) => String(v || '').trim());

    const docHtml = `<div class="quote-paper" id="printQuote" data-quote-theme="${esc(q.company || company)}">
      <div class="qp-accent-bar"></div>
      <div class="qp-inner">
        <div class="qp-header">
          <div>
            <h2 class="qp-company-name">${esc(c.name)}</h2>
            <div class="qp-company-meta">
              ${c.address ? `${esc(c.address)}<br>` : ''}
              ${c.state ? `State: ${esc(c.state)}<br>` : ''}
              ${c.phone || c.email ? `${[c.phone ? 'P: ' + esc(c.phone) : '', c.email ? 'E: ' + esc(c.email) : ''].filter(Boolean).join(' · ')}<br>` : ''}
              ${c.gstin ? `<b>GSTIN:</b> ${esc(c.gstin)}` : ''}
            </div>
          </div>
          <div class="qp-doc-right">
            <div class="qp-doc-title">QUOTATION</div>
            <table class="qp-meta-table">
              <tr><td>Quote No</td><td>${esc(q.id)}</td></tr>
              <tr><td>Date</td><td>${fmtDate(q.created)}</td></tr>
              <tr><td>Valid Until</td><td>${q.due ? fmtDate(q.due) : '—'}</td></tr>
            </table>
          </div>
        </div>
        <div class="qp-metallic-line"></div>

        <div class="qp-parties">
          <div class="qp-party-box">
            <h4>Bill To</h4>
            <p class="qp-party-name">${esc(recipient)}</p>
            ${q.clientAddress ? `<p>${esc(q.clientAddress)}</p>` : ''}
            ${q.clientState ? `<p>State: ${esc(q.clientState)}</p>` : ''}
            ${q.clientPhone ? `<p>P: ${esc(q.clientPhone)}</p>` : ''}
            ${q.clientEmail ? `<p>E: ${esc(q.clientEmail)}</p>` : ''}
            ${q.clientGstin ? `<p><b>GSTIN:</b> ${esc(q.clientGstin)}</p>` : ''}
          </div>
          <div class="qp-party-box">
            <h4>From</h4>
            <p class="qp-party-name">${esc(c.name)}</p>
            ${c.address ? `<p>${esc(c.address)}</p>` : ''}
            ${c.state ? `<p>State: ${esc(c.state)}</p>` : ''}
            ${c.phone ? `<p>P: ${esc(c.phone)}</p>` : ''}
            ${c.email ? `<p>E: ${esc(c.email)}</p>` : ''}
            ${c.gstin ? `<p><b>GSTIN:</b> ${esc(c.gstin)}</p>` : ''}
          </div>
        </div>

        ${q.subject ? `<div class="qp-subject"><b>Subject:</b> ${esc(q.subject)}</div>` : ''}

        <table class="qp-table">
          <thead>
            <tr>
              <th style="width:42%">Item & Description</th>
              <th class="num">Qty</th>
              <th class="num">Rate</th>
              ${hasLineDisc ? '<th class="num">Disc</th>' : ''}
              <th class="num">GST</th>
              <th class="num">Amount</th>
            </tr>
          </thead>
          <tbody>
            ${(live.items || [])
              .map((x) => {
                const safeSrc = safeImgSrc(x.image);
                return `<tr>
                  <td>
                    <div class="qp-item-cell">
                      ${safeSrc ? `<img class="qp-item-img" src="${esc(safeSrc)}" alt="">` : ''}
                      <div>
                        <b>${esc(x.name || x.description || 'Item')}</b>
                        ${x.hsn ? `<span style="font-size:9.5px;color:#64748b;margin-left:6px">HSN: ${esc(x.hsn)}</span>` : ''}
                        ${x.name && x.description ? `<div class="qp-item-desc">${esc(x.description)}</div>` : ''}
                      </div>
                    </div>
                  </td>
                  <td class="num">${x.qty} ${esc(x.unit || '')}</td>
                  <td class="num">${money(x.rate)}</td>
                  ${hasLineDisc ? `<td class="num">${x.discount ? x.discount + '%' : '—'}</td>` : ''}
                  <td class="num">${x.gst || 0}%</td>
                  <td class="num"><b>${money(x.amount)}</b></td>
                </tr>`;
              })
              .join('')}
          </tbody>
        </table>

        <div class="qp-bottom-grid">
          <div class="qp-tax-note">
            <b>Tax Summary (${same ? 'Intra-State' : 'Inter-State'})</b><br>
            ${same ? `CGST: ${money(lc.tax / 2)} · SGST: ${money(lc.tax / 2)}` : `IGST: ${money(lc.tax)}`}<br>
            All applicable taxes shown above are included in the grand total.
          </div>
          <div class="qp-totals">
            <div class="qp-trow"><span>Subtotal</span><b>${money(lc.sub)}</b></div>
            ${lc.disc > 0 ? `<div class="qp-trow"><span>Line Discount</span><b>− ${money(lc.disc)}</b></div>` : ''}
            <div class="qp-trow"><span>Taxable Value</span><b>${money(lc.taxable)}</b></div>
            ${live.overallDiscountAmount > 0 ? `<div class="qp-trow"><span>Overall Discount (${safeNum(q.overallDiscount, 0, 100)}%)</span><b>− ${money(live.overallDiscountAmount)}</b></div>` : ''}
            <div class="qp-trow"><span>${same ? 'CGST + SGST' : 'IGST'}</span><b>${money(lc.tax)}</b></div>
            ${lc.extra > 0 ? `<div class="qp-trow"><span>Additional Charges</span><b>${money(lc.extra)}</b></div>` : ''}
            ${lc.round !== 0 ? `<div class="qp-trow"><span>Round-off</span><b>${lc.round > 0 ? '+' : '−'} ${money(Math.abs(lc.round))}</b></div>` : ''}
            <div class="qp-trow grand"><span>Grand Total</span><b>${money(live.total)}</b></div>
          </div>
        </div>

        <div class="qp-words"><b>Amount in words:</b> ${esc(amountInWords(live.total))}</div>

        <div class="qp-extra-info">
          ${q.paymentTerms ? `<p><b>Payment Terms:</b> ${esc(q.paymentTerms)}</p>` : ''}
          ${q.note ? `<p><b>Note:</b> ${esc(q.note)}</p>` : ''}
          ${q.terms ? `<p><b>Terms & Conditions:</b>\n${esc(q.terms)}</p>` : ''}
          ${customEntries.map(([k, v]) => `<p><b>${esc(cParams.find((p) => p.key === k)?.label || k)}:</b> ${esc(v)}</p>`).join('')}
        </div>

        ${
          bank || holder || account || ifsc
            ? `<div class="qp-bank">
                <h4>Bank Payment Details</h4>
                <div class="qp-bank-grid">
                  <div><span>Bank Name:</span> <b>${esc(bank || '—')}</b></div>
                  <div><span>Account Holder:</span> <b>${esc(holder || '—')}</b></div>
                  <div><span>Account No:</span> <b class="tnum">${esc(account || '—')}</b></div>
                  <div><span>IFSC / Branch:</span> <b class="tnum">${esc(ifsc || '—')}</b></div>
                </div>
              </div>`
            : ''
        }
      </div>
      <div class="qp-footer">
        <span>For enquiries: ${[c.phone, c.email].filter(Boolean).map(esc).join(' · ') || esc(c.name)}</span>
        <span>Thank you for your business</span>
      </div>
    </div>`;

    const mObj = modal({
      title: `Quotation · ${q.id}`,
      cls: 'preview-modal',
      badgeHtml: '',
      body: `<div class="preview-toolbar no-print">
        <div class="actions">
          <button type="button" class="btn btn-primary" id="printNow">${ic('printer', 'ic-sm')}<span>Print / Save PDF</span></button>
          <button type="button" class="btn" id="sendEmail">${ic('mail', 'ic-sm')}<span>Email</span></button>
          <button type="button" class="btn" id="sendWA">${ic('message', 'ic-sm')}<span>WhatsApp</span></button>
        </div>
        <div class="actions">
          <button type="button" class="btn" id="editQuote">${ic('edit', 'ic-sm')}<span>Edit</span></button>
          <button type="button" class="btn" id="duplicateQuote">${ic('copy', 'ic-sm')}<span>Duplicate</span></button>
          <button type="button" class="btn btn-icon btn-danger" id="delQuotePrev" title="Delete quotation" aria-label="Delete quotation">${ic('trash', 'ic-sm')}</button>
        </div>
      </div>${docHtml}`
    });

    const m = mObj.el;
    $('#printNow', m).onclick = () => window.print();
    $('#sendEmail', m).onclick = () => emailQuote(q);
    $('#sendWA', m).onclick = () => whatsappQuote(q);
    $('#editQuote', m).onclick = () => {
      mObj.close();
      quoteModal(q);
    };
    $('#duplicateQuote', m).onclick = async () => {
      mObj.close();
      await duplicateQuote(q);
    };
    $('#delQuotePrev', m).onclick = async () => {
      const ok = await deleteQuoteFlow(q.id);
      if (ok) mObj.close();
    };
  }

  function emailQuote(q) {
    const c = companyDataFor(q.company);
    const recipient = q.clientCompany || q.clientName || 'Customer';
    const subject = encodeURIComponent(`Quotation ${q.id} - ${c.name}`);
    const body = encodeURIComponent(
      `Dear ${recipient},\n\nPlease find our quotation summary below.\nQuotation ID: ${q.id}\nTotal: ${money(q.total)}\nValid until: ${q.due ? fmtDate(q.due) : '—'}\n\nPlease attach/refer to the PDF quotation for full item details. Feel free to reply with any questions.\n\nWarm regards,\n${c.name}\n${c.phone || ''}`
    );
    location.href = `mailto:${encodeURIComponent(q.clientEmail || '')}?subject=${subject}&body=${body}`;
    toast('Opening email client…', 'info');
  }

  function whatsappQuote(q) {
    const c = companyDataFor(q.company);
    const recipient = q.clientCompany || q.clientName || 'Customer';
    const cleanPhone = String(q.clientPhone || '').replace(/[^\d]/g, '');
    const text = encodeURIComponent(
      `Dear ${recipient}, quotation ${q.id} from ${c.name}. Total: ${money(q.total)}. Valid until: ${q.due ? fmtDate(q.due) : '—'}. Please let us know if you have any questions.`
    );
    const url = cleanPhone.length >= 10 ? `https://wa.me/${cleanPhone}?text=${text}` : `https://wa.me/?text=${text}`;
    window.open(url, '_blank', 'noopener,noreferrer');
    toast('Opening WhatsApp…', 'info');
  }

  async function duplicateQuote(q) {
    const copy = JSON.parse(JSON.stringify(q));
    copy.id = await allocateId();
    copy.status = 'Pending';
    copy.created = new Date().toISOString();
    copy.due = defaultDue();
    quoteModal(copy);
  }

  async function deleteQuoteFlow(id) {
    const ok = await confirmDialog({
      title: 'Delete quotation?',
      message: `Quotation ${id} will be permanently removed from this device.`,
      confirmText: 'Hold to delete',
      holdToConfirm: true,
      danger: true
    });
    if (!ok) return false;
    const targetQuote = db.quotes.find((x) => x.id === id && x.company === company);
    if (targetQuote) queuePendingDelete(company, 'quotes', targetQuote.id, targetQuote._version);
    db.quotes = db.quotes.filter((x) => !(x.id === id && x.company === company));
    save();
    render();
    toast(`Deleted ${id}`);
    return true;
  }

  /* =========================================================================
     9. Client & Product Modals
     ========================================================================= */
  function clientModal(c) {
    const co = companyData();
    const mObj = modal({
      title: c ? 'Edit Client' : 'Add Client',
      cls: 'mini',
      body: `<div class="form-grid">
        <div class="field span-2"><label>Company / Client name <span class="req">*</span></label><input id="clCompany" value="${esc(c?.companyName || c?.name || '')}" placeholder="e.g. Horizon Interiors Pvt. Ltd."></div>
        <div class="field span-2"><label>Contact person</label><input id="clContact" value="${esc(c?.contactPerson || '')}" placeholder="Optional primary contact"></div>
        <div class="field"><label>Email</label><input id="clEmail" type="email" value="${esc(c?.email || '')}" placeholder="accounts@client.com"></div>
        <div class="field"><label>Phone</label><input id="clPhone" type="tel" value="${esc(c?.phone || '')}" placeholder="+91 98765 43210"></div>
        <div class="field">
          <label>State (GST)</label>
          <input id="clState" list="clStatesList" value="${esc(c?.state || '')}" placeholder="${esc(co.state || 'e.g. Maharashtra')}">
          <datalist id="clStatesList">${IN_STATES.map((s) => `<option value="${s}">`).join('')}</datalist>
        </div>
        <div class="field"><label>GSTIN</label><input id="clGst" value="${esc(c?.gstin || '')}" placeholder="Optional GSTIN"></div>
        <div class="field span-2"><label>Billing address</label><textarea id="clAddress" rows="2" placeholder="Street, city, PIN code">${esc(c?.address || '')}</textarea></div>
      </div>`,
      footer: `<button type="button" class="btn" id="cancelClient">Cancel</button>
               <button type="button" class="btn btn-primary" id="saveClient">${btnInner('Save client', 'check')}</button>`
    });
    const m = mObj.el;
    $('#clCompany', m).focus();
    $('#cancelClient', m).onclick = mObj.close;
    $('#saveClient', m).onclick = (e) => {
      clearFieldErrors(m);
      const nameEl = $('#clCompany', m);
      const companyName = nameEl.value.trim();
      if (!companyName) return showFieldError(nameEl, 'Enter a company or client name');
      runButtonState(
        e.currentTarget,
        async () => {
          const x = {
            id: c?.id || uid(),
            company,
            companyName,
            contactPerson: $('#clContact', m).value.trim(),
            email: $('#clEmail', m).value.trim(),
            phone: $('#clPhone', m).value.trim(),
            state: $('#clState', m).value.trim(),
            gstin: $('#clGst', m).value.trim(),
            address: $('#clAddress', m).value.trim()
          };
          if (c) Object.assign(c, x);
          else db.clients.push(x);
          if (!save()) return false;
          toast(c ? 'Client updated' : 'Client added');
          setTimeout(() => {
            mObj.close();
            render();
          }, 80);
          return true;
        },
        'Saved!',
        350
      );
    };
  }

  function bindParamImagePicker(container, getImg, setImg) {
    const file = container.querySelector('[data-imgfile]');
    const clear = container.querySelector('[data-imgclear]');
    const prev = container.querySelector('[data-imgprev]');
    const sync = () => {
      const s = safeImgSrc(getImg());
      if (prev) {
        prev.src = s;
        prev.classList.toggle('hide', !s);
      }
      if (clear) clear.classList.toggle('hide', !s);
    };
    if (file) {
      file.onchange = (e) => {
        const f = e.target.files?.[0];
        if (!f) return;
        readImg(f, (url) => {
          setImg(url);
          sync();
        });
        e.target.value = '';
      };
    }
    if (clear) {
      clear.onclick = () => {
        setImg('');
        sync();
      };
    }
    sync();
  }

  function productModal(p, onSaved, initialName = '') {
    let imgData = p?.image || '';
    const hasImg = company === 'alliance';
    const imgHtml = hasImg
      ? `<div class="field span-2"><label>Product thumbnail</label><div class="param-img-row"><img class="param-thumb ${safeImgSrc(imgData) ? '' : 'hide'}" data-imgprev src="${esc(safeImgSrc(imgData))}" alt=""><label class="btn btn-sm" for="prImgFile">${ic('image', 'ic-sm')}Upload image</label><input id="prImgFile" data-imgfile type="file" accept="image/png,image/jpeg,image/webp,image/gif" class="hide"><button type="button" class="btn btn-sm btn-danger ${imgData ? '' : 'hide'}" data-imgclear>Remove</button></div></div>`
      : '';

    const mObj = modal({
      title: p ? 'Edit Item' : onSaved ? 'Create Catalogue Item' : 'Add Product / Parameter',
      cls: 'mini',
      body: `<div class="form-grid">
        <div class="field span-2"><label>Item / Parameter name <span class="req">*</span></label><input id="prName" value="${esc(p?.name || initialName)}" placeholder="e.g. LED Panel 40W"></div>
        <div class="field span-2"><label>Description / Specification</label><textarea id="prDesc" rows="2" placeholder="Material, finish, size or scope">${esc(p?.description || '')}</textarea></div>
        ${imgHtml}
        <div class="field"><label>Unit</label><input id="prUnit" value="${esc(p?.unit || 'Nos')}" placeholder="Nos / Sq.ft / Set"></div>
        <div class="field"><label>Default rate (₹)</label><input id="prRate" type="number" min="0" step="0.01" value="${p?.rate ?? 0}"></div>
        <div class="field"><label>GST %</label><input id="prGst" type="number" min="0" max="100" step="0.1" value="${p?.gst ?? 18}"></div>
        <div class="field"><label>Item code</label><input id="prCode" value="${esc(p?.code || '')}" placeholder="Optional SKU"></div>
        <div class="field span-2"><label>HSN / SAC code</label><input id="prHsn" value="${esc(p?.hsn || '')}" placeholder="Optional tax classification code"></div>
      </div>`,
      footer: `<button type="button" class="btn" id="cancelProd">Cancel</button>
               <button type="button" class="btn btn-primary" id="saveProduct">${btnInner(onSaved ? 'Save & link' : 'Save item', 'check')}</button>`
    });
    const m = mObj.el;
    if (hasImg) bindParamImagePicker(m, () => imgData, (v) => { imgData = v; });
    $('#prName', m).focus();
    $('#cancelProd', m).onclick = mObj.close;
    $('#saveProduct', m).onclick = (e) => {
      clearFieldErrors(m);
      const nameEl = $('#prName', m);
      const name = nameEl.value.trim();
      if (!name) return showFieldError(nameEl, 'Enter an item name');
      runButtonState(
        e.currentTarget,
        async () => {
          const x = {
            id: p?.id || uid(),
            company,
            name,
            code: $('#prCode', m).value.trim(),
            hsn: $('#prHsn', m).value.trim(),
            unit: $('#prUnit', m).value.trim() || 'Nos',
            rate: safeNum($('#prRate', m).value),
            gst: safeNum($('#prGst', m).value, 0, 100),
            description: $('#prDesc', m).value.trim(),
            image: hasImg ? imgData : p?.image || ''
          };
          if (p) Object.assign(p, x);
          else db.products.push(x);
          if (!save()) return false;
          setTimeout(() => {
            mObj.close();
            if (onSaved) {
              onSaved(x);
              toast('Item created & linked');
            } else {
              render();
              toast(p ? 'Item updated' : 'Item added');
            }
          }, 80);
          return true;
        },
        'Saved!',
        350
      );
    };
  }

  function openCreateParameterModal(onSaved, initialName = '') {
    productModal(null, onSaved, initialName);
  }

  /* =========================================================================
     10. Page Event Binding
     ========================================================================= */
  function bindQuoteRowActions() {
    $$('[data-editquote]').forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        const q = db.quotes.find((x) => x.id === b.dataset.editquote && x.company === company) || db.quotes.find((x) => x.id === b.dataset.editquote);
        if (q) quoteModal(q);
      };
    });
    $$('[data-delquote]').forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        deleteQuoteFlow(b.dataset.delquote);
      };
    });
    bindSwipeCards();
    $$('[data-preview]').forEach((el) => {
      el.onclick = () => showPreview(el.dataset.preview);
    });
    $$('[data-preview-btn]').forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        showPreview(b.dataset.previewBtn);
      };
    });
    $$('[data-status-id]').forEach((sel) => {
      sel.onclick = (e) => e.stopPropagation();
      sel.onchange = () => {
        const q = db.quotes.find((x) => x.id === sel.dataset.statusId && x.company === company);
        if (!q) return;
        q.status = sel.value;
        q.updated = new Date().toISOString();
        sel.className = `status-sel ${sel.value}`;
        save();
        toast(`Marked as ${sel.value}`);
        if (page === 'quotes') {
          const tabs = $('.filter-tabs');
          if (tabs) {
            const all = db.quotes.filter((x) => x.company === company);
            $$('[data-status-tab]', tabs).forEach((t) => {
              const v = t.dataset.statusTab;
              const cnt = v ? all.filter((x) => x.status === v).length : all.length;
              const cntEl = t.querySelector('.ftab-cnt');
              if (cntEl) cntEl.textContent = cnt;
            });
          }
        }
      };
    });
    $$('[data-qmenu]').forEach((b) => {
      b.onclick = (e) => {
        e.stopPropagation();
        const q = db.quotes.find((x) => x.id === b.dataset.qmenu && x.company === company) || db.quotes.find((x) => x.id === b.dataset.qmenu);
        if (!q) return;
        openRowActions(
          b,
          { title: q.id, subtitle: `${q.clientCompany || q.clientName || 'Client'} · ${money(q.total)}` },
          [
            { label: 'Preview & Print PDF', icon: 'printer', onClick: () => showPreview(q.id) },
            { label: 'Edit quotation', icon: 'edit', onClick: () => quoteModal(q) },
            { label: 'Duplicate', icon: 'copy', onClick: () => duplicateQuote(q) },
            'sep',
            { label: 'Send via Email', icon: 'mail', onClick: () => emailQuote(q) },
            { label: 'Send via WhatsApp', icon: 'message', onClick: () => whatsappQuote(q) },
            'sep',
            { label: 'Delete quotation', icon: 'trash', danger: true, onClick: () => deleteQuoteFlow(q.id) }
          ]
        );
      };
    });
  }

  function bindClientRows() {
    $$('[data-editclient]').forEach((b) => {
      b.onclick = () => {
        const c = db.clients.find((x) => x.id === b.dataset.editclient);
        if (c) clientModal(c);
      };
    });
    $$('[data-quoteclient]').forEach((b) => {
      b.onclick = () => {
        const c = db.clients.find((x) => x.id === b.dataset.quoteclient);
        if (c) quoteModal(null, c);
      };
    });
    $$('[data-delclient]').forEach((b) => {
      b.onclick = async () => {
        const c = db.clients.find((x) => x.id === b.dataset.delclient);
        if (!c) return;
        const ok = await confirmDialog({
          title: 'Delete client?',
          message: `Remove "${c.companyName || c.name}" from your directory? Existing quotations will keep their saved details.`,
          confirmText: 'Hold to delete',
          holdToConfirm: true
        });
        if (!ok) return;
        queuePendingDelete(c.company || company, 'clients', c.id, c._version);
        db.clients = db.clients.filter((x) => x.id !== c.id);
        save();
        render();
        toast('Client deleted');
      };
    });
    const eac = $('#emptyAddClient');
    if (eac) eac.onclick = () => clientModal();
  }

  function bindProductRows() {
    $$('[data-editproduct]').forEach((b) => {
      b.onclick = () => {
        const p = db.products.find((x) => x.id === b.dataset.editproduct);
        if (p) productModal(p);
      };
    });
    $$('[data-delproduct]').forEach((b) => {
      b.onclick = async () => {
        const p = db.products.find((x) => x.id === b.dataset.delproduct);
        if (!p) return;
        const ok = await confirmDialog({
          title: 'Delete item?',
          message: `Remove "${p.name}" from your catalogue? Existing quotations keep their line items.`,
          confirmText: 'Hold to delete',
          holdToConfirm: true
        });
        if (!ok) return;
        queuePendingDelete(p.company || company, 'products', p.id, p._version);
        db.products = db.products.filter((x) => x.id !== p.id);
        save();
        render();
        toast('Item deleted');
      };
    });
    const sa = $('#showAllProds');
    if (sa) {
      sa.onclick = () => {
        $('#productsContainer').innerHTML = productsContentHtml(getFilteredProducts(), true);
        bindProductRows();
      };
    }
    const eap = $('#emptyAddProduct');
    if (eap) eap.onclick = () => productModal();
  }

  function bindPage() {
    const on = (id, fn) => {
      const e = $('#' + id);
      if (e) e.onclick = fn;
    };

    on('newQuote', () => quoteModal());
    on('newQuote2', () => quoteModal());
    on('emptyNewQuote', () => quoteModal());
    on('viewAll', () => navigateTo('quotes', 'left'));
    on('addClient', () => clientModal());
    on('addProduct', () => productModal());
    on('importItemsCsv', importItemsCsvModal);
    on('openDesigner', () => navigateTo('designer', 'left'));
    on('jumpSettings', () => navigateTo('settings', 'left'));
    $$('[data-settings-acc]').forEach((btn) => {
      btn.onclick = () => btn.closest('.accordion')?.classList.toggle('open');
    });

    $$('[data-jump-status]').forEach((el) => {
      const go = () => {
        quoteStatusFilter = el.dataset.jumpStatus;
        page = 'quotes';
        render();
      };
      el.onclick = go;
      el.onkeydown = (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          go();
        }
      };
    });

    // Quotations page controls
    $$('[data-status-tab]').forEach((b) => {
      b.onclick = () => {
        quoteStatusFilter = b.dataset.statusTab;
        renderPage();
      };
    });
    const qs = $('#qsearch');
    if (qs) {
      qs.oninput = () => {
        quoteSearchTerm = qs.value;
        $('#quotesContainer').innerHTML = quotesContentHtml(getFilteredQuotes());
        bindQuoteRowActions();
        const clr = $('#clearQuoteFilters');
        if (clr) clr.onclick = () => { quoteSearchTerm = ''; quoteStatusFilter = ''; renderPage(); };
      };
    }
    on('qsearchClear', () => { quoteSearchTerm = ''; renderPage(); });
    const qSort = $('#qSort');
    if (qSort) {
      qSort.onchange = () => {
        quoteSort = qSort.value;
        $('#quotesContainer').innerHTML = quotesContentHtml(getFilteredQuotes());
        bindQuoteRowActions();
      };
    }
    on('clearQuoteFilters', () => { quoteSearchTerm = ''; quoteStatusFilter = ''; renderPage(); });
    on('csv', exportCSV);
    bindQuoteRowActions();

    // Clients controls
    const cs = $('#clientSearch');
    if (cs) {
      cs.oninput = () => {
        clientSearchTerm = cs.value;
        $('#clientsContainer').innerHTML = clientsContentHtml(getFilteredClients());
        bindClientRows();
      };
    }
    on('clientClear', () => { clientSearchTerm = ''; renderPage(); });
    bindClientRows();

    // Products controls
    const ps = $('#productSearch');
    if (ps) {
      ps.oninput = () => {
        productSearchTerm = ps.value;
        $('#productsContainer').innerHTML = productsContentHtml(getFilteredProducts(), false);
        bindProductRows();
      };
    }
    const gf = $('#gstFilter');
    if (gf) {
      gf.onchange = () => {
        productGstFilter = gf.value;
        $('#productsContainer').innerHTML = productsContentHtml(getFilteredProducts(), false);
        bindProductRows();
      };
    }
    on('prodClear', () => { productSearchTerm = ''; renderPage(); });
    bindProductRows();

    // Form Designer controls
    if (page === 'designer') {
      const refreshLivePreview = () => {
        syncParamsFromDom();
        const box = $('#designerLivePreview');
        if (box) box.innerHTML = designerPreviewHtml(companyParams());
      };
      $$('.param-card [data-param]').forEach((el) => {
        el.oninput = refreshLivePreview;
        el.onchange = () => {
          if (el.dataset.param === 'type') {
            const card = el.closest('.param-card');
            const optsWrap = card.querySelector('[data-opts-wrap]');
            const defWrap = optsWrap?.previousElementSibling;
            const isSel = el.value === 'select';
            optsWrap?.classList.toggle('hide', !isSel);
            defWrap?.classList.toggle('span-2', !isSel);
          }
          refreshLivePreview();
        };
      });
      on('addParam', () => {
        syncParamsFromDom();
        companyParams().push({
          key: 'field_' + uid().slice(0, 8),
          label: 'New field',
          type: 'text',
          required: false,
          visible: true,
          defaultValue: '',
          options: ''
        });
        renderPage();
      });
      on('saveParams', (e) => {
        syncParamsFromDom();
        runButtonState(
          e.currentTarget,
          async () => {
            if (!save()) return false;
            toast('Custom fields saved');
            return true;
          },
          'Saved!',
          550
        );
      });
      on('resetParams', async () => {
        const ok = await confirmDialog({
          title: 'Restore starter fields?',
          message: `This resets the ${companyData().name} custom field list back to Delivery Location and Additional Notes.`,
          confirmText: 'Hold to restore',
          holdToConfirm: true,
          danger: false
        });
        if (!ok) return;
        companyData().params = defaultParams();
        save();
        renderPage();
        toast('Starter fields restored');
      });
      $$('[data-rmparam]').forEach((b) => {
        b.onclick = () => {
          syncParamsFromDom();
          companyParams().splice(+b.dataset.rmparam, 1);
          renderPage();
        };
      });
      $$('[data-up]').forEach((b) => {
        b.onclick = () => {
          syncParamsFromDom();
          moveParam(+b.dataset.up, -1);
        };
      });
      $$('[data-down]').forEach((b) => {
        b.onclick = () => {
          syncParamsFromDom();
          moveParam(+b.dataset.down, 1);
        };
      });
    }

    // Settings controls
    if (page === 'settings') {
      const pfx = $('#coPrefix');
      if (pfx) {
        pfx.oninput = () => {
          const clean = pfx.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) || 'QTE';
          const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' }).replaceAll('-', '');
          const el = $('#prefixPreview');
          if (el) el.textContent = `${clean}-${today}-001`;
        };
      }
      on('saveSettings', (e) => {
        runButtonState(
          e.currentTarget,
          async () => {
            const c = companyData();
            Object.assign(c, {
              name: $('#coName').value.trim() || c.name,
              prefix: $('#coPrefix').value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6) || 'QTE',
              address: $('#coAddress').value.trim(),
              state: $('#coState').value.trim(),
              gstin: $('#coGstin').value.trim(),
              phone: $('#coPhone').value.trim(),
              email: $('#coEmail').value.trim(),
              validity: Math.max(1, Math.min(365, Number($('#coValidity').value) || 15)),
              terms: $('#coTerms').value
            });
            syncLegacyBankFields(c);
            if (!save()) return false;
            toast('Company settings saved');
            setTimeout(() => render(), 450);
            return true;
          },
          'Saved!',
          420
        );
      });
      on('addBankBtn', () => bankAccountModal());
      $$('[data-editbank]').forEach((b) => {
        b.onclick = () => {
          const found = companyBanks().find((x) => x.id === b.dataset.editbank);
          if (found) bankAccountModal(found);
        };
      });
      $$('[data-setbank]').forEach((b) => {
        b.onclick = () => {
          const c = companyData();
          for (const acc of companyBanks(c)) acc.isDefault = acc.id === b.dataset.setbank;
          syncLegacyBankFields(c);
          save();
          renderPage();
          toast('Default bank account updated');
        };
      });
      $$('[data-delbank]').forEach((b) => {
        b.onclick = async () => {
          const c = companyData();
          const banks = companyBanks(c);
          const target = banks.find((x) => x.id === b.dataset.delbank);
          if (!target) return;
          const ok = await confirmDialog({
            title: 'Delete bank account?',
            message: `Remove "${target.label || target.bank}" from ${c.name}? Existing quotations keep their saved bank details.`,
            confirmText: 'Hold to delete',
            holdToConfirm: true
          });
          if (!ok) return;
          c.banks = banks.filter((x) => x.id !== target.id);
          if (c.banks.length && !c.banks.some((x) => x.isDefault)) c.banks[0].isDefault = true;
          syncLegacyBankFields(c);
          save();
          renderPage();
          toast('Bank account removed');
        };
      });
      on('backup', backup);
      on('openSignInBtn', () => openAuthModal('login'));
      on('openSetupBtn', () => openAuthModal('setup'));
      on('openChangePwBtn', () => openChangePasswordModal());
      on('openTeamBtn', () => openTeamModal());
      on('cloudSignOutBtn', async () => {
        let serverConfirmed = false;
        try {
          const r = await apiFetch('/api/auth/logout', { method: 'POST' }, 5000, false);
          serverConfirmed = r.ok;
        } catch {
          serverConfirmed = false;
        }
        cloudUser = null;
        wipeLocalBusinessData();
        await probeCloudAuth(true);
        render();
        if (serverConfirmed) {
          toast('Signed out and server session revoked');
        } else {
          toast('Local cache cleared, but server session could not be revoked (offline/error). Retry or use Sign out all devices when online.', 'warn', 5500);
        }
      });
      on('cloudSignOutAllBtn', async () => {
        const ok = await confirmDialog({
          title: 'Sign out all devices?',
          message: 'All active sessions on every device will be revoked, and local cached data on this browser will be cleared.',
          confirmText: 'Hold to revoke all',
          holdToConfirm: true,
          danger: true
        });
        if (!ok) return;
        try {
          const r = await apiFetch('/api/auth/logout-all', { method: 'POST' }, 8000);
          if (!r.ok) throw Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
          cloudUser = null;
          wipeLocalBusinessData();
          render();
          toast('All sessions revoked & local cache cleared');
        } catch (err) {
          toast(`Could not revoke sessions: ${err.message}`, 'err');
        }
      });
      on('checkHealth', async () => {
        const badge = $('#syncBadge');
        const urlVal = $('#apiUrl')?.value.trim() || '';
        localStorage.setItem(API_URL_KEY, urlVal);
        try {
          const r = await fetchWithTimeout(`${apiBaseUrl()}/api/health`, {}, 5000);
          if (!r.ok) throw Error(`HTTP ${r.status}`);
          const data = await r.json();
          if (data.authModes) {
            cloudAuthStatus = { ...cloudAuthStatus, ...data.authModes, checked: true };
          }
          if (badge) {
            badge.className = `sync-status ${data.configured || data.authModes?.setupRequired ? 'ok' : ''}`;
            badge.textContent = cloudUser
              ? `${cloudUser.email} (${cloudUser.role})`
              : data.authModes?.setupRequired
              ? 'Ready for owner setup'
              : data.configured
              ? 'API ready — sign in'
              : 'API reachable';
          }
          toast(
            data.authModes?.setupRequired
              ? 'Cloud API ready! Create your owner account to begin.'
              : data.configured
              ? 'Cloud API is ready & configured!'
              : 'Server reachable.',
            'ok'
          );
        } catch (err) {
          if (badge) {
            badge.className = 'sync-status err';
            badge.textContent = 'API unreachable';
          }
          toast(`Connection failed: ${err.message}`, 'err');
        }
      });
      const ast = $('#autoSyncToggle');
      if (ast) {
        ast.onchange = () => {
          autoSyncEnabledMem = Boolean(ast.checked);
          toast(ast.checked ? 'Auto-sync enabled for this session' : 'Auto-sync disabled', 'info');
        };
      }
      on('loadAuditBtn', async () => {
        const box = $('#auditLogBox');
        const urlVal = $('#apiUrl')?.value.trim() || '';
        localStorage.setItem(API_URL_KEY, urlVal);
        if (!isCloudAuthenticated()) {
          toast('Sign in to your account first.', 'warn');
          openAuthModal(cloudAuthStatus.setupRequired ? 'setup' : 'login');
          return;
        }
        if (box) box.innerHTML = skeletonAuditHtml(4);
        try {
          const r = await apiFetch(`/api/audit/${company}`, {}, 8000);
          if (!r.ok) throw Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
          const events = await r.json();
          if (!events.length) {
            box.innerHTML = `<div class="callout neutral" style="margin-top:12px">${ic('info', 'ic-sm')}<span>No audit events logged yet for ${esc(companyData().name)}.</span></div>`;
            return;
          }
          box.innerHTML = `<div class="audit-list">${events
            .slice(0, 30)
            .map(
              (ev) => `<div class="audit-row">
                <div><span class="audit-action">${esc(ev.action)}</span>${ev.recordId ? ` <span class="field-hint">${esc(ev.recordId)}</span>` : ''}${ev.actorEmail ? ` <span class="field-hint">· ${esc(ev.actorEmail)}</span>` : ''}</div>
                <span class="field-hint tnum">${esc(relTime(ev.at))}</span>
              </div>`
            )
            .join('')}</div>`;
          toast(`Loaded ${events.length} server audit events`);
        } catch (err) {
          if (box) box.innerHTML = '';
          toast(`Could not load audit log: ${err.message}`, 'err');
        }
      });
      on('cloudSync', (e) => {
        const urlVal = $('#apiUrl')?.value.trim() || '';
        localStorage.setItem(API_URL_KEY, urlVal);
        cloudSync(e.currentTarget, false);
      });
      const rf = $('#restoreFile');
      if (rf) rf.onchange = restore;
    }
  }

  function moveParam(i, d) {
    const params = companyParams();
    const j = i + d;
    if (j < 0 || j >= params.length) return;
    [params[i], params[j]] = [params[j], params[i]];
    renderPage();
  }

  /* =========================================================================
     11. Export, Backup, Restore, Cloud Sync & PWA Install
     ========================================================================= */
  function backup() {
    const blob = new Blob([JSON.stringify(db, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `quotedesk-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('Backup JSON downloaded');
  }

  function restore(e) {
    const f = e.target.files?.[0];
    if (!f) return;
    const r = new FileReader();
    r.onload = async () => {
      try {
        const x = JSON.parse(r.result);
        if (!x.companies || !x.companies.alliance || !x.companies['green-gallery'] || !Array.isArray(x.quotes) || !Array.isArray(x.clients) || !Array.isArray(x.products) || !Array.isArray(x.params)) {
          throw Error('Invalid or incomplete QuoteDesk backup');
        }
        x.counter = x.counter && typeof x.counter === 'object' ? x.counter : {};
        x.quotes = x.quotes.map((q) => ({ ...q, status: normalizeStatus(q.status) }));
        x.params = cleanParams(x.params);
        for (const co of COMPANIES) {
          x.companies[co].params = cleanParams(x.companies[co].params || x.params);
          ensureCompanyBanks(x.companies[co]);
        }
        const ok = await confirmDialog({
          title: 'Replace all local data?',
          message: `Restoring this backup will overwrite your current records with ${x.quotes.length} quotations, ${x.clients.length} clients, and ${x.products.length} items.`,
          confirmText: 'Hold to restore',
          holdToConfirm: true,
          danger: true
        });
        if (!ok) return;
        db = x;
        if (save()) {
          render();
          toast('Backup restored successfully');
        }
      } catch (err) {
        toast('Could not restore: ' + err.message, 'err', 4200);
      } finally {
        e.target.value = '';
      }
    };
    r.readAsText(f);
  }

  function exportCSV() {
    const rows = getFilteredQuotes();
    if (!rows.length) {
      toast('No quotations to export for current filter.', 'warn');
      return;
    }
    const cols = ['id', 'clientCompany', 'clientState', 'subject', 'created', 'due', 'status', 'subtotal', 'overallDiscountAmount', 'tax', 'extra', 'roundoff', 'total'];
    const csvCell = (val) => {
      const s = String(val ?? '').replace(/^([=+\-@\t\r])/, "'$1").replace(/"/g, '""');
      return `"${s}"`;
    };
    const csv = [
      cols.join(','),
      ...rows.map((q) =>
        cols
          .map((k) => csvCell(k === 'clientCompany' ? q.clientCompany || q.clientName : q[k]))
          .join(',')
      )
    ].join('\n');
    const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8;' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `quotedesk-${company}-quotations.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(`Exported ${rows.length} quotations to CSV`);
  }

  async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: ctrl.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Single-flight refresh helper prevents parallel 401s from triggering refresh-token reuse revocation.
   */
  async function refreshCloudSession() {
    if (refreshPromise) return refreshPromise;
    refreshPromise = (async () => {
      try {
        const csrf = getCookie('qd_csrf');
        const headers = csrf ? { 'X-CSRF-Token': csrf } : {};
        const r = await fetchWithTimeout(
          `${apiBaseUrl()}/api/auth/refresh`,
          { method: 'POST', credentials: 'include', headers },
          8000
        );
        if (!r.ok) {
          cloudUser = null;
          return false;
        }
        const data = await r.json();
        cloudUser = data.user || null;
        return Boolean(cloudUser);
      } catch {
        return false;
      } finally {
        refreshPromise = null;
      }
    })();
    return refreshPromise;
  }

  /**
   * Authenticated API fetch wrapper using HttpOnly SameSite=Strict session cookies,
   * double-submit CSRF token, and single-flight silent refresh on 401.
   */
  async function apiFetch(path, options = {}, timeoutMs = 12000, allowRefresh = true) {
    const method = String(options.method || 'GET').toUpperCase();
    const headers = { ...(options.headers || {}) };
    if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
      const csrf = getCookie('qd_csrf');
      if (csrf && !headers['X-CSRF-Token']) headers['X-CSRF-Token'] = csrf;
    }
    const fetchOpts = { ...options, method, headers, credentials: 'include' };
    let r = await fetchWithTimeout(`${apiBaseUrl()}${path}`, fetchOpts, timeoutMs);
    if (
      r.status === 401 &&
      allowRefresh &&
      cloudUser &&
      !path.startsWith('/api/auth/login') &&
      !path.startsWith('/api/auth/refresh') &&
      !path.startsWith('/api/auth/setup')
    ) {
      const refreshed = await refreshCloudSession();
      if (refreshed) {
        const retryHeaders = { ...headers };
        const freshCsrf = getCookie('qd_csrf');
        if (freshCsrf && method !== 'GET' && method !== 'HEAD') {
          retryHeaders['X-CSRF-Token'] = freshCsrf;
        }
        r = await fetchWithTimeout(`${apiBaseUrl()}${path}`, { ...fetchOpts, headers: retryHeaders }, timeoutMs);
      }
    }
    return r;
  }

  async function probeCloudAuth(skipAutoSync = false) {
    if (!navigator.onLine) return;
    try {
      const statusRes = await fetchWithTimeout(`${apiBaseUrl()}/api/auth/status`, { credentials: 'include' }, 5000);
      if (statusRes.ok) {
        cloudAuthStatus = { ...(await statusRes.json()), checked: true };
      }
    } catch {
      return;
    }
    try {
      const meRes = await apiFetch('/api/auth/me', {}, 5000, true);
      if (meRes.ok) {
        const data = await meRes.json();
        cloudUser = data.authType === 'api-token' ? null : data.user || null;
        applyAuthenticatedUserIsolation(cloudUser);
        if (!skipAutoSync && isCloudAuthenticated()) {
          await cloudSync(null, true);
        }
      } else {
        cloudUser = null;
      }
    } catch {
      cloudUser = null;
    }
    if (page === 'settings') renderPage();
  }

  function openAuthModal(initialMode = 'login') {
    let mode = initialMode === 'setup' && cloudAuthStatus.setupRequired ? 'setup' : 'login';
    const mObj = modal({
      title: mode === 'setup' ? 'Create Workspace Owner Account' : 'Sign In to QuoteDesk Cloud',
      cls: 'mini',
      body: `<div id="authModalBody">
        <p class="field-hint" style="margin:0 0 14px">${
          mode === 'setup'
            ? 'This creates the administrator (owner) account for your QuoteDesk server. Open setup permanently closes immediately afterward.'
            : 'Sign in with your QuoteDesk account to sync Alliance and Green Gallery securely across devices.'
        }</p>
        <div class="form-grid">
          ${mode === 'setup' ? '<div class="field span-2"><label>Full name</label><input id="authName" placeholder="e.g. Krrish Patel" autocomplete="name"></div>' : ''}
          <div class="field span-2"><label>Email address <span class="req">*</span></label><input id="authEmail" type="email" placeholder="you@company.com" autocomplete="email"></div>
          <div class="field span-2"><label>Password <span class="req">*</span></label><input id="authPassword" type="password" placeholder="${mode === 'setup' ? 'Min 10 chars (mix letters & digits/symbols)' : 'Enter password'}" autocomplete="${mode === 'setup' ? 'new-password' : 'current-password'}"></div>
        </div>
        <div id="authFormError" class="field-err" style="display:none;margin-top:10px"></div>
      </div>`,
      footer: `<button type="button" class="btn" id="cancelAuth">Cancel</button>
               <button type="button" class="btn btn-primary" id="submitAuth">${btnInner(mode === 'setup' ? 'Create owner' : 'Sign in', 'shield')}</button>`
    });
    const m = mObj.el;
    $('#cancelAuth', m).onclick = mObj.close;
    const emailEl = $('#authEmail', m);
    const pwEl = $('#authPassword', m);
    const errEl = $('#authFormError', m);
    const showErr = (msg) => {
      if (!errEl) return;
      errEl.style.display = 'flex';
      errEl.innerHTML = `${ic('alert', 'ic-sm')}<span>${esc(msg)}</span>`;
    };
    (mode === 'setup' ? $('#authName', m) : emailEl)?.focus();

    const doSubmit = (btn) =>
      runButtonState(
        btn,
        async () => {
          errEl.style.display = 'none';
          const email = emailEl.value.trim();
          const password = pwEl.value;
          const payload =
            mode === 'setup'
              ? { name: $('#authName', m)?.value.trim() || 'Workspace Owner', email, password }
              : { email, password };
          const endpoint = mode === 'setup' ? '/api/auth/setup' : '/api/auth/login';
          const r = await apiFetch(
            endpoint,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload)
            },
            10000,
            false
          );
          const data = await r.json().catch(() => ({}));
          if (!r.ok) {
            showErr(data.error || `Request failed (${r.status})`);
            return false;
          }
          cloudUser = data.user || null;
          cloudAuthStatus.setupRequired = false;
          cloudAuthStatus.hasUsers = true;
          applyAuthenticatedUserIsolation(cloudUser);
          setTimeout(async () => {
            mObj.close();
            await cloudSync(null, true);
            render();
            toast(mode === 'setup' ? 'Owner account created & signed in!' : `Welcome back, ${cloudUser?.name || 'user'}!`);
          }, 80);
          return true;
        },
        mode === 'setup' ? 'Created!' : 'Signed in!',
        400
      );

    $('#submitAuth', m).onclick = (e) => doSubmit(e.currentTarget);
    pwEl.onkeydown = (e) => {
      if (e.key === 'Enter') doSubmit($('#submitAuth', m));
    };
  }

  function openChangePasswordModal() {
    const mObj = modal({
      title: 'Change Password',
      cls: 'mini',
      body: `<div class="form-grid">
        <div class="field span-2"><label>Current password <span class="req">*</span></label><input id="cpCurrent" type="password" autocomplete="current-password"></div>
        <div class="field span-2"><label>New password <span class="req">*</span></label><input id="cpNew" type="password" placeholder="Min 10 chars (mix letters & digits/symbols)" autocomplete="new-password"></div>
        <div class="field span-2"><label>Confirm new password <span class="req">*</span></label><input id="cpConfirm" type="password" autocomplete="new-password"></div>
      </div>
      <div id="cpError" class="field-err" style="display:none;margin-top:10px"></div>`,
      footer: `<button type="button" class="btn" id="cancelCp">Cancel</button>
               <button type="button" class="btn btn-primary" id="saveCp">${btnInner('Update password', 'check')}</button>`
    });
    const m = mObj.el;
    $('#cancelCp', m).onclick = mObj.close;
    const errEl = $('#cpError', m);
    const showErr = (msg) => {
      errEl.style.display = 'flex';
      errEl.innerHTML = `${ic('alert', 'ic-sm')}<span>${esc(msg)}</span>`;
    };
    $('#saveCp', m).onclick = (e) =>
      runButtonState(
        e.currentTarget,
        async () => {
          errEl.style.display = 'none';
          const currentPassword = $('#cpCurrent', m).value;
          const newPassword = $('#cpNew', m).value;
          if (newPassword !== $('#cpConfirm', m).value) {
            showErr('New passwords do not match.');
            return false;
          }
          const r = await apiFetch('/api/auth/change-password', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ currentPassword, newPassword })
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok) {
            showErr(data.error || `Failed (${r.status})`);
            return false;
          }
          setTimeout(() => {
            mObj.close();
            toast('Password updated & other sessions revoked');
          }, 80);
          return true;
        },
        'Updated!',
        400
      );
  }

  async function openTeamModal() {
    const mObj = modal({
      title: 'Team Accounts & Access (RBAC)',
      cls: 'mini',
      body: `<div id="teamListBox">${skeletonAuditHtml(3)}</div>
        <hr style="border:0;border-top:1px solid var(--border);margin:16px 0">
        <div class="field-hint" style="margin-bottom:10px"><strong>Add team member</strong></div>
        <div class="form-grid">
          <div class="field"><label>Name</label><input id="tmName" placeholder="Full name"></div>
          <div class="field"><label>Email</label><input id="tmEmail" type="email" placeholder="member@company.com"></div>
          <div class="field"><label>Temporary password</label><input id="tmPw" type="password" placeholder="Min 10 chars"></div>
          <div class="field"><label>Role</label>
            <select id="tmRole">
              <option value="editor">Editor (create &amp; edit)</option>
              <option value="viewer">Viewer (read-only)</option>
              ${cloudUser?.role === 'owner' ? '<option value="admin">Admin (company manager)</option><option value="owner">Super Owner (full control)</option>' : ''}
            </select>
          </div>
          <div class="field span-2">
            <label>Workspace access</label>
            <div class="actions" style="gap:14px">
              ${cloudUser?.role === 'owner' || isCompanyAllowed('alliance') ? `<label style="display:flex;align-items:center;gap:6px"><input type="checkbox" id="tmCoAll" ${isCompanyAllowed('alliance') ? 'checked' : ''}> Alliance</label>` : '<input type="checkbox" id="tmCoAll" style="display:none">'}
              ${cloudUser?.role === 'owner' || isCompanyAllowed('green-gallery') ? `<label style="display:flex;align-items:center;gap:6px"><input type="checkbox" id="tmCoGg" ${isCompanyAllowed('green-gallery') ? 'checked' : ''}> Green Gallery</label>` : '<input type="checkbox" id="tmCoGg" style="display:none">'}
            </div>
          </div>
        </div>
        <div id="tmError" class="field-err" style="display:none;margin-top:8px"></div>`,
      footer: `<button type="button" class="btn" id="closeTeam">Close</button>
               <button type="button" class="btn btn-primary" id="addTeamBtn">${btnInner('Add member', 'plus')}</button>`
    });
    const m = mObj.el;
    $('#closeTeam', m).onclick = mObj.close;

    const loadTeam = async () => {
      const box = $('#teamListBox', m);
      try {
        const r = await apiFetch('/api/auth/users');
        if (!r.ok) throw Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
        const users = await r.json();
        box.innerHTML = `<div class="audit-list">${users
          .map(
            (u) => `<div class="audit-row" style="gap:8px">
              <div>
                <span class="audit-action">${esc(u.name)}</span>
                <span class="field-hint">${esc(u.email)} · ${esc(u.role)} · ${esc((u.companies || []).join(', '))}${u.active ? '' : ' · disabled'}</span>
              </div>
              ${
                u.id !== cloudUser?.id && !(u.role === 'owner' && cloudUser?.role !== 'owner')
                  ? `<button type="button" class="btn btn-sm ${u.active ? 'btn-danger' : ''}" data-toggle-user="${esc(u.id)}" data-active="${u.active ? '1' : '0'}">${u.active ? 'Disable' : 'Enable'}</button>`
                  : `<span class="field-hint">You</span>`
              }
            </div>`
          )
          .join('')}</div>`;
        $$('[data-toggle-user]', box).forEach((btn) => {
          btn.onclick = async () => {
            const nextActive = btn.dataset.active !== '1';
            const r2 = await apiFetch(`/api/auth/users/${btn.dataset.toggleUser}`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ active: nextActive })
            });
            if (!r2.ok) {
              toast((await r2.json().catch(() => ({}))).error || 'Update failed', 'err');
              return;
            }
            toast(nextActive ? 'User enabled' : 'User disabled & signed out');
            loadTeam();
          };
        });
      } catch (err) {
        box.innerHTML = `<div class="field-err">${esc(err.message)}</div>`;
      }
    };
    await loadTeam();

    $('#addTeamBtn', m).onclick = (e) =>
      runButtonState(
        e.currentTarget,
        async () => {
          const errEl = $('#tmError', m);
          errEl.style.display = 'none';
          const companies = [];
          if ($('#tmCoAll', m).checked) companies.push('alliance');
          if ($('#tmCoGg', m).checked) companies.push('green-gallery');
          const r = await apiFetch('/api/auth/users', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              name: $('#tmName', m).value.trim(),
              email: $('#tmEmail', m).value.trim(),
              password: $('#tmPw', m).value,
              role: $('#tmRole', m).value,
              companies
            })
          });
          const data = await r.json().catch(() => ({}));
          if (!r.ok) {
            errEl.style.display = 'flex';
            errEl.innerHTML = `${ic('alert', 'ic-sm')}<span>${esc(data.error || `Failed (${r.status})`)}</span>`;
            return false;
          }
          $('#tmName', m).value = '';
          $('#tmEmail', m).value = '';
          $('#tmPw', m).value = '';
          toast(`Added ${data.email}`);
          await loadTeam();
          return true;
        },
        'Added!',
        350
      );
  }

  async function cloudSync(btn, silent = false) {
    if (syncInProgress) return;
    if (!isCloudAuthenticated()) {
      if (!silent) {
        toast('Sign in to your QuoteDesk account first.', 'warn');
        openAuthModal(cloudAuthStatus.setupRequired ? 'setup' : 'login');
      }
      return;
    }
    syncInProgress = true;
    const doSync = async () => {
      const badge = $('#syncBadge');
      if (badge) {
        badge.className = 'sync-status';
        badge.textContent = 'Syncing…';
      }
      const allowedCos = cloudUser?.companies?.length
        ? COMPANIES.filter((c) => cloudUser.companies.includes(c))
        : COMPANIES;
      let totalConflicts = 0;

      try {
        const pendingMap = loadPendingDeletes();
        for (const co of allowedCos) {
          const canWriteSettings = !cloudUser || ['owner', 'admin'].includes(cloudUser.role);
          const payload = {
            changes: {
              quotes: db.quotes.filter((x) => x.company === co).map((q) => ({ ...q, baseVersion: q._version })),
              clients: db.clients.filter((x) => x.company === co).map((c) => ({ ...c, baseVersion: c._version })),
              products: db.products.filter((x) => x.company === co).map((p) => ({ ...p, baseVersion: p._version })),
              settings: canWriteSettings
                ? [{ id: 'company-settings', ...db.companies[co], baseVersion: db.companies[co]?._version }]
                : []
            },
            deletes: Array.isArray(pendingMap[co]) ? pendingMap[co] : []
          };

          const r = await apiFetch(
            `/api/${co}/sync`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(payload)
            },
            20000
          );
          const result = await r.json().catch(() => ({}));
          if (!r.ok) {
            throw Error(result.error || `Sync failed (${r.status})`);
          }

          // Clear confirmed deletes for this company only after server ACID commit succeeds.
          if (pendingMap[co]) {
            delete pendingMap[co];
            savePendingDeletes(pendingMap);
          }

          if (Array.isArray(result.conflicts)) {
            totalConflicts += result.conflicts.length;
          }

          const remoteRecords = result.records || {};
          for (const kind of ['quotes', 'clients', 'products', 'settings']) {
            const list = Array.isArray(remoteRecords[kind]) ? remoteRecords[kind] : [];
            for (const item of list) {
              const ver = Number(item.version) || 1;
              if (kind === 'quotes') {
                if (item.deletedAt) {
                  db.quotes = db.quotes.filter((x) => !(x.id === item.id && x.company === co));
                  continue;
                }
                const i = db.quotes.findIndex((x) => x.id === item.id && x.company === co);
                const merged = { ...item, company: co, _version: ver };
                if (i < 0) db.quotes.push(merged);
                else if (ver >= (Number(db.quotes[i]._version) || 0)) db.quotes[i] = merged;
              } else if (kind === 'clients' || kind === 'products') {
                const keyName = kind;
                if (item.deletedAt) {
                  db[keyName] = db[keyName].filter((x) => !(x.id === item.id && x.company === co));
                  continue;
                }
                const i = db[keyName].findIndex((x) => x.id === item.id && x.company === co);
                const merged = { ...item, company: co, _version: ver };
                if (i < 0) db[keyName].push(merged);
                else if (ver >= (Number(db[keyName][i]._version) || 0)) db[keyName][i] = merged;
              } else if (kind === 'settings' && item.id === 'company-settings' && !item.deletedAt) {
                const { id: _id, updatedAt: _u, version: _v, company: _c, ...rest } = item;
                db.companies[co] = { ...db.companies[co], ...rest, _version: ver };
                ensureCompanyBanks(db.companies[co]);
              }
            }
          }
        }

        const nowIso = new Date().toISOString();
        lastSyncMem = nowIso;
        if (badge) {
          badge.className = 'sync-status ok';
          badge.textContent = cloudUser ? `${cloudUser.email} (${cloudUser.role})` : 'Synced ' + relTime(nowIso);
        }
        refreshShellDataOnly();
        if (!silent) {
          if (totalConflicts > 0) {
            toast(`Sync complete with ${totalConflicts} conflict(s) preserved from server`, 'warn', 4500);
          } else {
            toast('Cloud sync completed');
          }
        }
        return true;
      } catch (err) {
        if (badge) {
          badge.className = 'sync-status err';
          badge.textContent = 'Sync failed';
        }
        if (!silent) {
          toast(`Cloud sync failed: ${err.name === 'AbortError' ? 'Request timed out' : err.message}`, 'err', 4500);
        }
        return false;
      } finally {
        syncInProgress = false;
      }
    };
    if (btn) await runButtonState(btn, doSync, 'Synced!', 700);
    else await doSync();
  }

  /* =========================================================================
     CSV Import for Catalogue Items (Zero-Trust RFC4180 Parser + Live Preview)
     ========================================================================= */
  function parseCsvRows(text) {
    const clean = String(text || '').replace(/^\uFEFF/, '');
    const rows = [];
    let row = [];
    let cell = '';
    let inQuotes = false;
    for (let i = 0; i < clean.length; i++) {
      const ch = clean[i];
      if (inQuotes) {
        if (ch === '"' && clean[i + 1] === '"') { cell += '"'; i++; }
        else if (ch === '"') inQuotes = false;
        else cell += ch;
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(cell.trim());
        cell = '';
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && clean[i + 1] === '\n') i++;
        row.push(cell.trim());
        if (row.some((v) => v !== '')) rows.push(row);
        row = [];
        cell = '';
      } else {
        cell += ch;
      }
    }
    row.push(cell.trim());
    if (row.some((v) => v !== '')) rows.push(row);
    return rows;
  }

  function bankAccountModal(existing) {
    const c = companyData();
    const banks = companyBanks(c);
    const mObj = modal({
      title: existing ? 'Edit Bank Account' : 'Add Bank Account',
      cls: 'mini',
      body: `<div class="form-grid">
        <div class="field span-2"><label>Account label <span class="req">*</span></label><input id="bkLabel" value="${esc(existing?.label || '')}" placeholder="e.g. HDFC Primary Current / ICICI Secondary"></div>
        <div class="field"><label>Bank name <span class="req">*</span></label><input id="bkName" value="${esc(existing?.bank || '')}" placeholder="HDFC Bank Ltd."></div>
        <div class="field"><label>Account holder</label><input id="bkHolder" value="${esc(existing?.holder || '')}" placeholder="Account holder name"></div>
        <div class="field"><label>Account number <span class="req">*</span></label><input id="bkAccount" value="${esc(existing?.account || '')}" placeholder="000000000000"></div>
        <div class="field"><label>IFSC / Branch code</label><input id="bkIfsc" value="${esc(existing?.ifsc || '')}" placeholder="HDFC0000240"></div>
        <div class="field span-2" style="margin-top:4px">
          <label class="switch">
            <input type="checkbox" id="bkDefault" ${(existing?.isDefault || !banks.length) ? 'checked' : ''}>
            <span class="switch-track"></span>
            <span>Set as default bank account for new quotations</span>
          </label>
        </div>
      </div>`,
      footer: `<button type="button" class="btn" id="cancelBank">Cancel</button>
               <button type="button" class="btn btn-primary" id="saveBank">${btnInner('Save account', 'check')}</button>`
    });
    const m = mObj.el;
    $('#bkLabel', m).focus();
    $('#cancelBank', m).onclick = mObj.close;
    $('#saveBank', m).onclick = (e) => {
      clearFieldErrors(m);
      const lblEl = $('#bkLabel', m);
      const nameEl = $('#bkName', m);
      const accEl = $('#bkAccount', m);
      const label = lblEl.value.trim();
      const bank = nameEl.value.trim();
      const account = accEl.value.trim();
      if (!label) return showFieldError(lblEl, 'Enter an account label');
      if (!bank) return showFieldError(nameEl, 'Enter a bank name');
      if (!account) return showFieldError(accEl, 'Enter an account number');
      runButtonState(
        e.currentTarget,
        async () => {
          const isDef = $('#bkDefault', m).checked || !banks.length;
          if (isDef) for (const b of banks) b.isDefault = false;
          const payload = {
            id: existing?.id || uid(),
            label,
            bank,
            holder: $('#bkHolder', m).value.trim(),
            account,
            ifsc: $('#bkIfsc', m).value.trim().toUpperCase(),
            isDefault: isDef
          };
          if (existing) Object.assign(existing, payload);
          else banks.push(payload);
          syncLegacyBankFields(c);
          if (!save()) return false;
          setTimeout(() => {
            mObj.close();
            renderPage();
            toast(existing ? 'Bank account updated' : 'Bank account added');
          }, 80);
          return true;
        },
        'Saved!',
        350
      );
    };
  }

  function mapCsvProducts(rows) {
    if (!rows.length) return { items: [], skipped: 0 };
    const headers = rows[0].map((h) => h.toLowerCase().replace(/[^a-z0-9]/g, ''));
    const idxOf = (...aliases) => headers.findIndex((h) => aliases.includes(h));
    const iName = idxOf('name', 'item', 'itemname', 'product', 'productname', 'parameter', 'title');
    const iDesc = idxOf('description', 'desc', 'discription', 'details', 'specification', 'spec');
    const iUnit = idxOf('unit', 'uom');
    const iRate = idxOf('defaultrate', 'rate', 'price', 'amount', 'unitprice', 'cost', 'mrp');
    const iGst = idxOf('gst', 'gstpercent', 'gstpct', 'gstpercentage', 'tax', 'taxrate', 'taxpercent');
    const iCode = idxOf('code', 'sku', 'itemcode');
    const iHsn = idxOf('hsn', 'sac', 'hsncode', 'hsnsac');
    const hasHeader = iName >= 0 || iRate >= 0 || iDesc >= 0;
    const dataRows = hasHeader ? rows.slice(1) : rows;
    const items = [];
    let skipped = 0;
    for (const r of dataRows) {
      const name = String(hasHeader ? (iName >= 0 ? r[iName] || '' : '') : r[0] || '').trim();
      if (!name) { skipped++; continue; }
      const rawDesc = hasHeader ? (iDesc >= 0 ? r[iDesc] || '' : '') : r[1] || '';
      const rawGst = hasHeader ? (iGst >= 0 ? r[iGst] : '') : (r[2] ?? '');
      const rawRate = hasHeader ? (iRate >= 0 ? r[iRate] : 0) : (r[3] ?? 0);
      const gstClean = String(rawGst ?? '').replace(/[^0-9.-]/g, '').trim();
      const rateClean = String(rawRate ?? '').replace(/[^0-9.-]/g, '').trim();
      items.push({
        name,
        description: String(rawDesc).trim(),
        unit: String(hasHeader ? (iUnit >= 0 ? r[iUnit] || 'Nos' : 'Nos') : r[4] || 'Nos').trim() || 'Nos',
        rate: rateClean === '' ? 0 : safeNum(rateClean),
        gst: gstClean === '' ? 0 : safeNum(gstClean, 0, 100),
        code: String(hasHeader ? (iCode >= 0 ? r[iCode] || '' : '') : '').trim(),
        hsn: String(hasHeader ? (iHsn >= 0 ? r[iHsn] || '' : '') : '').trim()
      });
    }
    return { items, skipped };
  }

  function importItemsCsvModal() {
    let parsed = [];
    const mObj = modal({
      title: `Import Catalogue CSV (${companyData().name})`,
      cls: 'mini',
      body: `<p class="field-hint" style="margin:0 0 12px">Minimum columns: <strong>product name, description, gst (optional), default rate</strong>. Optional: unit, code, hsn.</p>
        <label class="csv-drop" id="csvDropZone" for="csvItemsFile">
          ${ic('upload', 'ic-lg')}
          <strong style="font-size:13.5px;color:var(--ink)">Choose CSV file or drop it here</strong>
          <span class="field-hint">Max 2 MB · UTF-8 CSV</span>
        </label>
        <input id="csvItemsFile" type="file" accept=".csv,text/csv" class="hide">
        <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;margin-top:12px;flex-wrap:wrap">
          <label class="switch">
            <input type="checkbox" id="csvMergeToggle" checked>
            <span class="switch-track"></span>
            <span>Update existing items with same name</span>
          </label>
          <button type="button" class="btn btn-sm btn-ghost" id="dlSampleCsv">${ic('download', 'ic-sm')}Sample CSV</button>
        </div>
        <div id="csvPreviewBox"></div>`,
      footer: `<button type="button" class="btn" id="cancelCsv">Cancel</button>
               <button type="button" class="btn btn-primary" id="confirmCsvImport" disabled>${btnInner('Import items', 'check')}</button>`
    });
    const m = mObj.el;
    const fileInp = $('#csvItemsFile', m);
    const dropZone = $('#csvDropZone', m);
    const prevBox = $('#csvPreviewBox', m);
    const importBtn = $('#confirmCsvImport', m);

    const handleFile = (file) => {
      if (!file) return;
      if (file.size > 2 * 1024 * 1024) {
        toast('CSV file exceeds 2 MB limit.', 'err');
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        const res = mapCsvProducts(parseCsvRows(reader.result));
        parsed = res.items;
        if (!parsed.length) {
          prevBox.innerHTML = `<div class="field-err" style="margin-top:10px">${ic('alert', 'ic-sm')}No valid item rows found in this CSV.</div>`;
          importBtn.disabled = true;
          return;
        }
        prevBox.innerHTML = `<div class="field-hint" style="margin-top:12px">Found <strong>${parsed.length}</strong> ready item(s)${res.skipped ? ` (${res.skipped} blank row skipped)` : ''}. Preview:</div>
          <div class="csv-preview-wrap"><table><thead><tr><th>Name</th><th>Unit</th><th>Rate</th><th>GST</th></tr></thead><tbody>
            ${parsed.slice(0, 20).map((it) => `<tr><td><b>${esc(it.name)}</b></td><td>${esc(it.unit)}</td><td class="tnum">${money(it.rate)}</td><td class="tnum">${it.gst}%</td></tr>`).join('')}
          </tbody></table></div>`;
        importBtn.disabled = false;
      };
      reader.readAsText(file);
    };

    fileInp.onchange = (e) => { handleFile(e.target.files?.[0]); e.target.value = ''; };
    dropZone.ondragover = (e) => { e.preventDefault(); dropZone.classList.add('drag'); };
    dropZone.ondragleave = () => dropZone.classList.remove('drag');
    dropZone.ondrop = (e) => { e.preventDefault(); dropZone.classList.remove('drag'); handleFile(e.dataTransfer?.files?.[0]); };
    $('#dlSampleCsv', m).onclick = () => {
      const sample = 'product name,description,gst,default rate\n"Acoustic Wall Panel","600x600mm fabric finish",18,450\n"LED Linear Light 40W","1200mm recessed profile",18,1200\n"Site Consultation","On-site layout visit",,2500\n';
      const url = URL.createObjectURL(new Blob([sample], { type: 'text/csv;charset=utf-8;' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = 'quotedesk-items-sample.csv';
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    };
    $('#cancelCsv', m).onclick = mObj.close;
    importBtn.onclick = () => {
      if (!parsed.length) return;
      const merge = $('#csvMergeToggle', m).checked;
      runButtonState(
        importBtn,
        async () => {
          let added = 0;
          let updated = 0;
          for (const it of parsed) {
            const existing = merge
              ? db.products.find((p) => p.company === company && p.name.trim().toLowerCase() === it.name.toLowerCase())
              : null;
            if (existing) {
              Object.assign(existing, {
                description: it.description || existing.description,
                unit: it.unit || existing.unit,
                rate: it.rate,
                gst: it.gst,
                code: it.code || existing.code,
                hsn: it.hsn || existing.hsn
              });
              updated++;
            } else {
              db.products.push({ id: uid(), company, ...it, image: '' });
              added++;
            }
          }
          if (!save()) return false;
          setTimeout(() => {
            mObj.close();
            render();
            toast(`Imported ${added} new${updated ? `, updated ${updated}` : ''} items`);
          }, 90);
          return true;
        },
        'Imported!',
        400
      );
    };
  }

  /* =========================================================================
     Touch / Finger-Sliding Gestures (Mobile & Tablet)
     ========================================================================= */
  function bindSwipeCards() {
    $$('.swipe-card').forEach((card) => {
      let sx = 0;
      let sy = 0;
      let dx = 0;
      let dragging = false;
      let opened = false;
      card.addEventListener('touchstart', (e) => {
        if (e.touches.length !== 1) return;
        sx = e.touches[0].clientX;
        sy = e.touches[0].clientY;
        dx = 0;
        dragging = false;
      }, { passive: true });
      card.addEventListener('touchmove', (e) => {
        const cx = e.touches[0].clientX - sx;
        const cy = e.touches[0].clientY - sy;
        if (!dragging) {
          if (Math.abs(cx) > 10 && Math.abs(cx) > Math.abs(cy) * 1.4) {
            dragging = true;
            card.classList.add('dragging');
          } else return;
        }
        dx = Math.max(-132, Math.min(opened ? 132 : 0, cx));
        const offset = opened ? -128 + dx : dx;
        card.style.transform = `translateX(${Math.max(-136, Math.min(0, offset))}px)`;
      }, { passive: true });
      card.addEventListener('touchend', () => {
        if (!dragging) return;
        card.classList.remove('dragging');
        if (!opened && dx < -48) {
          opened = true;
          card.style.transform = 'translateX(-128px)';
        } else if (opened && dx > 36) {
          opened = false;
          card.style.transform = 'translateX(0)';
        } else {
          card.style.transform = opened ? 'translateX(-128px)' : 'translateX(0)';
        }
      }, { passive: true });
    });
  }

  let dockScrubCleanup = null;
  function bindNavDockScrub() {
    if (dockScrubCleanup) {
      dockScrubCleanup();
      dockScrubCleanup = null;
    }
    const pill = $('#mobileDockPill');
    if (!pill) return;
    const thumb = pill.querySelector('.mnav-thumb');
    const btns = $$('.mnav-btn', pill);
    let dragging = false;
    let moved = false;
    let startX = 0;
    let hoverSlot = activeDockSlot();

    const slotAtClientX = (clientX) => {
      const r = pill.getBoundingClientRect();
      const rel = Math.max(0, Math.min(r.width - 12, clientX - r.left - 6));
      const slotW = (r.width - 12) / 3;
      const idx = Math.max(0, Math.min(2, Math.floor(rel / slotW)));
      const thumbW = (r.width - 16) / 3;
      return { idx, x: Math.max(0, Math.min(r.width - 12 - thumbW, rel - thumbW / 2)) };
    };

    const onDown = (e) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      dragging = true;
      moved = false;
      startX = e.clientX;
      hoverSlot = activeDockSlot();
    };
    const onMove = (e) => {
      if (!dragging) return;
      if (Math.abs(e.clientX - startX) > 7) {
        moved = true;
        thumb?.classList.add('dragging');
      }
      if (!moved) return;
      const { idx, x } = slotAtClientX(e.clientX);
      hoverSlot = idx;
      positionDockThumb(idx, x);
      btns.forEach((b, i) => b.classList.toggle('hover-slot', i === idx));
    };
    const onUp = () => {
      if (!dragging) return;
      dragging = false;
      thumb?.classList.remove('dragging');
      btns.forEach((b) => b.classList.remove('hover-slot'));
      if (!moved) return;
      pill.dataset.justDragged = '1';
      setTimeout(() => { delete pill.dataset.justDragged; }, 220);
      if (hoverSlot === 0) {
        positionDockThumb(0);
        toggleMoreDropup($('#mnavMoreBtn'));
      } else if (hoverSlot === 1) {
        closeMoreDropup();
        positionDockThumb(1);
        navigateTo('dashboard');
      } else if (hoverSlot === 2) {
        closeMoreDropup();
        positionDockThumb(2);
        navigateTo('settings');
      }
    };
    const onResize = () => positionDockThumb(activeDockSlot());

    pill.addEventListener('pointerdown', onDown);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    window.addEventListener('resize', onResize);
    pill.addEventListener('click', (e) => {
      if (pill.dataset.justDragged === '1') {
        e.stopPropagation();
        e.preventDefault();
      }
    }, true);

    dockScrubCleanup = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      window.removeEventListener('resize', onResize);
    };
  }

  let gesturesBound = false;
  function bindSwipeGestures() {
    // 1. Swipe directly on the top workspace sliding pill bar to toggle Alliance <-> Green Gallery.
    const rail = $('.ws-rail');
    if (rail) {
      let rx = 0;
      let ry = 0;
      rail.addEventListener('touchstart', (e) => {
        rx = e.touches[0].clientX;
        ry = e.touches[0].clientY;
      }, { passive: true });
      rail.addEventListener('touchend', (e) => {
        const dx = e.changedTouches[0].clientX - rx;
        const dy = e.changedTouches[0].clientY - ry;
        if (Math.abs(dx) > 42 && Math.abs(dx) > Math.abs(dy) * 1.5) {
          if (dx < 0 && company === 'alliance') switchCompany('green-gallery');
          else if (dx > 0 && company === 'green-gallery') switchCompany('alliance');
        }
      }, { passive: true });
    }

    // 2. Global horizontal swipe on mobile main canvas to switch pages smoothly.
    if (gesturesBound) return;
    gesturesBound = true;
    let mx = 0;
    let my = 0;
    let skip = false;
    document.addEventListener('touchstart', (e) => {
      if (e.touches.length !== 1) return;
      if (window.innerWidth > 960) { skip = true; return; }
      const t = e.target;
      if (t.closest('input, textarea, select, .modal-backdrop, .sheet-backdrop, .table-wrap, .filter-tabs, .swipe-card, .ws-rail')) {
        skip = true;
        return;
      }
      skip = false;
      mx = e.touches[0].clientX;
      my = e.touches[0].clientY;
    }, { passive: true });
    document.addEventListener('touchend', (e) => {
      if (skip) return;
      const dx = e.changedTouches[0].clientX - mx;
      const dy = e.changedTouches[0].clientY - my;
      if (Math.abs(dx) < 78 || Math.abs(dx) < Math.abs(dy) * 2) return;
      const idx = PAGE_ORDER.indexOf(page);
      if (dx < 0 && idx < PAGE_ORDER.length - 1) navigateTo(PAGE_ORDER[idx + 1], 'left');
      else if (dx > 0 && idx > 0) navigateTo(PAGE_ORDER[idx - 1], 'right');
    }, { passive: true });
  }

  /* =========================================================================
     Quick Command Palette (Ctrl+K / Cmd+K)
     ========================================================================= */
  function openCommandPalette() {
    if ($('#cmdPaletteModal')) return;
    const mObj = modal({
      title: 'Quick Search',
      cls: 'cmd-modal',
      body: `<div style="margin:-20px -22px">
        <div class="cmd-search-row">
          ${ic('search', 'ic-sm')}
          <input id="cmdInput" placeholder="Search quotes, clients, items, or jump to a page…" autocomplete="off">
          <span class="cmd-kbd">ESC</span>
        </div>
        <div class="cmd-results" id="cmdResults"></div>
      </div>`
    });
    mObj.el.id = 'cmdPaletteModal';
    const inp = $('#cmdInput', mObj.el);
    const resBox = $('#cmdResults', mObj.el);
    let currentActions = [];
    let activeIdx = 0;

    const buildResults = (rawTerm) => {
      const term = String(rawTerm || '').trim().toLowerCase();
      currentActions = [];
      const groups = [];

      const quickActions = [
        { icon: 'plus', title: `New quotation (${companyData().name})`, sub: 'Start a fresh quotation', run: () => quoteModal() },
        { icon: 'users', title: 'Add new client', sub: 'Save billing & GSTIN details', run: () => clientModal() },
        { icon: 'box', title: 'Add catalogue item', sub: 'Reusable product rate & GST', run: () => productModal() },
        { icon: 'refresh', title: `Switch to ${company === 'alliance' ? 'Green Gallery' : 'Alliance'}`, sub: 'Change active workspace', run: () => switchCompany(company === 'alliance' ? 'green-gallery' : 'alliance') }
      ].filter((a) => !term || a.title.toLowerCase().includes(term) || a.sub.toLowerCase().includes(term));
      if (quickActions.length) groups.push({ label: 'Actions', items: quickActions });

      const navMatches = navItems()
        .filter((n) => !term || n.label.toLowerCase().includes(term))
        .map((n) => ({ icon: n.icon, title: `Go to ${n.label}`, sub: 'Navigation', run: () => { page = n.id; render(); } }));
      if (navMatches.length && (!term || navMatches.length <= 4)) groups.push({ label: 'Pages', items: navMatches });

      const qMatches = db.quotes
        .filter((q) => q.company === company && (!term || [q.id, q.clientCompany, q.clientName, q.subject, q.status].join(' ').toLowerCase().includes(term)))
        .slice(0, 5)
        .map((q) => ({ icon: 'file', title: `${q.id} — ${q.clientCompany || q.clientName || 'Client'}`, sub: `${q.status}${q.subject ? ' · ' + q.subject : ''}`, right: money(q.total), run: () => showPreview(q.id) }));
      if (qMatches.length) groups.push({ label: 'Quotations', items: qMatches });

      const cMatches = db.clients
        .filter((c) => c.company === company && (!term || [c.companyName, c.name, c.phone, c.email, c.gstin].join(' ').toLowerCase().includes(term)))
        .slice(0, 4)
        .map((c) => ({ icon: 'users', title: c.companyName || c.name, sub: [c.state, c.phone || c.email].filter(Boolean).join(' · ') || 'Client', run: () => clientModal(c) }));
      if (cMatches.length) groups.push({ label: 'Clients', items: cMatches });

      const pMatches = db.products
        .filter((p) => p.company === company && (!term || [p.name, p.code, p.hsn, p.description].join(' ').toLowerCase().includes(term)))
        .slice(0, 4)
        .map((p) => ({ icon: 'box', title: p.name, sub: `${Number(p.gst ?? 0)}% GST${p.code ? ' · ' + p.code : ''}`, right: money(p.rate), run: () => productModal(p) }));
      if (pMatches.length) groups.push({ label: 'Catalogue', items: pMatches });

      let html = '';
      for (const g of groups) {
        html += `<div class="cmd-group-lbl">${esc(g.label)}</div>`;
        for (const it of g.items) {
          const idx = currentActions.length;
          currentActions.push(it);
          html += `<button type="button" class="cmd-item ${idx === activeIdx ? 'selected' : ''}" data-cmd-idx="${idx}">
            <span class="cmd-item-ic">${ic(it.icon, 'ic-sm')}</span>
            <span class="cmd-item-main">
              <div class="cmd-item-title">${esc(it.title)}</div>
              <div class="cmd-item-sub">${esc(it.sub)}</div>
            </span>
            ${it.right ? `<span class="cmd-item-right">${esc(it.right)}</span>` : ''}
          </button>`;
        }
      }
      resBox.innerHTML = html || `<div class="empty-state" style="padding:26px 12px"><p>No results matching "${esc(rawTerm)}".</p></div>`;
      $$('[data-cmd-idx]', resBox).forEach((b) => {
        b.onclick = () => {
          const act = currentActions[+b.dataset.cmdIdx];
          mObj.close();
          act?.run();
        };
      });
    };

    buildResults('');
    inp.focus();
    inp.oninput = () => { activeIdx = 0; buildResults(inp.value); };
    inp.onkeydown = (e) => {
      if (e.key === 'ArrowDown' && currentActions.length) {
        e.preventDefault();
        activeIdx = (activeIdx + 1) % currentActions.length;
        $$('[data-cmd-idx]', resBox).forEach((el, i) => el.classList.toggle('selected', i === activeIdx));
        resBox.querySelector('.cmd-item.selected')?.scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'ArrowUp' && currentActions.length) {
        e.preventDefault();
        activeIdx = (activeIdx - 1 + currentActions.length) % currentActions.length;
        $$('[data-cmd-idx]', resBox).forEach((el, i) => el.classList.toggle('selected', i === activeIdx));
        resBox.querySelector('.cmd-item.selected')?.scrollIntoView({ block: 'nearest' });
      } else if (e.key === 'Enter' && currentActions[activeIdx]) {
        e.preventDefault();
        const act = currentActions[activeIdx];
        mObj.close();
        act.run();
      }
    };
  }

  /* =========================================================================
     Bootstrap & Global Listeners
     ========================================================================= */
  function render() {
    closeMenus();
    closeAllDropdowns();
    closeMoreDropup();
    shell();
  }

  function updateNetStatus() {
    const banner = $('#offlineBanner');
    if (banner) banner.classList.toggle('hide', navigator.onLine);
  }

  document.addEventListener('click', () => {
    closeAllDropdowns();
    closeMenus();
    closeMoreDropup();
  });

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      openCommandPalette();
      return;
    }
    if (e.key !== 'Escape') return;
    if (moreDropupStack) {
      closeMoreDropup();
      return;
    }
    if (document.querySelector('.qdd.open')) {
      closeAllDropdowns();
      return;
    }
    if (activeMenu) {
      closeMenus();
      return;
    }
    const modals = $$('.modal-backdrop');
    if (modals.length) {
      const top = modals[modals.length - 1];
      if (top._cancelConfirm) top._cancelConfirm();
      else if (top._closeModal) top._closeModal();
      else top.remove();
    }
  });

  // Real-time clock and relative timestamps (every 30s).
  setInterval(() => {
    const clk = $('#liveClock');
    if (clk) clk.textContent = clockText();
    $$('[data-rel]').forEach((el) => {
      el.textContent = relTime(el.dataset.rel);
    });
  }, 30000);

  window.addEventListener('online', () => {
    updateNetStatus();
    toast('Back online');
  });
  window.addEventListener('offline', () => {
    updateNetStatus();
    toast('Offline mode — changes saved locally', 'warn');
  });

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => navigator.serviceWorker.register('/sw.js').catch(() => {}));
  }

  render();
  probeCloudAuth();
})();
