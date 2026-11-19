# Evidence — independent OCR QA, 2026-11-18

Read-only export used by `../ocr-qa-2026-11-18.md` (issue #160).

- `rows.json` — 212 production `price_observations` rows for the 12 selected pages
  (`price_observations` JOIN `price_products` JOIN `price_sources`), exported 2026-11-18.
- `pages.json` — the 12 selected brochure pages (store, date, `brochure_url` suffix).
- `catalog-evidence.md`, `catalog-rows.json` — separate 40-row catalogue sample and its live
  source verification.
- `../ocr-qa-2026-11-18-pass-c.md` — Pass C (third independent auditor, 2026-11-18): full text of
  the confirming pass, with its new findings C-1…C-5. Its evidence (12 source images, row export,
  native-resolution crops) lives in the manager state dir `ocrqa-160/passc/`.

Identifiers are production row/product IDs; no secrets are included. Source images are not
redistributed here (they live on the VPS state volume); filenames in the report match
`brochure_url`.
