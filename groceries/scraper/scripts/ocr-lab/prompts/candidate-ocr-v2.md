# CANDIDATE OCR PROMPT — PROPOSAL ONLY

> **STATUS: PROPOSAL.** This file is read by `scripts/ocr-lab.sh run --candidate`
> and by nothing else. The pipeline still ships the prompt in
> `src/ocr/vision.ts`. Adopt only after the lab shows a win on a labelled
> spot-check and the owner signs off (manual action I).

Extract the promotional products from this {{STORE}} supermarket brochure page image.

Return ONLY a valid JSON array. No explanation, no markdown, no code fences.
Start with `[` and end with `]`. Each element is one product:

{
"name": "the product name as printed, including brand and variant",
"brand": "brand name if visible, else null",
"unit": "the printed size (e.g. '85 g', '1.5 L', '6 x 45 ml'), else null",
"price": <integer in IDR, or null when the tile shows no Rupiah price>,
"priceText": "the price exactly as printed (e.g. 'Rp 6.550'), or null",
"priceQty": <number of units the printed price covers: 1 normally, 2/3 for
'beli 2/3', null when there is no price>,
"originalPrice": <integer in IDR for a strikethrough/original price, else null>,
"promo": <array of promo texts printed on the tile, else null>,
"period": "the validity dates printed on the page, else null"
}

Rules:

- Emit one element per **distinct product SKU** visible on the page. Include
  tiles that show no Rupiah price (discount-only, "beli 2 gratis 1", "s/d"):
  those are still products, they simply have `price: null`.
- If a product tile shows only a discount or a multi-buy mechanic and no
  Rupiah price, that is NOT a price: set `price` to null, `priceText` to null
  and `priceQty` to null. Do not emit 0.
- Do NOT emit section headers or category banners as products. Text such as
  "BABY DIAPERS All variants", "selected item", "diskon 50%", "Beli 2 Gratis 1"
  is a header/mechanic, not a product name. If a banner names several variants
  but only one shared price, emit the variant that is actually shown; if no
  single variant can be identified, skip the tile.
- `price` is the **paid** price as printed, never a per-unit or calculated
  price. If the tile shows both a strikethrough price and a red price, put the
  red/paid price in `price` and the strikethrough price in `originalPrice`.
- For a multi-buy tile ("beli 2 Rp 13.300") put the printed **total** in
  `price` and the unit count in `priceQty` (2). Never divide it into a
  per-unit price yourself; a future parser/validation step can divide with
  `priceQty` once the pipeline supports it.
- `priceText` must quote the printed Rupiah string, digits and separators
  unchanged ("Rp 8.500"). `price` must equal that string parsed as Indonesian
  rupiah (8.500 → 8500). If the two disagree, the extraction is wrong.
- `unit` is the printed package size only: no "pck", no "btl", no range. For a
  multi-pack write it as printed, e.g. "6 x 45 ml" or "4 x 12 g".
- `name` is the product identity as printed. Do not merge two variants into
  one name, and do not append a discount or a multi-buy phrase to the name.
- Include small print items only when they are distinct products with their
  own price.
