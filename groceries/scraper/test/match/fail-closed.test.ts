// Static guards for the owner directive (2026-11-07): embedding quota
// exhaustion (and embedding unavailability generally) must fail the run
// before publish. There is no exact-only fallback, so a future refactor that
// reintroduces a catch-and-degrade path, or quietly drops the persistent-429
// rule, fails here at the source level instead of only in a happy-path test.

import { readFile } from 'node:fs/promises'

import { describe, expect, it } from 'vite-plus/test'

const source = (relative: string) =>
  readFile(new URL(`../../src/${relative}`, import.meta.url), 'utf8')

describe('matcher fail-closed posture', () => {
  it('has no embedding catch that degrades matching to exact-only', async () => {
    const matcher = await source('match/matcher.ts')
    expect(matcher).not.toMatch(/catchTag\(\s*'EmbeddingError'/)
    expect(matcher).not.toMatch(/catchTag\(\s*'QuotaExhausted'/)
    expect(matcher).not.toMatch(/exact-only matching/i)
    expect(matcher).not.toMatch(/embeddingsDegraded/)
  })

  it('treats a persistent 429 as quota exhaustion at the embedding call', async () => {
    const embedding = await source('match/embedding.ts')
    expect(embedding).toMatch(/exhaustOnPersistentRateLimit:\s*true/)
  })

  it('maps the abort to the embedding_quota code before the publish stage', async () => {
    const pipeline = await source('pipeline.ts')
    // The code the report's error opens with (the strict schema has no
    // failure object) and the pre-publish mapping both exist.
    expect(pipeline).toMatch(/embedding_quota/)
    expect(pipeline).toMatch(/Effect\.mapError\(matchFailure\)/)
    expect(pipeline).not.toMatch(/embeddings degraded: exact-only/)
    // Catalog/cache checkpoints must stay AFTER the matcher yields: a match
    // abort can never persist partial state.
    const matchCall = pipeline.indexOf('runMatch(')
    const saveCatalog = pipeline.indexOf('saveCatalog(matched.catalog')
    expect(matchCall).toBeGreaterThan(-1)
    expect(saveCatalog).toBeGreaterThan(matchCall)
  })
})
