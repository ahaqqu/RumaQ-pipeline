// Render the verifier-shadow report to Markdown. Pure: the same report model
// always renders the same bytes, so `bench.sh report --task verifier` is
// reproducible and the committed report.md is derived evidence, never a hand
// edit.
//
// The framing is part of the evidence: the document opens with the hard caveat
// (agreement between models, not accuracy), prints the zero-label counts it
// loaded, and names every disagreement. A recommendation is printed with the
// reasoning that produced it, not as a bare verdict.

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

function pct(rate: number | null): string {
  return rate === null ? '—' : `${(rate * 100).toFixed(1)}%`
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

function armTable(arms: readonly VerifierArmSummary[]): string {
  const header =
    '| Arm | Model | Run file | Resolved id | Calls ok | Yes | No | Unresolved | ' +
    'Identity yes/no/unresolved | Self-pair yes/no/unresolved | Cost / 1,000 | p50 | p95 |'
  const rule = '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |'
  const rows = arms.map((arm) =>
    [
      `\`${arm.arm}\``,
      `\`${arm.model}\``,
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
  const { samples, arms, agreement, recommendation, labels } = report
  const measured = arms.length > 0
  const spend = arms.reduce((sum, arm) => sum + arm.cost, 0)
  const identityCount = report.identityDisagreements.length
  const selfCount = report.selfDisagreements.length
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
      `manifest \`sha256:${samples.manifestHash}\`, created \`${samples.created}\`, from ` +
      `\`${samples.sourceTable}\` (status \`pending\`, snapshot ${samples.snapshotDate}).`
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
    `- **Labels: ${labels.decidedRows} decided rows.** \`match_review_items\` holds ` +
      `${samples.pairs} pending / ${labels.decidedRows} decided; \`review_ai_verdicts\` holds ` +
      `${labels.aiVerdictRows} model-produced row(s), which are not labels either.`
  )
  lines.push(
    measured
      ? `- Runs: **${arms.length}** committed, each exactly once; measured spend ` +
          `**${money(spend, 4)}** from the providers' \`usage.cost\`.`
      : '- Runs: **none committed** — the arms have not been measured at this sample.'
  )
  lines.push('')
  lines.push(
    '> **Agreement, not accuracy.** There are zero resolved pairs to serve as ground truth, so ' +
      'this report measures where the two models AGREE, not which one is right. A pair both arms ' +
      'call "yes" can still be a wrong cross-store link; a pair they split on is an unknown. The ' +
      'disagreement list below is the batch a human should adjudicate first — adjudicating it ' +
      'creates the first labels this task has ever had.'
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
          'No identity pair disagrees. That is an agreement result, not an accuracy result: with ' +
            'zero labels it cannot distinguish "both right" from "both wrong".'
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
