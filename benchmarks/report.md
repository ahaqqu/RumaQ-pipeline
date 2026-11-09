# Model benchmark report

Derived offline from the committed run files in `benchmarks/runs/**` — never hand-edited. `report` makes no model call. Agreement between models is a consistency signal, not truth: there are no human labels here.

- Samples: **v1** — 10 vision pages, 82 embedding items (26 hard), 2,032 canonical entries.
- Runs: **0 vision**, **0 embedding** (none committed yet).

## Vision

No vision runs committed yet.

## Embedding

No embedding runs committed yet.

## Agreement

### Vision

No vision runs committed yet.

### Embedding

No embedding runs committed yet.

## Caveats

- **Agreement is not truth.** Two models can agree and both be wrong; the numbers compare models with each other, not against the brochure.
- **No human labels.** Vision rows are scored by the production validator (rejects, banner guard, price/quote consistency); embedding recall uses the frozen variant→canonical pairing as its only label.
- **Images are not committed.** Vision runs read the 10 pages fetched at run time with `./scripts/ocr-lab.sh fetch --dest /tmp/ocr-pages --pages 10`; each image is checked against its frozen sha256 before it is sent.
- **Costs are provider-reported** (`usage.cost`), measured when the run executed; a re-run on another day can move them. The embedding cost includes the canonical side.
