# Changelog

## 2.6.2 — 2026-12-19

- Removed the **Install app** button and unused `install()` handler from **Settings** (renamed section to **Data Backup & Restore**). Users install directly via browser menu (`Install app` / `Add to Home Screen`).
- Bumped PWA service worker cache to `quotedesk-shell-v19`.

## 2.6.1 — 2026-12-19

### Full Android/iOS PWA Installability Icons
- Generated crisp raster PNG icons (`public/icon-192.png`, `public/icon-512.png`, `public/apple-touch-icon.png`) and registered separate `any` / `maskable` icon entries + `"id": "/"` in `public/manifest.json` so Android Chrome and iOS Safari recognize QuoteDesk as a full installable app over HTTPS.
- Updated `public/index.html` and bumped service worker cache to `quotedesk-shell-v18` including the PNG icons.

## 2.6.0 — 2026-12-19

### Fixed Mobile Dock Pinning, Thumb Geometry & Left-of-Home Page Order
- **Pinned Mobile Dock Strictly to Viewport**: Moved `.mobile-dock-wrap` outside `.app-shell` directly under `#app`, removed `overflow-x: hidden` from `body` (scoped to `.content-col` as `overflow-x: clip`), removed persistent `will-change` on `.main`, and centered `.mobile-dock-inner` cleanly — verified 0px drift across 815px scroll on Settings.
- **Pixel-Perfect Active Thumb Alignment**: `positionDockThumb()` now measures actual button `offsetLeft` & `offsetWidth` directly so the highlight pill centers exactly over **More**, **Home**, or **Settings** at every width.
- **Left-of-Home Page Ordering**: Reordered `PAGE_ORDER` to `['designer', 'products', 'clients', 'quotes', 'dashboard', 'settings']` so the top-most **More** drop-up item (**Form Designer**) is leftmost, stepping right through **Catalogue** → **Clients** → **Quotations** → **Home** → **Settings**.
- Fixed `.card-head` wrapping on narrow mobile widths so buttons like **+ Add account** inside Settings never clip.
- Bumped PWA service worker cache to `quotedesk-shell-v17`.

## 2.5.0 — 2026-12-19

### Sleeker Ease-In-Out Page Slides & Mobile Nav Bar Finger Scrubbing
- **Sleeker Ease-In-Out Page Transitions**: Upgraded `.main` page navigation to a smooth directional exit-then-enter slide (`translate3d` + `opacity`) using `cubic-bezier(0.4, 0, 0.2, 1)` (`330ms` enter / `115ms` ease-in exit), automatically resolving direction from `PAGE_ORDER`.
- **Finger-Slide Scrubbing on Mobile Dock Pill**: Added a live GPU-tracked `.mnav-thumb` highlight pill inside `[More | Home | Settings]`. Sliding a finger left/right across the nav bar scrubs the thumb 1:1, highlights each slot underneath, and switches to **Home**, **Settings**, or pops up the staggered **More** pill stack on release (with clean listener cleanup to prevent leaks).
- Bumped PWA service worker cache to `quotedesk-shell-v16`.

## 2.4.0 — 2026-12-19

### Multiple Bank Accounts, Sliding Pill Fix, Payment Terms & CSV Minimums
- **Multiple Bank Accounts (per company)**: Add, edit, delete, and set a default bank account for Alliance and Green Gallery independently in **Settings → Bank Accounts & Quotation Defaults**. Legacy single-account fields auto-migrate seamlessly into `banks[]` and stay synced with the default account. Added a saved bank account picker dropdown inside the Quotation Editor's Bank Payment Details accordion.
- **Fixed Sliding Pill Blue Cover Glitch**: Replaced Chromium's buggy `transition: background` + `mask-composite` layer on `.ws-pill-thumb` with two stacked GPU `opacity` layers (`::before` Alliance royal blue/silver, `::after` Green Gallery emerald/gold) crossfading alongside `translate3d(...)` for zero flash or artifacts.
- **Payment Terms**: Added **25%** (`25% advance, 75% balance on completion`) and **75%** (`75% advance, 25% balance on completion`).
- **CSV Import Minimum Columns**: Updated parser, helper text, and sample CSV to accept **`product name, description, gst (optional — defaults to 0%), default rate`** as minimum columns (plus optional `unit`, `code`, `hsn`, and flexible header aliases including `discription`).
- Bumped PWA service worker cache to `quotedesk-shell-v15`.

## 2.3.0 — 2026-12-19

### Simplified UX, CSV Item Import, Mobile Dock & Touch Gestures
- **Removed `Draft` status** everywhere in the UI and removed the `STATUS` row / badge from quotation editor & preview documents (legacy saved `'Draft'` records normalize seamlessly to `'Pending'`).
- **Side-by-Side `BILL TO` & `FROM`** on BOTH desktop and mobile (`390×844` verified exact top alignment and equal widths).
- **Simplified, Calm Page Architecture**: Streamlined Dashboard (KPI strip + Recent Quotations + Status Overview + 6-Month Trend; removed redundant readiness banner, Live Activity panel, and Shortcuts ribbon) and folded Settings backup/cloud sections into smooth GPU `grid-template-rows` accordions.
- **Catalogue CSV Import**: Added **Import CSV** modal with drag-and-drop upload, RFC4180 quote-safe parser, flexible header aliases, downloadable **Sample CSV**, live preview table, and Append/Update-matching toggle.
- **Redesigned Mobile Bottom Dock**: Floating pill on the left with **`••• More` (far left) | `Home` | `Settings`**, plus a **standalone circular `+` FAB outside to the right** in company royal blue / emerald green with metallic rim.
- **Staggered Individual Pill Drop-Up**: Tapping `••• More` pops up 5 individual floating rounded pills one by one upward with staggered `ease-out` timing (`Quotations`, `Clients`, `Catalogue`, `Form Designer`, `Quick Search`), reversing smoothly on close.
- **Mobile Touch Gestures**: Swipe top workspace pill bar to switch Alliance ↔ Green Gallery, swipe main canvas horizontally to navigate pages with directional slide animations, swipe left on mobile quotation cards for Edit/Delete actions, and swipe down on bottom sheets to dismiss.
- Lowered `.mobile-dock-wrap` `z-index` below open modals so previews/editors are never covered by the dock on mobile.
- Bumped PWA service worker cache to `quotedesk-shell-v14`.

## 2.2.0 — 2026-12-19

### Executive Craft, True Metallic Silver/Gold & Streamlined Mobile Dock
- **Removed "Live" pill dot & all flat-dot-in-pill patterns** across the entire UI (replaced with clean typographic workspace labels, restrained hairline status tags, and a quiet offline banner shown only when disconnected).
- **True Brushed Metallic Tokens on Pure White**:
  - **Alliance**: Shades of midnight/royal blue (`#0b1c4d`, `#173c9c`, `#2856cf`) paired with multi-stop specular brushed **metallic silver** on pure `#ffffff` paper and canvas.
  - **Green Gallery**: Shades of obsidian/emerald green (`#072117`, `#0e3d2b`, `#1a5b42`) paired with multi-stop specular 24K brushed **metallic gold** on pure `#ffffff` paper and canvas — **zero yellow/cream box washes**.
- **Pure-White Metallic A4 Quotation Preview**: Upgraded header foil bar, brushed metallic divider rule, pure-white `Bill To` / `From` cards with metallic top rules, obsidian-brand table headers underlined by metallic foil, pure-white Tax Summary and Bank Details cards, and crisp `Grand Total` band.
- **Asymmetric Editorial Dashboard (Linear/Stripe Style)**: Replaced 4 identical stat cards with a single hairline-divided executive **KPI Strip** (dark brand anchor + 3 clean open columns), metallic trend bars, hairline **Live Activity** feed, and compact horizontal **Shortcuts** ribbon.
- **Streamlined 4-Slot Mobile Dock + Upward `More` Drop-Up Pill**: `Home`, elevated metallic `+` quick-create button, `Settings`, and `••• More` opening a floating glass upward drop-up menu (`Quotations`, `Clients`, `Catalogue`, `Form Designer`, `Quick Search`).
- **Sleek Motion & Skeleton Shimmer Loading**: Replaced loading spinner circles with GPU-animated **skeleton shimmer rows** (audit log & workspace refresh) and button shimmer progress sweeps + subtle specular hover sheen.
- Pinned scrolling inside `.modal.preview-modal` body while keeping `@media print` full A4 overflow preserved.
- Bumped PWA service worker cache to `quotedesk-shell-v13`.

## 2.1.0 — 2026-12-19

### Executive Polish, Sliding Workspace Switcher & Real-Time Upgrades
- **Centered Top Sliding Pill Workspace Switcher**: Moved the Alliance ↔ Green Gallery switcher out of the sidebar and mobile dropdown into a dedicated sleek bar directly beneath the topbar with an animated GPU `transform: translateX(...)` sliding pill thumb (Alliance corporate blue / Green Gallery emerald + champagne gold ring).
- **Command Palette (`Ctrl+K` / `⌘K`)**: Instant keyboard-navigable quick search across quotations, clients, catalogue items, pages, and workspace actions.
- **Eliminated Redundancy & Alignment Polish**: Removed duplicate dashboard CTA from topbar, added live IST clock/date pill, company crest monogram (`A` / `GG`), bottom-center single toast (never blocks action buttons), balanced Adjustments grid (`1fr 1fr 1.32fr`), and crisp Indian Rupees **Amount in Words** on A4 quotation documents.
- **Real-Time Live Updates**: Added 6-Month Quotation Trend bar chart (computed strictly from actual saved quotes), Live Activity feed with auto-refreshing relative timestamps (30s interval), live `Overdue` / `Due soon` badges, per-line `Taxable + GST` hints inside the editor, and cross-tab `localStorage` synchronization.
- **Cloud-Sync Readiness**: Added configurable Cloud API base URL, debounced background Auto-sync toggle, live Server Audit Log viewer (`GET /api/audit/:company`), and opt-in `CORS_ORIGIN` allow-list in `server/index.js` (Zero-Trust: disabled by default).
- Bumped PWA service worker cache to `quotedesk-shell-v12`.

## 2.0.0 — 2026-12-19

### UI/UX & Design System Overhaul
- Rebuilt visual design system in `public/styles.css` with reusable tokens, clean layered surfaces, subtle shadows, `tabular-nums` financial typography, and dual distinct identities: **Alliance** (corporate blue) and **Green Gallery** (deep architectural green with gold accents).
- Replaced Unicode glyphs with a cohesive inline **Lucide** SVG icon library in `public/app.js` (zero external CDN requests; 100% offline-ready).
- Redesigned **Dashboard** with hero value KPI + acceptance progress bar, total/accepted/pending metrics with conversion rate & average quote value, setup readiness prompt, interactive clickable **Status Breakdown** chart, Recent Quotations, and Quick Actions tiles.
- Redesigned **Quotation Editor** into a 2-column desktop workspace with grouped cards (Client & Billing, Quotation Details, Line Items, Discounts & Adjustments, expandable Accordions for Notes/Terms & Bank Details) and a sticky live **Financial Summary** panel (plus a fixed expandable bottom total bar on mobile).
- Added previously missing **Line Discount (%)**, **Client State (GST)**, **Client Phone**, **Contact Person**, **HSN/SAC code**, **Auto Round-off**, **Row Duplicate**, **Save to Clients** shortcut, and **Quotation Delete** workflows.
- Redesigned **Quotation Preview & A4 Print Document** (`#printQuote`) with dual-branded accents, Bill To / From cards, optional Discount & HSN columns, itemized Totals breakdown, CGST+SGST / IGST tax summary, Bank Payment Details box, `@page { size: A4; margin: 10mm; }`, and `break-inside: avoid` print guards.
- Upgraded **Quotations History** with status filter pill tabs + live counts, sorting (newest/oldest/highest/lowest/client A–Z), filtered value summary strip, inline status dropdown pills, desktop context menus, and mobile bottom action sheets.
- Upgraded **Clients** and **Catalogue** with monogram badges, GST rate filter, quote count/lifetime value metrics, quick "Quote" action, and dedicated mobile card layouts (zero horizontal overflow).
- Upgraded **Form Designer** to a 2-pane layout with animated toggle switches, conditional dropdown choices input, and a real-time **Live Form Preview**.
- Upgraded **Company Settings** with live quote ID prefix preview, token visibility toggle, API health test button, and online/offline topbar status indicator.
- Added tactile interactions inspired by modern component & motion principles: spinner-to-success save/sync buttons, shake-on-error inline validation, hold-to-confirm destructive action dialogs, accordions, contextual tooltips, and reduced-motion support.

### Bug Fixes & Security Hardening
- **Fixed critical Express route shadowing bugs** in `server/index.js`: moved `POST /api/:company/next-number` and `GET /api/audit/:company` above `/api/:company/:kind` so atomic sequence numbering and audit log reads work properly.
- **Fixed dropdown click propagation bug** on `#qClientCompany` so clicking the client picker opens and stays open reliably.
- Hardened `server/index.js` with SHA-256 constant-time bearer token auth, O(1) fixed-window rate limiting + failed-auth lockout (`429`), strict record ID validation, safe `JSON.parse` guards, SQLite WAL mode + `audit_company_id` composite index, explicit Helmet CSP, graceful shutdown, and Big-O docstrings.
- Hardened frontend with raster-only image MIME/size validation (`data:image/svg+xml` blocked), `AbortController` network timeouts, `syncInProgress` lock, and `localStorage` quota-error handling.
- Updated `better-sqlite3` dependency to `^12.9.0` for prebuilt binary compatibility across Node.js 20–25 (preserving Node 20 Docker support).
- Bumped PWA service worker cache to `quotedesk-shell-v11`.

## 1.0.1 — 2026-12-18

- Fixed quotation live totals referencing an undefined GST value.
- Centralized quotation total calculations and added dependency-free smoke tests.
- Applied overall discounts consistently to taxable value and GST, and saved the discount amount for printed quotations.
- Clamped negative quantity/rate and out-of-range discount/GST inputs for calculation safety.
- Made legacy quotations with no client state default to the company's state for GST presentation.
- Expanded printed quotation totals to show line discount, overall discount, extra charges/round-off and GST split.
- Prevented company/collection record ID collisions in the SQLite API and deduplicated legacy rows on reads.
- Improved backup validation, CSV formula-injection protection and PWA cache refresh behavior.
