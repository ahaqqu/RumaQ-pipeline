# Decision Pilot Benchmark — `gemini-decision-1`

- **Generated:** `2026-12-11T19:57:27.296Z`
- **Provider / Model:** `google-ai-studio` / `gemini-decision-1`
- **Taxonomy:** `v0.4` (49 sealed buckets)
- **Accuracy:** 60/60 (**100.00%**)
- **95% Wilson CI:** [93.98%, 100.00%]
- **Latency ms (p50 / p95 / max):** 384.99 / 472.53 / 829.22
- **Cost USD (total / avg / per 1k):** $0.012369 / $0.000206 / $0.2061
- **Calibration ECE:** 0.0185 (calibrated=true)

## Confidence Calibration Buckets

| Bucket    | Count | Correct | Accuracy % | Mean Confidence |
| --------- | ----: | ------: | ---------: | --------------: |
| < 0.50    |     0 |       0 |        n/a |             n/a |
| 0.50-0.60 |     0 |       0 |        n/a |             n/a |
| 0.60-0.80 |     1 |       1 |    100.00% |          0.6146 |
| 0.80-0.95 |     6 |       6 |    100.00% |          0.9261 |
| 0.95-0.99 |     9 |       9 |    100.00% |          0.9788 |
| >= 0.99   |    44 |      44 |    100.00% |          0.9980 |

## Misses (0)

Zero misses — 100% accuracy on all 60 gold items.
