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

describe('parseArgs extract, reprocess, and publish subcommands', () => {
  const REV_ID = '01930000-0000-7000-8000-000000000301'
  const RUN_ID = '01930000-0000-7000-8000-000000000001'
  const BATCH_ID = '01930000-0000-7000-8000-000000000801'
  const MANIFEST_SHA = 'a'.repeat(64)

  it('parses extract flags with defaults and supports --flag=val and --flag val', () => {
    const args = parseArgs([
      'extract',
      `--revision-id=${REV_ID}`,
      '--run-id',
      RUN_ID,
      '--confirm-paid',
      '--max-calls=12',
      '--max-spend-usd',
      '2.5',
      '--max-image-grounding-calls=10',
      '--skip-image-enrichment',
      '--idempotency-key=ext-key-1',
      '--state-dir=/tmp/v2-state',
      '--store=superindo-jabodetabek-palembang',
    ])
    expect(args.command).toBe('extract')
    expect(args.extractError).toBeUndefined()
    expect(args.extract).toEqual({
      storeCode: 'superindo-jabodetabek-palembang',
      stateDir: '/tmp/v2-state',
      revisionId: REV_ID,
      runId: RUN_ID,
      dryRun: false,
      confirmPaid: true,
      maxCalls: 12,
      maxSpendUsd: 2.5,
      maxImageGroundingCalls: 10,
      skipImageEnrichment: true,
      serviceTier: 'flex',
      idempotencyKey: 'ext-key-1',
    })

    const defaults = parseArgs(['extract', `--revision-id=${REV_ID}`, '--dry-run'])
    expect(defaults.extractError).toBeUndefined()
    expect(defaults.extract?.maxImageGroundingCalls).toBe(50)
    expect(defaults.extract?.dryRun).toBe(true)
    expect(defaults.extract?.confirmPaid).toBe(false)
    expect(defaults.extract?.skipImageEnrichment).toBe(false)
    expect(defaults.extract?.serviceTier).toBe('flex')
    expect(defaults.extract?.autoPublish).toBeUndefined()

    const noAutoPub = parseArgs([
      'extract',
      `--revision-id=${REV_ID}`,
      '--no-auto-publish',
      '--dry-run',
    ])
    expect(noAutoPub.extractError).toBeUndefined()
    expect(noAutoPub.extract?.autoPublish).toBe(false)

    const reprocessNoAutoPub = parseArgs([
      'reprocess',
      `--revision-id=${REV_ID}`,
      '--no-auto-publish',
      '--dry-run',
    ])
    expect(reprocessNoAutoPub.reprocessError).toBeUndefined()
    expect(reprocessNoAutoPub.reprocess?.autoPublish).toBe(false)

    expect(
      parseArgs([
        'enrich-images',
        `--revision-id=${REV_ID}`,
        `--run-id=${RUN_ID}`,
        '--no-auto-publish',
      ]).enrichImagesError
    ).toContain('unknown enrich-images flag')

    const std = parseArgs([
      'extract',
      `--revision-id=${REV_ID}`,
      '--service-tier=standard',
      '--dry-run',
    ])
    expect(std.extractError).toBeUndefined()
    expect(std.extract?.serviceTier).toBe('standard')

    const stdSpace = parseArgs([
      'reprocess',
      `--revision-id=${REV_ID}`,
      '--service-tier',
      'standard',
      '--dry-run',
    ])
    expect(stdSpace.reprocessError).toBeUndefined()
    expect(stdSpace.reprocess?.serviceTier).toBe('standard')

    expect(
      parseArgs(['extract', `--revision-id=${REV_ID}`, '--service-tier=turbo']).extractError
    ).toContain('must be "flex" or "standard"')
    expect(
      parseArgs([
        'enrich-images',
        `--revision-id=${REV_ID}`,
        `--run-id=${RUN_ID}`,
        '--service-tier=flex',
      ]).enrichImagesError
    ).toContain('unknown enrich-images flag')
  })

  it('refuses --freeze-dir and --publish on extract', () => {
    expect(
      parseArgs(['extract', `--revision-id=${REV_ID}`, '--freeze-dir=/tmp/f']).extractError
    ).toContain('--freeze-dir')
    expect(parseArgs(['extract', `--revision-id=${REV_ID}`, '--publish']).extractError).toContain(
      '--publish is forbidden'
    )
  })

  it('parses reprocess with --freeze-dir and validates numeric/UUID inputs', () => {
    const args = parseArgs([
      'reprocess',
      `--revision-id=${REV_ID}`,
      '--freeze-dir=/tmp/freeze-bundle',
      '--confirm-paid',
    ])
    expect(args.command).toBe('reprocess')
    expect(args.reprocessError).toBeUndefined()
    expect(args.reprocess?.freezeDir).toBe('/tmp/freeze-bundle')
    expect(args.reprocess?.maxImageGroundingCalls).toBe(50)

    expect(parseArgs(['reprocess', '--revision-id=not-a-uuid']).reprocessError).toContain('UUID')
    expect(
      parseArgs(['reprocess', `--revision-id=${REV_ID}`, '--max-calls=-1']).reprocessError
    ).toContain('non-negative integer')
    expect(
      parseArgs(['reprocess', `--revision-id=${REV_ID}`, '--max-spend-usd=-0.5']).reprocessError
    ).toContain('non-negative number')
  })

  it('parses enrich-images requiring both --revision-id and --run-id and refusing --publish/--freeze-dir/--skip-image-enrichment', () => {
    const args = parseArgs([
      'enrich-images',
      `--revision-id=${REV_ID}`,
      '--run-id',
      RUN_ID,
      '--confirm-paid',
      '--max-calls=40',
      '--max-spend-usd',
      '3.5',
      '--max-image-grounding-calls=25',
      '--state-dir=/tmp/v2-state',
      '--store=superindo-jabodetabek-palembang',
    ])
    expect(args.command).toBe('enrich-images')
    expect(args.enrichImagesError).toBeUndefined()
    expect(args.enrichImages).toEqual({
      storeCode: 'superindo-jabodetabek-palembang',
      stateDir: '/tmp/v2-state',
      revisionId: REV_ID,
      runId: RUN_ID,
      dryRun: false,
      confirmPaid: true,
      maxCalls: 40,
      maxSpendUsd: 3.5,
      maxImageGroundingCalls: 25,
    })

    const defaults = parseArgs([
      'enrich-images',
      `--revision-id=${REV_ID}`,
      `--run-id=${RUN_ID}`,
      '--dry-run',
    ])
    expect(defaults.enrichImagesError).toBeUndefined()
    expect(defaults.enrichImages?.maxImageGroundingCalls).toBe(50)
    expect(defaults.enrichImages?.dryRun).toBe(true)
    expect(defaults.enrichImages?.confirmPaid).toBe(false)

    expect(parseArgs(['enrich-images', `--run-id=${RUN_ID}`]).enrichImagesError).toContain(
      'requires --revision-id=<uuid>'
    )
    expect(parseArgs(['enrich-images', `--revision-id=${REV_ID}`]).enrichImagesError).toContain(
      'requires --run-id=<uuid>'
    )
    expect(
      parseArgs(['enrich-images', `--revision-id=${REV_ID}`, `--run-id=${RUN_ID}`, '--publish'])
        .enrichImagesError
    ).toContain('--publish is forbidden')
    expect(
      parseArgs([
        'enrich-images',
        `--revision-id=${REV_ID}`,
        `--run-id=${RUN_ID}`,
        '--freeze-dir=/tmp/f',
      ]).enrichImagesError
    ).toContain('--freeze-dir')
    expect(
      parseArgs([
        'enrich-images',
        `--revision-id=${REV_ID}`,
        `--run-id=${RUN_ID}`,
        '--skip-image-enrichment',
      ]).enrichImagesError
    ).toContain('--skip-image-enrichment')
    expect(
      parseArgs(['enrich-images', `--revision-id=${REV_ID}`, `--run-id=${RUN_ID}`, '--bogus'])
        .enrichImagesError
    ).toContain('unknown enrich-images flag')
  })

  it('parses publish accepting ONLY --batch-id, --manifest-sha256, --idempotency-key, and --dry-run', () => {
    const args = parseArgs([
      'publish',
      `--batch-id=${BATCH_ID}`,
      `--manifest-sha256=${MANIFEST_SHA}`,
      '--idempotency-key',
      'pub-key-1',
      '--dry-run',
    ])
    expect(args.command).toBe('publish')
    expect(args.publishError).toBeUndefined()
    expect(args.publishArgs).toEqual({
      batchId: BATCH_ID,
      manifestSha256: MANIFEST_SHA,
      idempotencyKey: 'pub-key-1',
      dryRun: true,
    })

    for (const forbidden of [
      '--confirm-paid',
      '--max-calls=10',
      `--revision-id=${REV_ID}`,
      '--store=superindo',
      '--state-dir=/tmp/s',
      '--publish',
    ]) {
      const bad = parseArgs([
        'publish',
        `--batch-id=${BATCH_ID}`,
        `--manifest-sha256=${MANIFEST_SHA}`,
        '--idempotency-key=pub-key-1',
        forbidden,
      ])
      expect(bad.publishError).toContain('forbidden publish flag')
    }
  })

  it('parses scheduled-run with defaults, env overrides, flag overrides, and strict guards', () => {
    const defaults = parseArgs(['scheduled-run', '--confirm-paid'], { RUMAQ_PUBLISH: 'true' })
    expect(defaults.command).toBe('scheduled-run')
    expect(defaults.publish).toBe(false)
    expect(defaults.scheduledRunError).toBeUndefined()
    expect(defaults.scheduledRun).toEqual({
      storeCode: 'superindo-jabodetabek-palembang',
      stateDir: 'state',
      dryRun: false,
      confirmPaid: true,
      maxSpendUsd: 3.5,
      skipImageEnrichment: true,
      maxImageGroundingCalls: 0,
      serviceTier: 'flex',
      autoPublish: true,
    })

    const fromEnv = parseArgs(['scheduled-run', '--confirm-paid'], {
      RUMAQ_SCRAPER_STATE_DIR: '/srv/state',
      RUMAQ_V2_SCHEDULED_MAX_SPEND_USD: '4.25',
      RUMAQ_V2_SCHEDULED_MAX_CALLS: '120',
      RUMAQ_V2_SCHEDULED_SKIP_IMAGE_ENRICHMENT: 'false',
      RUMAQ_V2_SCHEDULED_MAX_IMAGE_GROUNDING_CALLS: '15',
      RUMAQ_V2_SCHEDULED_SERVICE_TIER: 'standard',
      RUMAQ_V2_SCHEDULED_STATUS_FILE: '/srv/state/custom.status',
    })
    expect(fromEnv.scheduledRunError).toBeUndefined()
    expect(fromEnv.scheduledRun).toEqual({
      storeCode: 'superindo-jabodetabek-palembang',
      stateDir: '/srv/state',
      statusFile: '/srv/state/custom.status',
      dryRun: false,
      confirmPaid: true,
      maxSpendUsd: 4.25,
      maxCalls: 120,
      skipImageEnrichment: false,
      maxImageGroundingCalls: 15,
      serviceTier: 'standard',
      autoPublish: true,
    })

    const overridden = parseArgs(
      [
        'scheduled-run',
        '--dry-run',
        '--max-spend-usd=2.0',
        '--max-calls',
        '30',
        '--skip-image-enrichment',
        '--no-auto-publish',
        '--service-tier=flex',
        '--status-file=/tmp/s.status',
      ],
      {
        RUMAQ_V2_SCHEDULED_MAX_SPEND_USD: '9.0',
        RUMAQ_V2_SCHEDULED_SKIP_IMAGE_ENRICHMENT: 'false',
        RUMAQ_V2_SCHEDULED_SERVICE_TIER: 'standard',
      }
    )
    expect(overridden.scheduledRunError).toBeUndefined()
    expect(overridden.scheduledRun).toEqual({
      storeCode: 'superindo-jabodetabek-palembang',
      stateDir: 'state',
      statusFile: '/tmp/s.status',
      dryRun: true,
      confirmPaid: false,
      maxSpendUsd: 2.0,
      maxCalls: 30,
      skipImageEnrichment: true,
      maxImageGroundingCalls: 0,
      serviceTier: 'flex',
      autoPublish: false,
    })

    expect(parseArgs(['scheduled-run']).scheduledRunError).toContain('--confirm-paid')
    expect(parseArgs(['scheduled-run', '--dry-run', '--publish']).scheduledRunError).toContain(
      '--publish is forbidden'
    )
    expect(parseArgs(['scheduled-run', '--confirm-paid', '--bogus']).scheduledRunError).toContain(
      'unknown scheduled-run flag'
    )
    expect(
      parseArgs(['scheduled-run', '--confirm-paid'], { RUMAQ_V2_SCHEDULED_MAX_SPEND_USD: 'nope' })
        .scheduledRunError
    ).toContain('RUMAQ_V2_SCHEDULED_MAX_SPEND_USD')
    expect(
      parseArgs(['scheduled-run', '--dry-run', '--enrich-images']).scheduledRun?.skipImageEnrichment
    ).toBe(false)
    expect(
      parseArgs(['scheduled-run', '--dry-run', '--enrich-images']).scheduledRun
        ?.maxImageGroundingCalls
    ).toBe(50)
  })
})
