# QuoteDesk v2.6.2

A polished, offline-first quotation management Progressive Web App (PWA) for **Alliance** and **Green Gallery**, backed by an optional hardened Node.js + Express + SQLite API.

## Key Features

- **Dual company workspaces** with distinct theming (**Alliance** corporate blue, **Green Gallery** deep green & gold) and strictly isolated data, settings, custom form fields, clients, and catalogues.
- **Dashboard** with total value hero KPI, conversion rate, average quote value, pending value, interactive clickable status breakdown, setup readiness banner, and quick actions.
- **2-column Quotation Editor** with searchable client picker (auto-fills phone, email, state, GSTIN, address), searchable product combobox, inline catalogue item creation, line-level discounts, overall discount (apportioned across taxable value and GST), extra charges, auto round-off, CGST+SGST / IGST auto-detection, expandable Notes/Terms & Bank Details accordions, sticky desktop summary panel, and sticky mobile total bar.
- **Executive A4 Quotation Preview & Print** with dual-brand styling, itemized totals, tax split, optional Discount & HSN/SAC columns, bank details, and clean `@media print` page break handling.
- **Quotations History** with status filter tabs + live counts, search, sorting, combined value summary strip, inline status updates, desktop context menus, mobile bottom action sheets, duplicate, hold-to-delete confirmation, and formula-safe CSV export.
- **Clients & Product Catalogue** with monogram badges, GST rate filter, client quote counts & lifetime values, quick "New quote for client", Alliance product thumbnail uploads (compressed raster JPEG), and mobile-friendly card layouts.
- **Custom Form Designer** with animated toggle switches, conditional dropdown options, reordering, and real-time live form preview.
- **Backup, Restore & PWA**: JSON backup/restore (with hold-to-confirm overwrite guard), installable offline PWA shell (`quotedesk-shell-v19`), and quiet offline detection banner.
- **Hardened Optional Cloud API** (`server/index.js`): Node.js + Express + SQLite (`better-sqlite3` `^12.9.0`, WAL mode) with SHA-256 constant-time bearer auth, rate limiting & brute-force lockout, strict ID validation, atomic daily quote numbering (`POST /api/:company/next-number`), company-scoped storage keys, audit logs (`GET /api/audit/:company`), and Helmet CSP.

## Run Locally

Requires Node.js 20+.

```bash
npm install
npm start
```

Open `http://localhost:3000`. The app runs immediately in browser-only offline mode using `localStorage` (`quotedesk-v1`). Export regular backups from **Settings → Data Backup, Restore & App Install**.

## Enable Cloud Synchronization (Optional)

1. Copy `.env.example` to `.env` and set `QUOTEDESK_TOKEN` to a long random secret.
2. Start the server with those environment variables:

```bash
QUOTEDESK_TOKEN='use-a-long-random-secret' npm start
```

3. Keep the server behind HTTPS with persistent storage for `server/quotedesk.sqlite` (or set `DB_FILE`).
4. In QuoteDesk → **Settings → Optional Cloud Synchronization**, paste the token, click **Test connection**, then click **Sync now**.

## Verification & Tests

```bash
npm test
node --check public/app.js
node --check public/sw.js
node --check server/index.js
node --check tests/smoke.js
```

See `TESTING.md` for the full QA checklist and `CHANGELOG.md` for release notes.

## Project Layout

```text
public/
  index.html      PWA entry HTML
  styles.css      Design tokens, dual themes, components, responsive & A4 print CSS
  app.js          Complete SPA logic, Lucide SVG icons, calculations & sync
  manifest.json   Web App Manifest
  sw.js           Service worker (network-first shell, /api/* bypassed)
  icon.svg        Vector app icon
server/
  index.js        Hardened Express + SQLite API server
tests/
  smoke.js        Dependency-free calculation & compatibility smoke tests
package.json      Dependencies & npm scripts
Dockerfile        Container build definition (Node 20)
.env.example      Environment variable template
```

## Operating Notes

- QuoteDesk is an installable web app (PWA), not a native APK/IPA.
- Email and WhatsApp buttons open the user's mail/WhatsApp client with prefilled summaries; attach exported PDFs manually if needed.
- Have your accountant verify tax rates, HSN/SAC codes, discount treatment, and wording before issuing statutory documents.
- Cloud sync merges records using latest-timestamp checks for quotations and is designed for a trusted single operator.
