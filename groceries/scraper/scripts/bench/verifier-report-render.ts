// Render the verifier-shadow report to Markdown. Pure: the same report model
// always renders the same bytes, so `bench.sh report --task verifier` is
// reproducible and the committed report.md is derived evidence, never a hand
// edit.
//
// The framing is part of the evidence: the document opens with the hard caveat
// (agreement between models, not accuracy — unless a committed owner-label file
// lets it score accuracy on the labelled identity set), prints the zero-label
// counts it loaded, and names every disagreement and every accuracy miss. A
// recommendation is printed with the reasoning that produced it, not as a bare
// verdict, and a labelled decision carries its revisit triggers.

import {
  accuracyInterval,
  accuracyRate,
  percent as pct,
  VERIFIER_PROBE_PROMPT_VERSION,
  type VerifierAccuracy,
  type VerifierAccuracyMiss,
} from './verifier-accuracy.js'
import type {
  VerifierAgreement,
  VerifierArmSummary,
  VerifierDisagreement,
  VerifierReport,
} from './verifier-report.js'
import type { VerifierQuestionShapeProbe } from './verifier-samples.js'

function money(value: number, digits = 4): string {
  return `$${value.toFixed(digits)}`
}

function perThousand(value: number | null): string {
  return value === null ? '—' : money(value, 4)
}

/** `96.4% (82.3–99.4%)` — the rate with its 95% Wilson interval, never alone. */
function rateCell(agreement: VerifierAgreement): string {
  const interval = agreement.interval
  if (agreement.rate === null || interval === null) return '—'
  return (
    `${pct(agreement.rate)} (${(interval.low * 100).toFixed(1)}–` +
    `${(interval.high * 100).toFixed(1)}%)`
  )
}

/**
 * The sample-size caveat, derived from the report's own counts. A 27/28 rate
 * printed alone reads as a precise number; the identity set is the only
 * signal-bearing set here, and it is the smallest one.
 */
function sampleSizeNote(identity: VerifierAgreement): string {
  const interval = identity.interval
  if (identity.rate === null || interval === null) {
    return (
      '**Sample size:** no identity pair is comparable, so there is no ' +
      'identity-agreement rate to qualify.'
    )
  }
  const low = (interval.low * 100).toFixed(1)
  const high = (interval.high * 100).toFixed(1)
  const pairs = `${identity.total} pair${identity.total === 1 ? '' : 's'}`
  return (
    `**Sample size.** The identity set is ${pairs}. ` +
    `${identity.agreed}/${identity.comparable} has a 95% Wilson interval of ${low}–${high}%, so ` +
    'read the rate as "no large disagreement on this sample", not as a precise probability. ' +
    'The self-pair controls are larger but trivial by construction; a pooled headline would ' +
    'describe the controls, not the identity question.'
  )
}

function ms(value: number | null): string {
  return value === null ? '—' : `${Math.round(value)} ms`
}

function idr(value: number): string {
  // Group digits by three with the Indonesian '.' separator without relying on
  // a locale database, so the report is identical on every machine.
  return `Rp ${String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, '.')}`
}

function pairCell(row: VerifierDisagreement): string {
  const unit = (value: string | null): string => (value === null ? 'unit not captured' : value)
  return (
    `${row.itemName} (${idr(row.itemPrice)}, ${unit(row.itemUnit)}) — ${row.itemStore} ↔ ` +
    `${row.entryName} (${idr(row.entryPrice)}, ${unit(row.entryUnit)}) — ${row.entryStore}`
  )
}

function cell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\s+/g, ' ').trim()
}

function countsCell(counts: { yes: number; no: number; unresolved: number }): string {
  return `${counts.yes} / ${counts.no} / ${counts.unresolved}`
}

function reasonsToMarkdown(reasons: readonly string[]): string {
  return reasons.map((reason) => `- ${reason}`).join('\n')
}

function verdictCell(value: string): string {
  return value === 'unresolved' ? '_unresolved_' : value
}

function missTable(rows: ReadonlyArray<{ arm: string; miss: VerifierAccuracyMiss }>): string {
  const header = ['Arm', 'Pair', 'Set', 'Label', 'Answered', 'Owner note']
  const rule = ['---', '---', '---', '---', '---', '---']
  const body = rows.map(({ arm, miss }) => {
    const pair =
      `${miss.pairId} · ${miss.itemName} (${idr(miss.itemPrice)}) — ${miss.itemStore} ↔ ` +
      `${miss.entryName} (${idr(miss.entryPrice)}) — ${miss.entryStore}`
    return [
      `\`${arm}\``,
      pair,
      miss.selfPair ? 'self-pair control' : 'identity',
      miss.expected,
      miss.answer,
      miss.note ?? '—',
    ]
      .map(cell)
      .join(' | ')
  })
  return [
    `| ${header.join(' | ')} |`,
    `| ${rule.join(' | ')} |`,
    ...body.map((row) => `| ${row} |`),
  ].join('\n')
}

/**
 * The labelled accuracy block. It prints every number the decision rests on —
 * the two arms' per-set scores, the misses, and the probe row — and names the
 * prompt version behind each score: the committed run's version, the shipped
 * prompt's version, and the #80 probe's historical v2 instruction variant. All
 * three are read from the report model, never assumed.
 */
function accuracySection(report: VerifierReport, accuracy: VerifierAccuracy): string {
  const { samples, productionPrompt } = report
  const lines: string[] = ['## Accuracy', '']
  const labelled = accuracy.labels.same + accuracy.labels.different
  const pinKind =
    accuracy.labels.samplePin === `sha256:${samples.pairsHash}`
      ? 'pairs'
      : accuracy.labels.samplePin === `sha256:${samples.manifestHash}`
        ? 'manifest'
        : 'sample'
  lines.push(
    `The owner labelled all ${labelled} frozen identity pairs ` +
      `(${accuracy.labels.different} \`different\`, ${accuracy.labels.same} \`same\`) in ` +
      `\`${accuracy.labels.file}\` (${accuracy.labels.decidedBy}, ${accuracy.labels.decidedAt}), ` +
      `pinned to the ${pinKind} \`${accuracy.labels.samplePin}\`. A label answers the same ` +
      "question the arms were asked: `same` means the arm's `yes` is correct and its `no` is " +
      'wrong; `different` means the reverse. Self-pair controls carry the same product key on both ' +
      'sides, so their label is `same` by construction; they are still scored, because the ' +
      "production prompt's price anchoring shows up there as wrong `no`s."
  )
  lines.push('')
  if (accuracy.labels.notes !== null) {
    lines.push(`Owner's label note: ${cell(accuracy.labels.notes)}`)
    lines.push('')
  }
  lines.push('| Arm | Prompt | Identity | Self-pair controls | All labelled pairs | Unresolved |')
  lines.push('| --- | --- | --- | --- | --- | --- |')
  for (const arm of accuracy.arms) {
    lines.push(
      `| \`${arm.arm}\` | v${arm.prompt.version} | ${accuracyRate(arm.identity)} | ` +
        `${accuracyRate(arm.self)} | ${accuracyRate(arm.all)} | ${arm.all.unresolved} |`
    )
  }
  lines.push('')
  lines.push(
    '`Correct/Scored` counts pairs the arm answered yes/no. A failed call or an unparseable ' +
      '(`unresolved`) reply is `Unresolved` — no answer, never scored as wrong, so a broken batch ' +
      'cannot move an accuracy rate. The percentage is **correctness**, not agreement.'
  )
  lines.push('')

  const incumbent = accuracy.arms.find((arm) => arm.arm === 'production-gemini')
  const challenger = accuracy.arms.find((arm) => arm.arm === 'decider')
  const sameDenominator =
    incumbent !== undefined &&
    challenger !== undefined &&
    incumbent.identity.scored === challenger.identity.scored
  const staleRun = incumbent !== undefined && incumbent.prompt.version !== productionPrompt.version
  if (
    incumbent !== undefined &&
    challenger !== undefined &&
    incumbent.identity.interval !== null &&
    challenger.identity.interval !== null
  ) {
    lines.push(
      '**The identity rates are not a ranking.** ' +
        (sameDenominator
          ? `The identity set is ${incumbent.identity.scored} pairs: `
          : `The arms answered different identity denominators (${incumbent.identity.scored} vs ` +
            `${challenger.identity.scored}), so even the point rates are not like-for-like: `) +
        `${accuracyRate(incumbent.identity)} has a 95% Wilson interval of ` +
        `${accuracyInterval(incumbent.identity)} and ${accuracyRate(challenger.identity)} one of ` +
        `${accuracyInterval(challenger.identity)}.` +
        (staleRun
          ? ' The totals differ on the self-pair controls, where the committed arm is prompt ' +
            `v${incumbent.prompt.version}.`
          : '') +
        ' A one-pair difference does not rank the arms.'
    )
    lines.push('')
  }

  if (incumbent !== undefined) {
    lines.push(
      `**The committed \`production-gemini\` run is prompt v${incumbent.prompt.version}** ` +
        `(\`${incumbent.prompt.hash}\`); production ships prompt v${productionPrompt.version} ` +
        `(\`${productionPrompt.hash}\`)` +
        (staleRun
          ? '. The committed run predates the prompt it is meant to represent; the #80 probe ' +
            'measured the instruction that became the shipped prompt.'
          : '. The run and the shipped prompt record the same version.')
    )
    lines.push('')
  }

  if (accuracy.probe !== null) {
    const probe = accuracy.probe
    const probeIds = new Set(probe.ids)
    const probeMissIds = new Set(probe.misses.map((miss) => miss.pairId))
    const coveredRunMisses =
      incumbent === undefined ? [] : incumbent.misses.filter((miss) => probeIds.has(miss.pairId))
    const fixedMisses = coveredRunMisses.filter((miss) => !probeMissIds.has(miss.pairId))
    const fixedOnSelection =
      probe.all.unresolved === 0 &&
      coveredRunMisses.length > 0 &&
      fixedMisses.length === coveredRunMisses.length
    lines.push(
      `The #80 probe measured the v${VERIFIER_PROBE_PROMPT_VERSION} price-instruction variant, ` +
        'not a shadow run: its `price-instructed` variant is ' +
        (productionPrompt.version === VERIFIER_PROBE_PROMPT_VERSION
          ? `byte-identical to the shipped v${VERIFIER_PROBE_PROMPT_VERSION} template`
          : `the v${VERIFIER_PROBE_PROMPT_VERSION} instruction template (production now ships ` +
            `v${productionPrompt.version})`) +
        ' and is scored against the same labels here.'
    )
    lines.push('')
    lines.push('| Arm | Prompt | Identity | Self-pair controls | All labelled pairs | Unresolved |')
    lines.push('| --- | --- | --- | --- | --- | --- |')
    lines.push(
      `| \`production-gemini\` | **v${VERIFIER_PROBE_PROMPT_VERSION}** (\`price-instructed\`, ` +
        `#80 probe) | ${accuracyRate(probe.identity)} | ${accuracyRate(probe.self)} | ` +
        `${accuracyRate(probe.all)} | ${probe.all.unresolved} |`
    )
    lines.push('')
    lines.push(
      `Probe \`${probe.file}\`, measured ${probe.probedAt} against \`${probe.model}\`` +
        (probe.resolvedModel === null ? '' : ` (resolved \`${probe.resolvedModel}\`)`) +
        `: ${probe.all.total} of the ${samples.pairs} frozen pairs (all ${probe.identity.total} ` +
        `identity pairs + ${probe.self.total} controls). It is a subset, so its row is not a ` +
        'full-arm rate.' +
        (fixedOnSelection
          ? ` It re-ran ${coveredRunMisses.length} of the committed run's ` +
            `${coveredRunMisses.length === 1 ? 'miss' : 'misses'} and answered every one correctly` +
            `; the other ${samples.pairs - probe.all.total} frozen pairs were not re-measured, so ` +
            (staleRun
              ? 'this is a subset fix, not a full-arm total.'
              : 'this is run-to-run variance on the same prompt version, not a version fix.')
          : probe.all.unresolved > 0
            ? ` ${probe.all.unresolved} of its selected pairs have no answered verdict, so it does ` +
              'not support an "every miss fixed" claim.'
            : '')
    )
    lines.push('')
  } else {
    lines.push(
      `No complete #80 probe is committed, so prompt v${productionPrompt.version} has no ` +
        'accuracy measurement in this report.'
    )
    lines.push('')
  }

  const misses = [
    ...accuracy.arms.flatMap((arm) => arm.misses.map((miss) => ({ arm: arm.arm, miss }))),
    ...(accuracy.probe === null
      ? []
      : accuracy.probe.misses.map((miss) => ({
          arm: `production-gemini (v${VERIFIER_PROBE_PROMPT_VERSION} probe)`,
          miss,
        }))),
  ]
  lines.push(`### Misses (${misses.length})`)
  lines.push('')
  if (misses.length === 0) {
    lines.push('No arm answered a labelled pair incorrectly.')
    lines.push('')
  } else {
    lines.push(missTable(misses))
    lines.push('')
    lines.push(
      'A miss is a yes/no answer against the label; unresolved pairs are not listed. The self-pair ' +
        'misses are the ' +
        (incumbent === undefined ? 'measured arm' : `v${incumbent.prompt.version}`) +
        ' price-anchoring signal (identical names, units and product keys; only the price ' +
        'differs), not identity disagreements.'
    )
    lines.push('')
  }
  return `${lines.join('\n').trimEnd()}\n`
}

function armTable(arms: readonly VerifierArmSummary[]): string {
  const header =
    '| Arm | Model | Prompt | Run file | Resolved id | Calls ok | Yes | No | Unresolved | ' +
    'Identity yes/no/unresolved | Self-pair yes/no/unresolved | Cost / 1,000 | p50 | p95 |'
  const rule =
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |'
  const rows = arms.map((arm) =>
    [
      `\`${arm.arm}\``,
      `\`${arm.model}\``,
      `v${arm.prompt.version}`,
      `\`${arm.file}\``,
      arm.resolvedModel === null ? '—' : `\`${arm.resolvedModel}\``,
      `${arm.answered}/${arm.calls}`,
      String(arm.verdicts.yes),
      String(arm.verdicts.no),
      String(arm.verdicts.unresolved),
      countsCell(arm.identity),
      countsCell(arm.self),
      perThousand(arm.costPer1000Pairs),
      ms(arm.p50),
      ms(arm.p95),
    ]
      .map(cell)
      .join(' | ')
  )
  return [header, rule, ...rows.map((row) => `| ${row} |`)].join('\n')
}

function crossTabTable(agreement: VerifierAgreement, arms: readonly VerifierArmSummary[]): string {
  const [first, second] = arms
  if (first === undefined || second === undefined) return ''
  const matrix = agreement.matrix
  return [
    `Cross-tab over the comparable identity pairs (rows: \`${first.arm}\`, columns: \`${second.arm}\`):`,
    '',
    `| | \`${second.arm}\` yes | \`${second.arm}\` no |`,
    '| --- | --- | --- |',
    `| \`${first.arm}\` yes | ${matrix.yesYes} | ${matrix.yesNo} |`,
    `| \`${first.arm}\` no | ${matrix.noYes} | ${matrix.noNo} |`,
    '',
    'The diagonal is agreement; the off-diagonal cells are the disagreement set. Numbers are ' +
      'counts of pairs, not rates.',
  ].join('\n')
}

function agreementTable(agreement: VerifierReport['agreement']): string {
  const rows = [agreement.identity, agreement.self, agreement.all].map((set) => {
    const label =
      set.set === 'identity'
        ? 'Identity pairs'
        : set.set === 'self'
          ? 'Self-pair controls'
          : 'All frozen pairs'
    return `| ${label} | ${set.total} | ${set.comparable} | ${set.agreed} | ${rateCell(set)} | ${set.missing} |`
  })
  return [
    '| Set | Pairs | Comparable | Agree | Rate (95% Wilson interval) | Missing |',
    '| --- | --- | --- | --- | --- | --- |',
    ...rows,
  ].join('\n')
}

function disagreementTable(
  rows: readonly VerifierDisagreement[],
  arms: readonly VerifierArmSummary[]
): string {
  const armNames = arms.map((arm) => arm.arm)
  const header = ['#', 'Pair (item ↔ entry)', 'Set', 'Reason', 'Method', ...armNames]
  const rule = ['---', '---', '---', '---', '---', ...armNames.map(() => '---')]
  const body = rows.map((row, index) => {
    const set = row.selfPair ? 'self-pair control' : 'identity'
    const verdicts = armNames.map((armName) => {
      const match = row.verdicts.find((entry) => entry.arm === armName)
      const failure = row.failed.find((entry) => entry.arm === armName)
      if (match) return verdictCell(match.verdict)
      return failure ? `failed (${failure.failure ?? 'error'})` : '—'
    })
    return [String(index + 1), pairCell(row), set, row.reason, row.matchMethod, ...verdicts]
      .map(cell)
      .join(' | ')
  })
  return [
    `| ${header.join(' | ')} |`,
    `| ${rule.join(' | ')} |`,
    ...body.map((row) => `| ${row} |`),
  ].join('\n')
}

function probesSection(
  probes: readonly VerifierQuestionShapeProbe[],
  question: VerifierReport['question']
): string {
  if (probes.length === 0) return ''
  const lines: string[] = ['## Question-shape probe', '']
  for (const probe of probes) {
    lines.push(
      `Live probe \`${probe.kind}\` on ${probe.probedAt} against \`${probe.model}\`` +
        (probe.resolvedModel === null ? '' : ` (resolved \`${probe.resolvedModel}\`)`) +
        ` — ${probe.calls} call(s), measured cost ${money(probe.costUsd, 6)}.`
    )
    lines.push('')
    lines.push('| Question type sent | HTTP | Accepted | Provider message |')
    lines.push('| --- | --- | --- | --- |')
    for (const attempt of probe.attempts) {
      lines.push(
        `| \`${attempt.questionType}\` | ${attempt.httpStatus} | ${attempt.accepted ? 'yes' : 'no'} | ` +
          `${cell(attempt.error ?? '—')} |`
      )
    }
    lines.push('')
    const accepted = probe.attempts.filter((attempt) => attempt.accepted)
    if (accepted.length > 0) {
      lines.push(
        'The decisions API accepts `choice` for one-of-two questions; `single_choice` is not a ' +
          'valid discriminator value (the error names the accepted set). The decider arm therefore ' +
          'sends `choice` with exactly the two criteria below — a single-choice question in the ' +
          "wire's own vocabulary."
      )
      lines.push('')
    }
  }
  if (question !== null) {
    lines.push(
      `The two criteria the committed decider run was measured against (\`${question.id}\`, ` +
        `\`${question.hash}\`, recorded in the run header):`
    )
    lines.push('')
    lines.push('| Slug | Criterion |')
    lines.push('| --- | --- |')
    for (const [slug, criterion] of Object.entries(question.criteria)) {
      lines.push(`| \`${slug}\` | ${cell(criterion)} |`)
    }
    lines.push('')
  }
  return `${lines.join('\n').trimEnd()}\n`
}

/** Render the whole report. Deterministic: data in, bytes out. */
export function renderVerifierReport(report: VerifierReport): string {
  const { samples, arms, agreement, recommendation, labels, accuracy } = report
  const measured = arms.length > 0
  const spend = arms.reduce((sum, arm) => sum + arm.cost, 0)
  const identityCount = report.identityDisagreements.length
  const selfCount = report.selfDisagreements.length
  const geminiArm = arms.find((arm) => arm.arm === 'production-gemini')
  const lines: string[] = []

  lines.push('# Verifier shadow report')
  lines.push('')
  lines.push(
    'Generated offline from the frozen sample (`benchmarks/verifier/samples/`) and the committed ' +
      'run files (`benchmarks/verifier/runs/`) — never hand-edited. Two arms answer the same ' +
      'question over the same pairs: the production verifier prompt on `google/gemini-3.8-flash` ' +
      '(the production code path) and `perplexity/pplx-decider-v1.2` through the decisions API.'
  )
  lines.push('')
  lines.push(
    `- Samples **v${samples.version}** — **${samples.pairs}** frozen pending pairs, ` +
      `manifest \`sha256:${samples.manifestHash}\`, pairs \`sha256:${samples.pairsHash}\`, ` +
      `created \`${samples.created}\`, from \`${samples.sourceTable}\` (status \`pending\`, ` +
      `snapshot ${samples.snapshotDate}).`
  )
  lines.push(
    `- Frozen set: **${samples.identityPairs}** identity pairs (item key ≠ entry key) + ` +
      `**${samples.selfPairs}** self-pair controls (the queue's taxonomy flags, issue #373). ` +
      `By reason: ${Object.entries(samples.byReason)
        .map(([reason, count]) => `${reason} ${count}`)
        .join(', ')}. By match method: ${Object.entries(samples.byMatchMethod)
        .map(([method, count]) => `${method} ${count}`)
        .join(', ')}.`
  )
  lines.push(
    accuracy === null
      ? `- **Labels: ${labels.decidedRows} decided rows.** \`match_review_items\` holds ` +
          `${samples.pairs} pending / ${labels.decidedRows} decided; \`review_ai_verdicts\` holds ` +
          `${labels.aiVerdictRows} model-produced row(s), which are not labels either.`
      : `- **Labels: ${accuracy.labels.same + accuracy.labels.different} owner labels** in ` +
          `\`${accuracy.labels.file}\` (${accuracy.labels.different} different, ` +
          `${accuracy.labels.same} same; ${accuracy.labels.decidedBy}, ` +
          `${accuracy.labels.decidedAt}), one per frozen identity pair. \`match_review_items\` ` +
          `still holds ${samples.pairs} pending / ${labels.decidedRows} decided rows and ` +
          `\`review_ai_verdicts\` ${labels.aiVerdictRows} model-produced row(s): the file labels ` +
          'are human decisions, not DB-resolved rows.'
  )
  lines.push(
    measured
      ? `- Runs: **${arms.length}** committed, each exactly once; measured spend ` +
          `**${money(spend, 4)}** from the providers' \`usage.cost\`.`
      : '- Runs: **none committed** — the arms have not been measured at this sample.'
  )
  lines.push('')
  lines.push(
    accuracy === null
      ? '> **Agreement, not accuracy.** There are zero resolved pairs to serve as ground truth, so ' +
          'this report measures where the two models AGREE, not which one is right. A pair both arms ' +
          'call "yes" can still be a wrong cross-store link; a pair they split on is an unknown. The ' +
          'disagreement list below is the batch a human should adjudicate first — adjudicating it ' +
          'creates the first labels this task has ever had.'
      : `> **Accuracy on the labelled identity set; agreement elsewhere.** All ` +
          `${accuracy.labels.same + accuracy.labels.different} identity pairs now have an owner ` +
          'label, so the arms are scored right/wrong on the identity question, with the self-pair ' +
          'controls scored `same` by construction. The zero-DB-label caveat still holds: ' +
          `\`match_review_items\` has ${labels.decidedRows} decided rows, so these labels come from ` +
          'the committed label file, not the database. ' +
          (geminiArm === undefined
            ? `Production ships prompt v${report.productionPrompt.version}.`
            : geminiArm.prompt.version === report.productionPrompt.version
              ? `The committed \`production-gemini\` run records the shipped prompt ` +
                `v${report.productionPrompt.version}.`
              : accuracy.probe !== null &&
                  report.productionPrompt.version === VERIFIER_PROBE_PROMPT_VERSION
                ? `The committed \`production-gemini\` run is prompt ` +
                  `v${geminiArm.prompt.version}; the shipped prompt ` +
                  `v${report.productionPrompt.version} was measured by the #80 probe.`
                : accuracy.probe !== null
                  ? `The committed \`production-gemini\` run is prompt ` +
                    `v${geminiArm.prompt.version}; the shipped prompt ` +
                    `v${report.productionPrompt.version} has no committed measurement, and the ` +
                    `#80 probe measured the historical v${VERIFIER_PROBE_PROMPT_VERSION}.`
                  : `The committed \`production-gemini\` run is prompt ` +
                    `v${geminiArm.prompt.version}; no complete #80 probe measures the shipped ` +
                    `v${report.productionPrompt.version}.`)
  )
  lines.push('')

  if (!measured) {
    lines.push('## Arms')
    lines.push('')
    lines.push('No verifier run is committed. Run both arms at the committed sample version:')
    lines.push('')
    lines.push('```bash')
    lines.push(
      './scripts/bench.sh run --task verifier --arm production-gemini ' +
        '--model google/gemini-3.8-flash'
    )
    lines.push(
      './scripts/bench.sh run --task verifier --arm decider --model perplexity/pplx-decider-v1.2'
    )
    lines.push('./scripts/bench.sh report --task verifier')
    lines.push('```')
    lines.push('')
  } else {
    lines.push('## Arms')
    lines.push('')
    lines.push(armTable(arms))
    lines.push('')
    lines.push(
      '`Identity`/`Self-pair` split the frozen set by the manifest rule (same product key on both ' +
        'sides = a classification control, not a pair-identity question). Cost is the measured ' +
        '`usage.cost` divided by answered pairs, so a failed call never makes an arm look cheaper. ' +
        'p50/p95 cover answered calls only.'
    )
    lines.push('')

    lines.push('## Agreement')
    lines.push('')
    lines.push(agreementTable(agreement))
    lines.push('')
    lines.push(
      '`Comparable` means at least two arms gave a yes/no verdict on the pair; a pair with a ' +
        'failed call, an unparseable (`unresolved`) reply, or a store with fewer than two ' +
        'committed arms is a missing observation (`Missing`), never a disagreement and never an ' +
        'agreement. `Rate` is `Agree / Comparable` and says nothing about correctness; the ' +
        'bracketed range is its 95% Wilson interval.'
    )
    if (labels.unresolvedPairs > 0) {
      lines.push('')
      lines.push(
        `${labels.unresolvedPairs} pair(s) returned a paid reply with no parseable verdict and are ` +
          'excluded from every rate above.'
      )
    }
    lines.push('')
    lines.push(sampleSizeNote(agreement.identity))
    lines.push('')
    if (arms.length === 2) {
      lines.push(crossTabTable(agreement.identity, arms))
      lines.push('')
    }

    if (accuracy !== null) {
      lines.push(accuracySection(report, accuracy))
    }

    lines.push(`## Disagreements (${identityCount} identity · ${selfCount} self-pair control)`)
    lines.push('')
    if (report.disagreements.length === 0) {
      lines.push('No pair has two different answered verdicts.')
      lines.push('')
    } else {
      if (identityCount > 0) {
        lines.push('### Identity pairs — the shadow result')
        lines.push('')
        lines.push(disagreementTable(report.identityDisagreements, arms))
        lines.push('')
      } else {
        lines.push('### Identity pairs — the shadow result')
        lines.push('')
        lines.push(
          accuracy === null
            ? 'No identity pair disagrees. That is an agreement result, not an accuracy result: with ' +
                'zero labels it cannot distinguish "both right" from "both wrong".'
            : 'No identity pair disagrees. Both arms gave the same answer on every comparable ' +
                'identity pair; the accuracy section shows whether that answer matches the owner ' +
                'label.'
        )
        lines.push('')
      }
      if (selfCount > 0) {
        lines.push('### Self-pair controls — a price-anchoring signal, not a verdict')
        lines.push('')
        lines.push(
          'These rows carry the SAME product key (and the same name) on both sides, so the answer ' +
            'is "same" by construction; production flags them because the category answer was ' +
            'uncertain, not because the pair is ambiguous. A split here means the arm that says ' +
            '"different" is reacting to the store names or the prices the production prompt ' +
            'includes, since the decider question carries neither.'
        )
        lines.push('')
        lines.push(disagreementTable(report.selfDisagreements, arms))
        lines.push('')
        const chatArms = new Set<string>(
          arms.filter((arm) => arm.transport === 'chat').map((arm) => arm.arm)
        )
        const splitsWithChatNo = report.selfDisagreements.filter((row) =>
          row.verdicts.some((entry) => entry.verdict === 'no' && chatArms.has(entry.arm))
        ).length
        const noOnlyFromChat = report.selfDisagreements.every((row) =>
          row.verdicts
            .filter((entry) => entry.verdict === 'no')
            .every((entry) => chatArms.has(entry.arm))
        )
        if (chatArms.size === 1 && splitsWithChatNo > 0 && noOnlyFromChat) {
          const chatArm = [...chatArms][0]
          lines.push(
            `In all ${splitsWithChatNo} split(s) the "no" comes from \`${chatArm}\` — the only arm ` +
              'whose prompt includes prices and stores. The names, units and product keys are ' +
              'identical, so the price is the only differing input. Read these as a ' +
              'price-anchoring signal in the production prompt, not as identity disagreements.'
          )
          lines.push('')
        }
      }
    }

    lines.push('## Cost and latency')
    lines.push('')
    lines.push(
      '| Arm | Measured cost | Cost / 1,000 pairs | Cost / 1,000 identity pairs | p50 | p95 | max |'
    )
    lines.push('| --- | --- | --- | --- | --- | --- | --- |')
    for (const arm of arms) {
      lines.push(
        `| \`${arm.arm}\` | ${money(arm.cost, 4)} | ${perThousand(arm.costPer1000Pairs)} | ` +
          `${perThousand(arm.costPer1000Identity)} | ${ms(arm.p50)} | ${ms(arm.p95)} | ` +
          `${ms(arm.max)} |`
      )
    }
    lines.push('')
    if (arms.some((arm) => arm.costMissing > 0)) {
      lines.push(
        'An arm with unpriced answered calls is not estimated: `costMissing` is printed per arm in ' +
          'the run file and the cost columns cover only measured calls.'
      )
      lines.push('')
    }

    lines.push('## Recommendation')
    lines.push('')
    lines.push(`**${recommendation.headline}**`)
    lines.push('')
    lines.push(reasonsToMarkdown(recommendation.reasons))
    lines.push('')

    if (recommendation.revisitTriggers.length > 0) {
      lines.push('### Revisit triggers')
      lines.push('')
      lines.push(reasonsToMarkdown(recommendation.revisitTriggers))
      lines.push('')
    }

    if (accuracy === null) {
      lines.push('## What would settle the disagreement set')
      lines.push('')
      const batch = identityCount > 0 ? identityCount : samples.identityPairs
      const where =
        identityCount > 0
          ? `the ${identityCount} identity pair(s) in the table above`
          : `the ${samples.identityPairs} identity pair(s) in the frozen sample`
      lines.push(
        `The first label batch is ${where}. Each needs one human verdict — same product or not — ` +
          'with the brochure evidence the review card already links. At an assumed 1–2 minutes per ' +
          'pair that is ' +
          `${Math.ceil(batch * 1)}–${Math.ceil(batch * 2)} minutes of human review and **$0.00 of ` +
          'model spend**: a label is a human decision, not a call.'
      )
      lines.push('')
      const per1000 = arms.reduce((sum, arm) => sum + (arm.costPer1000Pairs ?? 0), 0)
      lines.push(
        'Once those pairs are labelled, both arms can be scored for ACCURACY on that batch — the ' +
          'first real benchmark this task has had — and the report can then say whether a switch ' +
          'changes right/wrong outcomes, not just agreement. A wider accuracy claim needs a labelled ' +
          'sample larger than the disagreement set; at the measured cost a 1,000-pair labelled ' +
          `sample would cost ${money(per1000, 4)} per full two-arm re-run.`
      )
      lines.push('')
    }
  }

  const probes = probesSection(report.probes, report.question)
  if (probes !== '') {
    lines.push(probes)
  }

  lines.push('## Frozen sample')
  lines.push('')
  lines.push(
    `Read-only from D1 \`${samples.sourceTable}\`; every row in ` +
      `\`benchmarks/verifier/samples/pairs.json\` is the contract pair verbatim plus the review ` +
      `columns. The query is the snapshot's provenance and is recorded in ` +
      '`samples/version.json` too:'
  )
  lines.push('')
  lines.push('```sql')
  lines.push(samples.sourceQuery)
  lines.push('```')
  lines.push('')
  lines.push(
    'The pairs file is frozen by SHA-256; every run verifies the committed pairs before the ' +
      'first paid call, and the report refuses a run whose sample manifest or pair split differs.'
  )
  lines.push('')

  return `${lines.join('\n').trimEnd()}\n`
}
