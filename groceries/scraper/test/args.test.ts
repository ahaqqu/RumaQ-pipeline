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

describe('parseArgs discover subcommand', () => {
  it('parses discover flags, defaults store, and ignores ambient RUMAQ_PUBLISH=true', () => {
    const args = parseArgs(
      [
        'discover',
        '--offline',
        '--freeze-dir=/tmp/freeze',
        '--replay=/tmp/replay',
        '--state-dir=/tmp/state',
        '--campaign-ref-katalog=ref-k',
        '--campaign-ref-koran=ref-r',
      ],
      { RUMAQ_PUBLISH: 'true' }
    )
    expect(args.command).toBe('discover')
    expect(args.publish).toBe(false)
    expect(args.discoverError).toBeUndefined()
    expect(args.discover).toEqual({
      storeCode: 'superindo-jabodetabek-palembang',
      stateDir: '/tmp/state',
      freezeDir: '/tmp/freeze',
      replayDir: '/tmp/replay',
      campaignRefKatalog: 'ref-k',
      campaignRefKoran: 'ref-r',
      offline: true,
    })
  })

  it('hard-refuses explicit --publish flag on discover', () => {
    const args = parseArgs(['discover', '--offline', '--publish'])
    expect(args.command).toBe('discover')
    expect(args.publish).toBe(false)
    expect(args.discover).toBeUndefined()
    expect(args.discoverError).toContain('--publish is forbidden')
  })

  it('rejects unknown flags and empty flag values on discover', () => {
    expect(parseArgs(['discover', '--stores=superindo']).discoverError).toContain(
      'unknown discover'
    )
    expect(parseArgs(['discover', '--store=']).discoverError).toContain('requires a non-empty')
    expect(parseArgs(['discover', '--max-pages=0']).discoverError).toContain('positive integer')
  })
})
