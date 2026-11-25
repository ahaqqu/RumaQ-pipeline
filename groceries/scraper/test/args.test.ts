// CLI argument parsing tests — parseArgs was extracted from main.ts so the
// --stores rules are unit-testable without running the pipeline.

import { describe, expect, it } from 'vite-plus/test'

import { parseArgs } from '../src/args.js'

describe('parseArgs --stores (docs/plan/scrape-now.md §2)', () => {
  it('parses a comma list, trims, and dedupes', () => {
    const args = parseArgs(['--publish', '--stores=superindo, astro,superindo'])
    expect(args.stores).toEqual(['superindo', 'astro'])
    expect(args.storesError).toBeUndefined()
    expect(args.publish).toBe(true)
  })

  it('accepts every contract slug (alfamart included)', () => {
    const args = parseArgs(['--stores=superindo,lotte-mart,astro,hypermart,indomaret,alfamart'])
    expect(args.stores).toEqual([
      'superindo',
      'lotte-mart',
      'astro',
      'hypermart',
      'indomaret',
      'alfamart',
    ])
  })

  it('rejects an unknown slug with the known list in the error', () => {
    const args = parseArgs(['--stores=superindo,tokopedia'])
    expect(args.stores).toBeUndefined()
    expect(args.storesError).toContain('tokopedia')
    expect(args.storesError).toContain('superindo')
  })

  it('rejects an empty slug list', () => {
    const args = parseArgs(['--stores='])
    expect(args.stores).toBeUndefined()
    expect(args.storesError).toContain('at least one store slug')
  })

  it('leaves stores unset when the flag is absent (the nightly)', () => {
    const args = parseArgs([])
    expect(args.stores).toBeUndefined()
    expect(args.storesError).toBeUndefined()
  })

  it('keeps the pre-existing flags working', () => {
    const args = parseArgs(['--self-check', '--state-dir=/srv/state'], { RUMAQ_PUBLISH: '1' })
    expect(args.selfCheck).toBe(true)
    expect(args.stateDir).toBe('/srv/state')
    expect(args.publish).toBe(true)
  })
})

describe('parseArgs --command-id (issue #56: the run reports its own finish)', () => {
  const ID = '5d26b362-1c6f-4d2a-9a4e-6f5f2f1d0c11'

  it('parses the id the agent passes, next to --stores', () => {
    const args = parseArgs([`--command-id=${ID}`, '--stores=superindo', '--publish'])
    expect(args.commandId).toBe(ID)
    expect(args.commandIdError).toBeUndefined()
    expect(args.stores).toEqual(['superindo'])
  })

  it('rejects a value that is not URL/path-safe instead of reporting nowhere', () => {
    for (const value of ['../etc/passwd', 'id with spaces', '', 'x'.repeat(65)]) {
      const args = parseArgs([`--command-id=${value}`])
      expect(args.commandId).toBeUndefined()
      expect(args.commandIdError).toContain('not a valid command id')
    }
  })

  it('is unset for the nightly and for a direct CLI run', () => {
    expect(parseArgs([]).commandId).toBeUndefined()
    expect(parseArgs([]).commandIdError).toBeUndefined()
    expect(parseArgs(['--publish', '--state-dir=/srv/state']).commandId).toBeUndefined()
  })
})

describe('parseArgs re-ingest flags (issue #219)', () => {
  it('parses both presence flags next to the command id', () => {
    const args = parseArgs([
      '--publish',
      '--stores=superindo',
      '--command-id=cmd-1',
      '--reset-novelty',
      '--wipe-ingest',
    ])
    expect(args.resetNovelty).toBe(true)
    expect(args.wipeIngest).toBe(true)
  })

  it('is unset without the flags — every pre-#219 command line parses the same', () => {
    const args = parseArgs(['--publish', '--stores=superindo', '--command-id=cmd-1'])
    expect(args.resetNovelty).toBeUndefined()
    expect(args.wipeIngest).toBeUndefined()
    expect(parseArgs([]).resetNovelty).toBeUndefined()
    expect(parseArgs([]).wipeIngest).toBeUndefined()
  })
})
