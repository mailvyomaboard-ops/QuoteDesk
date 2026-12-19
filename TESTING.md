# Testing Checklist & Results

## Automated Checks (Verified 2026-12-19)

- [x] `npm test` — `tests/smoke.js` calculation, line discount, overall discount, GST, round-off, negative-value clamping, and compatibility checks passed.
- [x] `node --check` passed with zero syntax errors on: `public/app.js`, `public/sw.js`, `server/index.js`, `tests/smoke.js`.
- [x] v2.1 headless Chrome E2E verification passed (0 console errors, 0 page errors, 0px horizontal overflow desktop `1440×900` and mobile `390×844`):
  - Centered top sliding pill workspace switcher (`Alliance` ↔ `Green Gallery`) glides smoothly and preserves strict data separation.
  - Global Command Palette (`Ctrl+K` / `⌘K`) searches live across quotations, clients, catalogue, pages, and actions.
  - 6-Month Quotation Trend bar chart and Live Activity feed reflect real saved quote timestamps.
  - Per-line `Taxable + GST` hint and Indian Rupees **Amount in Words** (`Rupees Ten Thousand Four Hundred Twenty One Only`) verified live.
  - Cloud-ready Settings (optional base URL, auto-sync toggle, server audit log viewer) and visible mobile brand crest (`A` / `GG`) verified.
- [x] API integration test suite passed:
  - `/api/health` returns `200`, `nosniff`, and explicit `Content-Security-Policy`.
  - Unauthenticated and wrong-token `/api/*` requests return `401`.
  - Path-traversal/invalid record ID returns `400`; malformed JSON returns `400`.
  - Identical logical IDs in `alliance` and `green-gallery` stay strictly isolated on create, read, and delete.
  - `POST /api/:company/next-number` returns sequential daily IDs (`ALL-YYYYMMDD-001`, `002` and `GG-YYYYMMDD-001`).
  - `GET /api/audit/:company` returns recorded audit events.
  - Repeated failed bearer-token attempts trigger `429` lockout.
- [x] Headless Chrome E2E QA (Desktop `1440×900` & Mobile `390×844`) passed with **0 console errors** and **0 page errors**:
  - Zero horizontal overflow verified on Dashboard, Quotations, Clients, Catalogue, Form Designer, Settings, and Quotation Editor on both desktop and mobile.
  - Verified live GST mode switching (`Maharashtra` ↔ `Karnataka` toggling `CGST + SGST` ↔ `IGST`).
  - Verified live quotation calculation with 2 items, line discount (10%), overall discount (5%), extra charges (₹500), and auto round-off (+₹0.15) = exact `₹10,421.00`.
  - Verified A4 PDF rendering (`65,744` bytes) and CSV export download.
  - Verified dual-company theme switching (Alliance blue ↔ Green Gallery deep green/gold) and strict data separation.
  - Verified Form Designer live preview, dropdown options visibility, toggle switches, and spinner-to-success save feedback.
  - Verified mobile bottom action sheet and sticky mobile editor footer bar.

## Manual Follow-Up Checklist

- [ ] Test Email and WhatsApp handoffs on target mobile devices.
- [ ] Physically print an A4 quotation (single-page and multi-page) to confirm printer margins.
- [ ] Install PWA on Android Chrome / iOS Safari and verify offline reload.
- [ ] Test multi-device cloud sync against a deployed HTTPS server with `QUOTEDESK_TOKEN` configured.
