// The price-anchoring probe runner, artifact parser and generated note. Every
// call goes through a fake ChatClient: no key, no network, no spend. The
// fixture sample is shaped like v1 (11 gapped controls, 28 identity pairs, 20
// equal-price controls) so the real selection and the real artifact round-trip
// are exercised.

import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { Effect } from 'effect'
import { describe, expect, it } from 'vite-plus/test'

import type { ChatClient, ChatRequest } from '../../src/util/openrouter.js'
import { runCli, type CliDeps } from './main.js'
import { writeVerifierRun } from './verifier-store.js'
import { PRICE_INSTRUCTION, selectPriceAnchoringPairs } from './verifier-variants.js'
import {
  loadPriceAnchoringProbe,
  parsePriceAnchoringProbe,
  priceAnchoringNoteFile,
  priceAnchoringProbeFile,
  priceProbeTotals,
  probeConclusion,
  probeFlips,
  projectProbeCost,
  renderPriceAnchoringNote,
  runPriceAnchoringProbe,
  type PriceProbeRecord,
} from './verifier-probe.js'
import { loadVerifierSamples } from './verifier-samples.js'
import { variantPrompt } from './verifier-variants.js'
import { buildVerifyPrompt } from '../../src/ocr/verify.js'
import {
  makeVerifierRepo,
  verifierRunFixture,
  type VerifierPairFixture,
  type VerifierRepoFixture,
} from './verifier-test-helpers.js'

const GEMINI = 'google/gemini-3.8-flash'
const PROBE_FILE = '2026-11-09-price-anchoring.json'
const NOTE_FILE = '2026-11-09-price-anchoring.md'

/** 59 pairs: 11 gapped controls, 28 identity pairs, 20 equal-price controls. */
function probePairs(): VerifierPairFixture[] {
  const pairs: VerifierPairFixture[] = []
  for (let index = 0; index < 11; index++) {
    pairs.push({
      itemName: `Gapped ${index}`,
      entryName: `Gapped ${index}`,
      itemStore: 'alfamart',
      entryStore: 'alfamart',
      itemPrice: 1000 + index,
      entryPrice: 9000 + index,
      reason: 'price_ratio',
      matchMethod: 'exact',
      selfPair: true,
    })
  }
  for (let index = 0; index < 28; index++) {
    pairs.push({
      itemName: `Identity ${index} A`,
      entryName: `Identity ${index} B`,
      itemStore: 'yogya',
      entryStore: 'alfamart',
      itemPrice: 1000 + index,
      entryPrice: 5000 + index,
      reason: 'price_ratio',
      matchMethod: 'embedding',
      selfPair: false,
    })
  }
  for (let index = 0; index < 20; index++) {
    pairs.push({
      itemName: `Equal ${index}`,
      entryName: `Equal ${index}`,
      itemStore: 'yogya',
      entryStore: 'yogya',
      itemPrice: 2500,
      entryPrice: 2500,
      reason: 'taxonomy',
      matchMethod: 'ai',
      selfPair: true,
    })
  }
  return pairs
}

function probeRepo(): VerifierRepoFixture {
  return makeVerifierRepo({ pairs: probePairs() })
}

/** NO when the two prices differ; YES when the instruction says they don't matter. */
function anchoringClient(cost = 0.0005): ChatClient & { calls: number } {
  const client = {
    calls: 0,
    chat: (request: ChatRequest) => {
      client.calls += 1
      const prices = [...request.text.matchAll(/Rp ([\d,]+)/g)].map((match) => match[1])
      const differs = prices.length === 2 && prices[0] !== prices[1]
      const instructed = request.text.includes(PRICE_INSTRUCTION)
      return Effect.succeed({
        text: differs && !instructed ? 'NO' : 'YES',
        model: GEMINI,
        finishReason: 'stop',
        usage: { promptTokens: 120, completionTokens: 2, cost },
      })
    },
  }
  return client
}

function forbiddenClient(): ChatClient {
  return {
    chat: () => {
      throw new Error('the CLI attempted a call on a path that must spend nothing')
    },
  }
}

interface Io {
  out: string[]
  err: string[]
}

function io(): Io {
  return { out: [], err: [] }
}

function deps(root: string, output: Io, extra: Partial<CliDeps> = {}): CliDeps {
  return {
    root,
    stdout: (line) => output.out.push(line),
    stderr: (line) => output.err.push(line),
    now: () => new Date('2026-01-01T00:00:00.000Z'),
    clock: (() => {
      let now = 1_000
      return () => (now += 25)
    })(),
    hasKey: () => {
      throw new Error('the CLI read the key on a path that must not')
    },
    ...extra,
  }
}

function withRepo(run: (repo: VerifierRepoFixture) => Promise<void>): Promise<void> {
  const repo = probeRepo()
  return run(repo).finally(() => repo.cleanup())
}

function record(
  id: string,
  group: PriceProbeRecord['group'],
  verdict: 'yes' | 'no'
): PriceProbeRecord {
  return {
    id,
    group,
    itemName: `item ${id}`,
    entryName: `entry ${id}`,
    ok: true,
    verdict,
    prompt: 'p',
    promptHash: 'sha256:x',
    rawResponse: 'YES',
    latencyMs: 10,
    costUsd: 0.001,
    promptTokens: 10,
    completionTokens: 1,
    resolvedModel: GEMINI,
    failure: null,
    error: null,
  }
}

describe('probe totals', () => {
  it('splits verdicts by group and never counts a failed call as a verdict', () => {
    const failed: PriceProbeRecord = {
      ...record('x', 'equal-price-control', 'yes'),
      ok: false,
      verdict: null,
      costUsd: null,
      failure: 'network',
      error: 'reset',
    }
    const totals = priceProbeTotals([
      record('a', 'gapped-control', 'no'),
      record('b', 'gapped-control', 'yes'),
      record('c', 'identity-pair', 'no'),
      record('d', 'equal-price-control', 'yes'),
      failed,
    ])
    expect(totals.calls).toBe(5)
    expect(totals.answered).toBe(4)
    expect(totals.failed).toBe(1)
    expect(totals.yes).toBe(2)
    expect(totals.no).toBe(2)
    expect(totals.groups['gapped-control']).toEqual({
      total: 2,
      yes: 1,
      no: 1,
      unresolved: 0,
      failed: 0,
    })
    expect(totals.groups['equal-price-control']).toEqual({
      total: 2,
      yes: 1,
      no: 0,
      unresolved: 0,
      failed: 1,
    })
    expect(totals.costUsd).toBeCloseTo(0.004, 10)
    expect(totals.costMissing).toBe(0)
  })
})

describe('probe runner', () => {
  it('runs the three variants over the same 59 pairs and records every prompt', async () => {
    await withRepo(async (repo) => {
      const selection = selectPriceAnchoringPairs(repo.samples)
      const client = anchoringClient()
      const artifact = await runPriceAnchoringProbe({
        samples: repo.samples,
        selection,
        variants: ['baseline', 'price-stripped', 'price-instructed'],
        model: GEMINI,
        client,
        costLimitUsd: 1,
        now: () => new Date('2026-01-01T00:00:00.000Z'),
      })
      expect(client.calls).toBe(177)
      expect(artifact.spend.calls).toBe(177)
      expect(artifact.variants.map((variant) => variant.variant)).toEqual([
        'baseline',
        'price-stripped',
        'price-instructed',
      ])
      const baseline = artifact.variants[0]!
      expect(baseline.records).toHaveLength(59)
      expect(baseline.totals.groups['gapped-control'].no).toBe(11)
      expect(baseline.totals.groups['equal-price-control'].yes).toBe(20)
      // The baseline prompt is the production prompt: prices and stores present.
      expect(baseline.records.find((entry) => entry.group === 'gapped-control')!.prompt).toContain(
        'Rp'
      )
      const stripped = artifact.variants[1]!
      expect(stripped.records.every((entry) => !entry.prompt.includes('Rp'))).toBe(true)
      const instructed = artifact.variants[2]!
      expect(instructed.records.every((entry) => entry.prompt.includes(PRICE_INSTRUCTION))).toBe(
        true
      )
      // Measured spend is the sum of the records' own measured costs.
      expect(artifact.spend.measuredUsd).toBeCloseTo(177 * 0.0005, 10)
      expect(artifact.selection.hash).toBe(selection.hash)
    })
  })

  it('stops at the gate and returns a partial artifact instead of inventing totals', async () => {
    await withRepo(async (repo) => {
      const selection = selectPriceAnchoringPairs(repo.samples)
      const client = anchoringClient(0.004)
      const artifact = await runPriceAnchoringProbe({
        samples: repo.samples,
        selection,
        variants: ['baseline', 'price-stripped', 'price-instructed'],
        model: GEMINI,
        client,
        costLimitUsd: 0.05,
        // One worker makes "before the 11th call" exact rather than "somewhere
        // after the 10th completion" (the real runner uses VERIFIER_CONCURRENCY).
        concurrency: 1,
      })
      // The gate measures the first 10 calls, then refuses the 11th.
      expect(client.calls).toBe(10)
      expect(artifact.complete).toBe(false)
      expect(artifact.stopReason).toMatch(/spend gate tripped/)
      expect(artifact.variants).toHaveLength(1)
      expect(artifact.variants[0]!.completed).toBe(false)
      expect(artifact.variants[0]!.records).toHaveLength(10)
      expect(artifact.spend.measuredUsd).toBeCloseTo(0.04, 10)
      // Partial evidence is still parseable and its note names what is missing.
      expect(() => parsePriceAnchoringProbe(artifact, 'artifact')).not.toThrow()
      const note = renderPriceAnchoringNote(artifact)
      expect(note).toContain('## Incomplete probe')
      expect(note).toContain('`price-stripped` was not measured at all.')
      expect(note).not.toContain('Price anchoring confirmed')
    })
  })
})

describe('projection, parse and note', () => {
  it('projects from the committed baseline run and parses its own artifact', async () => {
    await withRepo(async (repo) => {
      const baselineRun = verifierRunFixture({
        samples: repo.samples,
        arm: 'production-gemini',
        costPerCall: 0.002,
      })
      writeVerifierRun(repo.root, baselineRun)
      const selection = selectPriceAnchoringPairs(repo.samples)
      const projection = projectProbeCost(selection, 3, [baselineRun])
      expect(projection.known).toBe(true)
      expect(projection.measuredPairs).toBe(59)
      expect(projection.totalUsd).toBeCloseTo(59 * 0.002 * 3, 10)

      const artifact = await runPriceAnchoringProbe({
        samples: repo.samples,
        selection,
        variants: ['baseline', 'price-stripped', 'price-instructed'],
        model: GEMINI,
        client: anchoringClient(),
        costLimitUsd: 1,
      })
      expect(() => parsePriceAnchoringProbe(artifact, 'artifact')).not.toThrow()
      const parsed = parsePriceAnchoringProbe(artifact, 'artifact')
      expect(parsed.variants).toHaveLength(3)
      // A hand-edited total is refused: the records are the source of truth.
      const tampered = JSON.parse(JSON.stringify(artifact)) as Record<string, unknown>
      const variants = tampered.variants as Array<Record<string, unknown>>
      const totals = variants[0]!.totals as Record<string, unknown>
      totals.yes = 999
      expect(() => parsePriceAnchoringProbe(tampered, 'artifact')).toThrow(
        /do not match its records/
      )
    })
  })

  it('treats a corrupt committed artifact as corruption, not as absent', async () => {
    await withRepo(async (repo) => {
      expect(loadPriceAnchoringProbe(repo.root)).toBeNull()
      const file = priceAnchoringProbeFile(repo.root)
      mkdirSync(path.dirname(file), { recursive: true })
      writeFileSync(file, '{not json')
      expect(() => loadPriceAnchoringProbe(repo.root)).toThrow()
    })
  })

  it('renders a note with the per-arm table, the flips and the conclusion', async () => {
    await withRepo(async (repo) => {
      const selection = selectPriceAnchoringPairs(repo.samples)
      const artifact = await runPriceAnchoringProbe({
        samples: repo.samples,
        selection,
        variants: ['baseline', 'price-stripped', 'price-instructed'],
        model: GEMINI,
        client: anchoringClient(),
        costLimitUsd: 1,
      })
      const note = renderPriceAnchoringNote(artifact)
      expect(note).toContain('# Price-anchoring probe')
      expect(note).toContain(
        '| Variant | Gapped YES / 11 | Identity YES / 28 | Equal-price YES / 20 |'
      )
      expect(note).toContain('| `baseline` | 0 | 0 | 20 |')
      expect(note).toContain('| `price-stripped` | 11 | 28 | 20 |')
      expect(note).toContain('Price anchoring confirmed')
      expect(note).toContain('price_ratio')
      expect(probeFlips(artifact, 'baseline', 'price-stripped')).toHaveLength(39)
    })
  })
})

describe('probe CLI', () => {
  it('dry-runs without a key, a call or a file, and prints the plan and projection', async () => {
    await withRepo(async (repo) => {
      const baselineRun = verifierRunFixture({
        samples: repo.samples,
        arm: 'production-gemini',
        costPerCall: 0.002,
      })
      writeVerifierRun(repo.root, baselineRun)
      const output = io()
      const code = await runCli(
        ['probe', '--task', 'verifier', '--dry-run'],
        deps(repo.root, output, { chatClient: forbiddenClient() })
      )
      const text = output.out.join('\n')
      expect(code).toBe(0)
      expect(text).toContain('plan: verifier price-anchoring probe')
      expect(text).toContain('probe 59 (11 gapped + 28 identity + 20 equal-price)')
      expect(text).toContain('calls: 177 = 59 pair(s) × 3 variant(s)')
      expect(text).toContain('projected: $0.3540')
      expect(text).toContain('cap $0.05')
      expect(text).toContain('dry run: no network, no key read, nothing written.')
      expect(existsSync(path.join(repo.root, 'benchmarks/verifier/probes'))).toBe(false)
    })
  })

  it('refuses a pre-run projection above the cap without spending a call', async () => {
    await withRepo(async (repo) => {
      writeVerifierRun(
        repo.root,
        verifierRunFixture({ samples: repo.samples, arm: 'production-gemini', costPerCall: 0.002 })
      )
      const output = io()
      const code = await runCli(
        ['probe', '--task', 'verifier', '--budget-usd', '0.05'],
        deps(repo.root, output, { chatClient: forbiddenClient() })
      )
      expect(code).toBe(1)
      expect(output.err.join('\n')).toMatch(/pre-run projection.*above the \$0\.05 cap/)
      expect(existsSync(path.join(repo.root, 'benchmarks/verifier/probes'))).toBe(false)
    })
  })

  it('keeps a partial artifact when the gate stops the run mid-way, and exits 1', async () => {
    await withRepo(async (repo) => {
      // No committed run: the pre-run projection is unknown, so the in-run gate
      // is what stops the probe. The partial artifact must still be written.
      const out = path.join(repo.root, 'probe-out')
      const output = io()
      const code = await runCli(
        ['probe', '--task', 'verifier', '--budget-usd', '0.05', '--out', out],
        deps(repo.root, output, { chatClient: anchoringClient(0.004) })
      )
      expect(code).toBe(1)
      const jsonPath = path.join(out, PROBE_FILE)
      expect(existsSync(jsonPath)).toBe(true)
      const artifact = JSON.parse(readFileSync(jsonPath, 'utf8')) as Record<string, unknown>
      expect(artifact.complete).toBe(false)
      expect(String(artifact.stopReason)).toMatch(/spend gate tripped/)
      expect(output.err.join('\n')).toMatch(/probe incomplete/)
      const note = readFileSync(path.join(out, NOTE_FILE), 'utf8')
      expect(note).toContain('## Incomplete probe')
    })
  })

  it('writes the artifact and note, then refuses to overwrite without --force', async () => {
    await withRepo(async (repo) => {
      const out = path.join(repo.root, 'probe-out')
      const first = io()
      const code = await runCli(
        ['probe', '--task', 'verifier', '--budget-usd', '1', '--out', out],
        deps(repo.root, first, { chatClient: anchoringClient() })
      )
      expect(code).toBe(0)
      const jsonPath = path.join(out, PROBE_FILE)
      const notePath = path.join(out, NOTE_FILE)
      expect(existsSync(jsonPath)).toBe(true)
      expect(existsSync(notePath)).toBe(true)
      const artifact = JSON.parse(readFileSync(jsonPath, 'utf8')) as Record<string, unknown>
      expect((artifact.spend as Record<string, unknown>).calls).toBe(177)
      expect(readFileSync(notePath, 'utf8')).toContain('Price anchoring confirmed')
      expect(first.out.join('\n')).toContain('arm baseline: gapped 0/11 YES')

      const second = io()
      const refused = await runCli(
        ['probe', '--task', 'verifier', '--budget-usd', '1', '--out', out],
        deps(repo.root, second, { chatClient: forbiddenClient() })
      )
      expect(refused).toBe(1)
      expect(second.err.join('\n')).toMatch(/refusing to overwrite .*--force/)

      const forced = io()
      const forcedCode = await runCli(
        ['probe', '--task', 'verifier', '--budget-usd', '1', '--out', out, '--force'],
        deps(repo.root, forced, { chatClient: anchoringClient() })
      )
      expect(forcedCode).toBe(0)
    })
  })

  it('lists the committed variant probe in status without touching the report probes', async () => {
    await withRepo(async (repo) => {
      const out = path.join(repo.root, 'probe-out')
      await runCli(
        ['probe', '--task', 'verifier', '--budget-usd', '1', '--out', out],
        deps(repo.root, io(), { chatClient: anchoringClient() })
      )
      // Copy the artifact into the committed probes dir so status sees it.
      const dir = path.join(repo.root, 'benchmarks/verifier/probes')
      mkdirSync(dir, { recursive: true })
      copyFileSync(path.join(out, PROBE_FILE), path.join(dir, PROBE_FILE))
      const output = io()
      expect(await runCli(['status'], deps(repo.root, output))).toBe(0)
      expect(output.out.join('\n')).toContain('1 committed probe(s): 0 question-shape, 1 variant')
    })
  })

  it('parses only the verifier task and only known variants', async () => {
    const output = io()
    const repo = probeRepo()
    try {
      const wrongTask = await runCli(
        ['probe', '--task', 'decision'],
        deps(repo.root, output, { chatClient: forbiddenClient() })
      )
      expect(wrongTask).toBe(2)
      expect(output.err.join('\n')).toMatch(/probe --task must be "verifier"/)
      const wrongVariant = await runCli(
        ['probe', '--task', 'verifier', '--variant', 'nope'],
        deps(repo.root, io(), { chatClient: forbiddenClient() })
      )
      expect(wrongVariant).toBe(2)
    } finally {
      repo.cleanup()
    }
  })
})

describe('committed price-anchoring artifact (issue #80)', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')
  const artifact = loadPriceAnchoringProbe(repoRoot)
  const samples = loadVerifierSamples(repoRoot)

  it('is complete, one attempt per pair, and stays under its cap', () => {
    expect(artifact).not.toBeNull()
    const probe = artifact!
    expect(probe.complete).toBe(true)
    expect(probe.stopReason).toBeNull()
    expect(probe.spend.calls).toBe(177)
    expect(probe.spend.limitUsd).toBe(0.17)
    expect(probe.spend.measuredUsd).toBeLessThan(0.17)
    expect(probe.selection.counts).toEqual({
      gappedControl: 11,
      identityPair: 28,
      equalPriceControl: 20,
      total: 59,
    })
    expect(probe.samples.manifestHash).toBe(samples.manifestHash)
    expect(probe.variants.map((variant) => variant.records.length)).toEqual([59, 59, 59])
  })

  it('shipped v2 prompt equals the measured price-instructed arm, byte for byte', () => {
    const probe = artifact!
    // Fitmee Beras Porang: the #79 identity disagreement, prices 3.3x apart.
    const row = samples.pairs.find((pair) => pair.id === 'p330')!
    const baseline = probe.variants
      .find((variant) => variant.variant === 'baseline')!
      .records.find((record) => record.id === 'p330')!
    const instructed = probe.variants
      .find((variant) => variant.variant === 'price-instructed')!
      .records.find((record) => record.id === 'p330')!
    expect(baseline.prompt).toBe(variantPrompt(row.pair, 'baseline'))
    expect(baseline.prompt).toContain('Rp 62,700')
    expect(baseline.prompt).toContain('Rp 206,100')
    expect(instructed.prompt).toBe(
      buildVerifyPrompt({
        storeA: row.pair.itemStore,
        nameA: row.pair.itemName,
        unitA: row.pair.itemUnit,
        priceA: row.pair.itemPrice,
        storeB: row.pair.entryStore,
        nameB: row.pair.entryName,
        unitB: row.pair.entryUnit,
        priceB: row.pair.entryPrice,
      })
    )
  })

  it('records the measured arm numbers and no equal-price regression', () => {
    const probe = artifact!
    const arm = (name: string) => probe.variants.find((variant) => variant.variant === name)!
    expect(arm('baseline').totals.groups['gapped-control']).toMatchObject({ yes: 7, no: 4 })
    expect(arm('price-stripped').totals.groups['gapped-control']).toMatchObject({ yes: 11, no: 0 })
    expect(arm('price-instructed').totals.groups['gapped-control']).toMatchObject({
      yes: 11,
      no: 0,
    })
    for (const name of ['baseline', 'price-stripped', 'price-instructed']) {
      expect(arm(name).totals.groups['equal-price-control']).toMatchObject({ yes: 20, no: 0 })
    }
    // The instruction leaves identity verdicts alone; stripping flips two.
    expect(arm('baseline').totals.groups['identity-pair'].yes).toBe(1)
    expect(arm('price-instructed').totals.groups['identity-pair'].yes).toBe(1)
    expect(arm('price-stripped').totals.groups['identity-pair'].yes).toBe(3)
    expect(
      probeFlips(probe, 'baseline', 'price-stripped')
        .map((flip) => flip.id)
        .sort()
    ).toEqual(['p206', 'p228', 'p286', 'p327', 'p329', 'p330'])
    expect(
      probeFlips(probe, 'baseline', 'price-instructed')
        .map((flip) => flip.id)
        .sort()
    ).toEqual(['p206', 'p286', 'p327', 'p329'])
  })

  it('refuses a hand-edited prompt, prompts hash or selection, not just a hand-edited total', () => {
    const probe = artifact!
    // A changed prompt whose recorded promptHash no longer matches it.
    const editedPrompt = JSON.parse(JSON.stringify(probe))
    editedPrompt.variants[0].records[0].prompt = `${editedPrompt.variants[0].records[0].prompt} `
    expect(() => parsePriceAnchoringProbe(editedPrompt, 'artifact')).toThrow(/prompt hash/)

    // A selection whose ids no longer hash to the recorded selection hash.
    const editedSelection = JSON.parse(JSON.stringify(probe))
    editedSelection.selection.ids['gapped-control'] = editedSelection.selection.ids[
      'gapped-control'
    ].slice(0, 10)
    expect(() => parsePriceAnchoringProbe(editedSelection, 'artifact')).toThrow(/selection/)

    // A record moved into another arm's group.
    const movedRecord = JSON.parse(JSON.stringify(probe))
    const gapped = movedRecord.variants[0].records.find(
      (record: { group: string }) => record.group === 'gapped-control'
    )
    gapped.group = 'identity-pair'
    expect(() => parsePriceAnchoringProbe(movedRecord, 'artifact')).toThrow(/committed selection/)
  })

  it('does not call anchoring confirmed when an arm still splits a gapped control', () => {
    const probe = artifact!
    // p271 is a gapped control the baseline answered YES: flip it to NO in the
    // instructed arm and keep the totals consistent. Every baseline NO still
    // flips, so the old rule called this "confirmed" even though the arm now
    // splits an identical pair the baseline matched.
    const tampered = JSON.parse(JSON.stringify(probe))
    const instructed = tampered.variants.find(
      (variant: { variant: string }) => variant.variant === 'price-instructed'
    )
    const record = instructed.records.find((entry: { id: string }) => entry.id === 'p271')
    record.verdict = 'no'
    record.rawResponse = 'NO'
    instructed.totals = priceProbeTotals(instructed.records)
    const conclusion = probeConclusion(tampered)
    expect(conclusion?.headline ?? '').not.toContain('confirmed')
  })

  it('commits the note as the renderer generates it (never hand-edited)', () => {
    const probe = artifact!
    const note = readFileSync(priceAnchoringNoteFile(repoRoot), 'utf8')
    expect(note).toBe(renderPriceAnchoringNote(probe))
    expect(note).toContain('Price anchoring confirmed')
    expect(note).toContain('| `price-instructed` | 11 | 1 | 20 |')
  })
})
