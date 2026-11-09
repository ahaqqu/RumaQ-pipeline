// The decision report as Markdown: one pure `DecisionReport -> string`
// renderer, split from the maths/assembly so neither module grows past a
// screenful of concerns. Every value here is already computed and tested in
// decision-report.ts; this file only formats it (no network, no clock, no env)
// and is byte-stable for the same inputs.

import {
  CALIBRATION_TOLERANCE,
  CONFIDENCE_FLOOR,
  type DecisionArmSummary,
  type DecisionPairSummary,
  type DecisionReport,
} from './decision-report.js'

/* ------------------------------------------------------------------------- */
/* Markdown rendering                                                         */
/* ------------------------------------------------------------------------- */

function formatUsd(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—'
  if (value === 0) return '$0'
  const magnitude = Math.abs(value)
  if (magnitude < 0.001) return `$${value.toFixed(6)}`
  if (magnitude < 1) return `$${value.toFixed(4)}`
  return `$${value.toFixed(2)}`
}

function pct(value: number | null): string {
  return value === null ? '—' : `${value.toFixed(1)}%`
}

function ms(value: number | null): string {
  return value === null ? '—' : `${Math.round(value)} ms`
}

function confidence(value: number | null): string {
  return value === null ? '—' : value.toFixed(3)
}

function table(headers: readonly string[], rows: readonly (readonly string[])[]): string {
  const head = `| ${headers.join(' | ')} |`
  const rule = `| ${headers.map(() => '---').join(' | ')} |`
  const body = rows.map((row) => `| ${row.join(' | ')} |`)
  return [head, rule, ...body].join('\n')
}

/** A short, stable column label: the model id without the provider prefix. */
export function shortLabel(model: string): string {
  return model.replace(/^~/, '').split('/').pop() ?? model
}

function accuracyCell(arm: DecisionArmSummary): string {
  if (arm.accuracyPct === null || arm.accuracyInterval === null) return '—'
  return (
    `${arm.accuracyPct.toFixed(1)}% (${arm.goldCorrect}/${arm.goldAnswered}; ` +
    `95% CI ${arm.accuracyInterval.lowPct.toFixed(1)}–${arm.accuracyInterval.highPct.toFixed(1)}%)`
  )
}

function agreementCell(pair: DecisionPairSummary): string {
  if (pair.bothAnswered === 0) return '—'
  return `${pair.agree}/${pair.bothAnswered} (${pair.agreementPct!.toFixed(1)}%)`
}

function confidentCell(pair: DecisionPairSummary): string {
  if (pair.confidentBoth === 0) return '—'
  return `${pair.confidentAgree}/${pair.confidentBoth} (${pair.confidentAgreementPct!.toFixed(1)}%)`
}

/** Render the report markdown. No clock, no locale, fixed decimals. */
export function renderDecisionReport(report: DecisionReport): string {
  const lines: string[] = []
  const labels = new Map(report.arms.map((arm) => [arm.modelSlug, shortLabel(arm.model)]))
  const nameOf = (slug: string): string => labels.get(slug) ?? slug

  lines.push('# Decision benchmark report')
  lines.push('')
  lines.push(
    'Generated offline from the committed samples (`benchmarks/decisions/samples/`) and run ' +
      'files (`benchmarks/decisions/runs/`) — never hand-edited. The request is the production ' +
      'categorization prompt (`kategoriQuestion()`), one HTTP attempt per name, no retries.'
  )
  lines.push('')
  lines.push(
    `- Samples **v${report.samples.version}** — **${report.samples.names}** drawn names ` +
      `(seed \`${report.samples.seed}\`) + **${report.samples.goldItems}** hand-labelled gold ` +
      `items (${report.samples.goldExcluded} excluded: v0.2 taxonomy ambiguity, kept unscored).`
  )
  lines.push(
    `- Taxonomy **${report.samples.taxonomyVersion}** (\`${report.samples.taxonomyHash}\`), one ` +
      `choice over the ${report.samples.buckets} sealed buckets.`
  )
  if (report.supersededRuns > 0 && report.measuredRuns > 0) {
    lines.push(
      `- Runs: **${report.runs}** — **${report.measuredRuns} measured at ` +
        `v${report.samples.version}** (${report.measuredCalls} calls, ` +
        `**${formatUsd(report.measuredCostUsd)}**) + **${report.supersededRuns} superseded** ` +
        `(${report.totalCalls - report.measuredCalls} calls, ` +
        `${formatUsd(report.totalCostUsd - report.measuredCostUsd)} history). Spend is ` +
        "the provider's `usage.cost`."
    )
  } else if (report.supersededRuns > 0) {
    // Every committed row predates the seal and nothing was measured at it:
    // never print the history's spend as if it were this sample's result.
    lines.push(
      `- Runs: **${report.runs}** superseded (${report.totalCalls} calls, ` +
        `**${formatUsd(report.totalCostUsd)}** history, \`usage.cost\`); ` +
        `**0 measured at v${report.samples.version}**.`
    )
  } else {
    lines.push(
      `- Runs: **${report.runs}**, calls: **${report.totalCalls}**, measured spend: ` +
        `**${formatUsd(report.totalCostUsd)}** (\`usage.cost\`).`
    )
  }
  for (const note of report.samples.notes) {
    lines.push(`- **Seal note:** ${note}`)
  }
  for (const item of report.samples.relabelled) {
    lines.push(
      `- **Gold re-label:** \`${item.name}\` now expects \`${item.expected}\` ` +
        `(previously \`${item.previousExpected}\`), recorded in \`samples/gold.json\`.`
    )
  }
  lines.push('')

  const supersededArms = report.arms.filter((arm) => arm.superseded)
  // The measured generation drives every comparison. Only when none exists (a
  // checkout between a samples bump and the re-run) does the report fall back to
  // the superseded rows and say so.
  const measuredArms = report.arms.filter((arm) => !arm.superseded)
  // Without a run at the committed seal, compare the newest measured generation
  // on its own (the report has already chosen it); mixing generations would
  // score a prompt change as a model disagreement.
  const focusArms =
    measuredArms.length > 0
      ? measuredArms
      : report.arms.filter((arm) => arm.samplesVersion === report.focusSamplesVersion)
  if (measuredArms.length === 0 && supersededArms.length > 0) {
    // The state between a re-seal and a re-run. Say it in one place, plainly,
    // before any table can be mistaken for a current result.
    lines.push(
      `> **Unmeasured by decision.** No run exists at samples ` +
        `**v${report.samples.version}** (taxonomy **${report.samples.taxonomyVersion}**): the ` +
        're-seal was committed without re-measuring the arms. The rows below are frozen ' +
        'measurements at the previous seal — printed as history, not as a result for the ' +
        'committed prompt. A re-seal does not measure anything by itself, and this report does ' +
        'not imply that it did.'
    )
    lines.push('')
  }
  if (supersededArms.length > 0) {
    const allSuperseded = supersededArms.length === report.arms.length
    lines.push(
      `> **Superseded evidence.** ${allSuperseded ? 'All' : `${supersededArms.length} of`} ` +
        `${report.runs} committed run(s) were produced at an earlier samples seal (` +
        supersededArms
          .map(
            (arm) =>
              `\`${arm.model}\` — samples v${arm.samplesVersion}, taxonomy ${arm.taxonomyVersion}`
          )
          .join('; ') +
        `), while the committed samples are **v${report.samples.version}** (taxonomy ` +
        `**${report.samples.taxonomyVersion}**). Their rows are printed from the ` +
        '**measurement frozen in each run header** (`goldMeasured`, pinned to `goldSha256`); the ' +
        'v1 rows were backfilled from their own records against the v1 gold file when the pin was ' +
        'introduced, and the report never re-scores them against the committed gold — not even ' +
        'after a later re-seal changes the gold bytes. ' +
        (allSuperseded
          ? `No run at v${report.samples.version} exists, so the selection below is the ` +
            'mechanical rule applied to the old evidence: history, not a current result.'
          : `Rows marked superseded are history; only the v${report.samples.version} rows describe ` +
            'the committed sample.')
    )
    lines.push('')
    if (allSuperseded && report.focusSamplesVersion !== report.samples.version) {
      const older = [
        ...new Set(
          supersededArms
            .map((arm) => arm.samplesVersion)
            .filter((version) => version !== report.focusSamplesVersion)
        ),
      ].sort((left, right) => left - right)
      lines.push(
        `Agreement, calibration and selection below compare the ` +
          `**v${report.focusSamplesVersion}** generation only — the newest committed ` +
          'measurement. ' +
          (older.length > 0
            ? `The ${older.map((version) => `v${version}`).join(', ')} rows ran an earlier ` +
              'prompt and draw; pairing them would score the taxonomy edit as a model ' +
              'disagreement.'
            : '')
      )
      lines.push('')
    }
  }

  lines.push('## Probe evidence')
  lines.push('')
  if (report.probes.length === 0) {
    lines.push('No probe records are committed in the sample manifest.')
  } else {
    lines.push(
      'The decisions endpoint accepts only decider endpoints; these were the probe attempts, ' +
        'recorded in `samples/version.json` so the rejections are evidence, not folklore.'
    )
    lines.push('')
    lines.push(
      table(
        ['Model', 'HTTP', 'Accepted', 'Resolved id', 'Provider message'],
        report.probes.map((probe) => [
          `\`${probe.model}\``,
          String(probe.status),
          probe.accepted ? 'yes' : 'no',
          probe.resolvedModel ? `\`${probe.resolvedModel}\`` : '—',
          probe.error ?? '—',
        ])
      )
    )
  }
  lines.push('')

  lines.push('## Arms')
  lines.push('')
  if (report.arms.length === 0) {
    lines.push('No decision runs committed yet.')
    lines.push('')
    return `${lines.join('\n')}\n`
  }
  lines.push(
    table(
      [
        'Model',
        'Run file',
        'Samples',
        'Taxonomy',
        'Draw overlap',
        'Baseline',
        'Resolved id',
        'Calls ok',
        'Coverage',
        'Gold accuracy',
        'Cost / 1,000',
        'p50',
        'p95',
      ],
      report.arms.map((arm) => [
        `\`${arm.model}\``,
        `\`${arm.runFile}\``,
        arm.superseded ? `v${arm.samplesVersion} (superseded)` : `v${arm.samplesVersion}`,
        arm.superseded ? `${arm.taxonomyVersion} (superseded)` : arm.taxonomyVersion,
        `${arm.sampleOverlap}/${arm.sampleNames}`,
        arm.baseline ? 'yes' : '—',
        arm.resolvedModels.length > 0
          ? arm.resolvedModels.map((id) => `\`${id}\``).join(', ')
          : '—',
        `${arm.answered}/${arm.calls}`,
        pct(arm.coveragePct),
        accuracyCell(arm),
        formatUsd(arm.costPerThousandUsd),
        ms(arm.p50LatencyMs),
        ms(arm.p95LatencyMs),
      ])
    )
  )
  lines.push('')
  if (supersededArms.length > 0) {
    lines.push(
      '`Draw overlap` is how many of the run’s answered sample names are also in the committed ' +
        `v${report.samples.version} draw. A taxonomy edit can move names between the draw's strata, ` +
        'so a superseded run may cover a slightly different 500 names; coverage and agreement ' +
        'describe the draw it actually called.'
    )
    lines.push('')
    lines.push(
      '**Superseded provenance.** ' +
        supersededArms
          .map(
            (arm) =>
              `\`${arm.runFile}\` pinned gold \`${arm.goldSha256 ?? 'unpinned'}\` ` +
              (arm.goldPinnedToCommitted
                ? '(the committed gold bytes)'
                : '(different bytes from the committed gold)')
          )
          .join('; ') +
        '. A superseded row prints the accuracy frozen at measurement time, never a re-score ' +
        'against a later gold file. The gold pin is why: a later re-seal can move `gold.json` ' +
        'bytes — a re-quoted rationale, or a deliberate re-label listed above — and an old row ' +
        'keeps the measurement it actually made.'
    )
    lines.push('')
  }
  const unpriced = report.arms.reduce((sum, arm) => sum + arm.costMissing, 0)
  if (unpriced > 0) {
    lines.push(
      `**Unpriced calls:** ${unpriced} answered call(s) returned no \`usage.cost\`; means and ` +
        'cost per 1,000 exclude them rather than guessing.'
    )
    lines.push('')
  }
  const routed = report.arms.filter((arm) => arm.providers.length > 1)
  if (routed.length > 0) {
    lines.push(
      '**Provider routing:** ' +
        routed
          .map(
            (arm) =>
              `\`${arm.model}\` (samples v${arm.samplesVersion}) was answered by ` +
              arm.providers.map((route) => `${route.provider} (${route.answered})`).join(', ')
          )
          .join('; ') +
        '. Cost and latency are a blend of those routes; the run header can name only one ' +
        'provider, so the split is printed here.'
    )
    lines.push('')
  }
  lines.push(
    'Gold accuracy is `correct / answered gold items`, with a 95% Wilson binomial interval; ' +
      'p50/p95 cover answered calls only. A failed call is never scored as wrong and never enters ' +
      'the latency sample, so read Coverage beside accuracy: an arm that skips its hard items ' +
      'cannot earn credit for them. ' +
      `${report.arms[0]!.goldItems} gold items make the interval wide: read overlapping intervals ` +
      'as "not separated by this sample", not as a tie on quality.'
  )
  lines.push('')

  lines.push('## Selection')
  lines.push('')
  if (report.arms.length > 0 && supersededArms.length === report.arms.length) {
    lines.push(
      '**This recommendation rests on superseded evidence.** Every committed run predates the ' +
        `committed samples (v${report.samples.version} / taxonomy ${report.samples.taxonomyVersion}); ` +
        'the rule below is applied to the committed numbers exactly as it was before, but re-run ' +
        `the arms at v${report.samples.version} before treating the pick as current.`
    )
    lines.push('')
  } else if (supersededArms.length > 0) {
    lines.push(
      `**Selection uses the ${measuredArms.length} v${report.samples.version} measurement(s) only.** ` +
        'Superseded rows are history: their accuracy is the value measured under their own gold pin ' +
        'and prompt, so they are printed beside the current arms and never ranked.'
    )
    lines.push('')
  }
  const selection = report.selection
  if (selection.recommended === null) {
    lines.push(selection.reason)
  } else {
    lines.push(`**Recommendation: \`${selection.recommended.model}\`.** ${selection.reason}`)
    if (selection.cheapest) {
      // With no run at the committed seal, every arm is history: label the
      // numbers as committed evidence, never as this sample's measurement.
      const historyOnly = report.measuredRuns === 0
      lines.push('')
      lines.push(
        `${historyOnly ? 'Cheapest committed arm (history)' : 'Cheapest measured arm'}: ` +
          `\`${selection.cheapest.model}\` at ` +
          `${formatUsd(selection.cheapest.costPerThousandUsd)} per 1,000 decisions` +
          (selection.bestAccuracy
            ? historyOnly
              ? `; best committed gold accuracy (history): \`${selection.bestAccuracy.model}\`.`
              : `; best measured gold accuracy: \`${selection.bestAccuracy.model}\`.`
            : '.')
      )
    }
    if (
      report.productionDefault !== null &&
      selection.recommended.model !== report.productionDefault
    ) {
      lines.push('')
      lines.push(
        `**Production default:** \`${report.productionDefault}\` stays the default. This report ` +
          "supplies evidence for the owner's call; it does not switch the default by itself."
      )
    }
  }
  lines.push('')
  lines.push(
    'The rule is mechanical: the recommended arm is the cheapest among the arms whose 95% gold ' +
      'accuracy interval overlaps the best arm\'s. That is "if quality is similar, choose the ' +
      'cheaper" made explicit. If no other arm overlaps, the best-accuracy arm is the pick; an ' +
      'arm that did not answer every gold item is never eligible (its accuracy would be measured ' +
      'over the answers it chose to give).'
  )
  lines.push('')

  lines.push('## Agreement matrix (raw)')
  lines.push('')
  const rawRows = focusArms.map((rowArm) => [
    shortLabel(rowArm.model),
    ...focusArms.map((columnArm) => {
      if (rowArm.modelSlug === columnArm.modelSlug) return '—'
      const pair = report.pairs.find(
        (candidate) =>
          (candidate.left === rowArm.modelSlug && candidate.right === columnArm.modelSlug) ||
          (candidate.left === columnArm.modelSlug && candidate.right === rowArm.modelSlug)
      )
      return pair ? agreementCell(pair) : '—'
    }),
  ])
  lines.push(table(['Arm', ...focusArms.map((arm) => shortLabel(arm.model))], rawRows))
  lines.push('')
  lines.push(
    `Cells are \`agree/both (percent)\` over the ${report.samples.names}-name draw, matched by ` +
      'source entry id. A failed call or a missing answer is not a disagreement: it leaves the ' +
      'denominator.'
  )
  lines.push('')

  lines.push(`## Agreement matrix (both confidence ≥ ${CONFIDENCE_FLOOR.toFixed(2)})`)
  lines.push('')
  const confidentRows = focusArms.map((rowArm) => [
    shortLabel(rowArm.model),
    ...focusArms.map((columnArm) => {
      if (rowArm.modelSlug === columnArm.modelSlug) return '—'
      const pair = report.pairs.find(
        (candidate) =>
          (candidate.left === rowArm.modelSlug && candidate.right === columnArm.modelSlug) ||
          (candidate.left === columnArm.modelSlug && candidate.right === rowArm.modelSlug)
      )
      return pair ? confidentCell(pair) : '—'
    }),
  ])
  lines.push(table(['Arm', ...focusArms.map((arm) => shortLabel(arm.model))], confidentRows))
  lines.push('')
  lines.push(
    'The confident view only counts rows where BOTH arms answered at or above the floor — a ' +
      'low-confidence abstention is not a disagreement worth scoring.'
  )
  lines.push('')

  lines.push('## Gold misses')
  lines.push('')
  lines.push(
    'The absolute anchor is only useful if its misses are visible. These are the hand-labelled ' +
      'items an arm got wrong, most confident first. A single confident miss on a taxonomy edge ' +
      'is a real failure mode even when the headline accuracy is high.'
  )
  lines.push('')
  const withMisses = focusArms.filter((arm) => arm.goldMisses.length > 0)
  if (withMisses.length === 0 && focusArms.every((arm) => !arm.goldPinnedToCommitted)) {
    lines.push(
      'Per-item misses are not reprinted for these rows: each was measured against a gold file ' +
        'whose bytes are not the committed ones, so scoring its answers against the committed ' +
        'labels would silently rewrite history. The frozen accuracy above is the measurement; the ' +
        'committed labels (one re-labelled at v0.4) are not applied retroactively.'
    )
    lines.push('')
  } else if (withMisses.length === 0) {
    lines.push('No arm missed a gold item.')
    lines.push('')
  }
  for (const arm of withMisses) {
    lines.push(`### ${shortLabel(arm.model)} — ${arm.goldMisses.length} miss(es)`)
    lines.push('')
    lines.push(
      table(
        ['Name', 'Expected', 'Answered', 'Confidence', 'Taxonomy rationale'],
        arm.goldMisses.map((miss) => [
          miss.name.replace(/\|/g, '\\|'),
          miss.expected,
          miss.answered,
          confidence(miss.confidence),
          miss.rationale.replace(/\|/g, '\\|'),
        ])
      )
    )
    lines.push('')
  }

  lines.push('## Is confidence calibrated?')
  lines.push('')
  lines.push(
    'Calibration is measured on the gold answers only (accuracy is known there). `ECE` is the ' +
      `count-weighted gap between stated confidence and observed accuracy; ≤ ${CALIBRATION_TOLERANCE.toFixed(2)} ` +
      'is reported as calibrated. A well-ranked but over-confident model can be useful and still ' +
      'fail this check — the point is to know which it is.'
  )
  lines.push('')
  if (focusArms.every((arm) => arm.calibration.items === 0 && !arm.goldPinnedToCommitted)) {
    lines.push(
      'Calibration is not measurable for these rows: it needs per-answer correctness, and their ' +
        'gold pins are not the committed gold bytes. The report will not re-score them against ' +
        'later labels, so there is no per-answer data to bucket here — the frozen accuracy above ' +
        'is the evidence, not a reconstructed calibration.'
    )
    lines.push('')
  }
  for (const arm of focusArms) {
    lines.push(`### ${shortLabel(arm.model)} — ${arm.model}`)
    lines.push('')
    lines.push(
      table(
        ['Confidence', 'Answers', 'Correct', 'Accuracy', 'Mean stated'],
        arm.calibration.buckets.map((bucket) => [
          bucket.label,
          String(bucket.count),
          String(bucket.correct),
          pct(bucket.accuracyPct),
          confidence(bucket.meanConfidence),
        ])
      )
    )
    lines.push('')
    if (arm.calibration.ece === null) {
      lines.push('No answered gold items: calibration is not measurable.')
    } else {
      lines.push(
        `ECE **${arm.calibration.ece.toFixed(3)}** over ${arm.calibration.items} gold answer(s) — ` +
          `**${arm.calibration.calibrated ? 'confidence is calibrated' : 'confidence is not calibrated'}** ` +
          `at the ${CALIBRATION_TOLERANCE.toFixed(2)} tolerance.`
      )
    }
    lines.push('')
  }

  lines.push('## Where the arms disagree')
  lines.push('')
  if (report.pairs.length === 0) {
    lines.push('A single arm has no pair to disagree with.')
    lines.push('')
  }
  for (const pair of report.pairs) {
    lines.push(
      `### ${nameOf(pair.left)} ↔ ${nameOf(pair.right)} — ` +
        `${pair.disagreements.length}/${pair.bothAnswered} rows`
    )
    lines.push('')
    if (pair.disagreements.length === 0) {
      lines.push('No disagreements on the draw.')
      lines.push('')
      continue
    }
    lines.push(
      table(
        ['Name', nameOf(pair.left), nameOf(pair.right)],
        pair.disagreements.map((row) => [
          row.name.replace(/\|/g, '\\|'),
          `${row.leftChoice} (${confidence(row.leftConfidence)})`,
          `${row.rightChoice} (${confidence(row.rightConfidence)})`,
        ])
      )
    )
    lines.push('')
    lines.push(
      'Sorted by the lower of the two confidences, descending: the top rows are where both arms ' +
        'were sure and still split.'
    )
    lines.push('')
  }

  lines.push('## How to read this')
  lines.push('')
  lines.push(
    '- **Accuracy is gold-set accuracy.** The 500-name draw measures agreement, not truth; the ' +
      'hand-labelled gold items are the only absolute anchor. Their rationales quote the ' +
      'taxonomy. The `excluded` entries are the names the v0.2 taxonomy text could not decide: ' +
      'v0.3 resolves four of them, but they stay unscored. The 60 ids and `expected` labels are ' +
      'unchanged since v1; the `gold.json` bytes moved at the v2 re-seal (one rationale re-quoted), ' +
      'so each run pins the gold file it was measured against and archived accuracy is printed ' +
      'frozen instead of re-scored.'
  )
  lines.push(
    '- **Cost is measured.** `usage.cost` from the provider, per answered call, × 1,000; a run ' +
      'that failed calls shows it in coverage, not in a lower price.'
  )
  lines.push(
    '- **One attempt per call.** A 429, a 5xx or a timeout is a failed row, never retried. Re-run ' +
      'that model later if the failure rate is material.'
  )
  lines.push(
    '- **Superseded runs are kept, not deleted.** An earlier samples generation lives under ' +
      '`superseded/v<n>/` as read-only history: the report reads it, prints its own draw overlap, ' +
      'and never uses it for selection or agreement (its sample manifest is committed at ' +
      '`superseded/v<n>/samples/version.json`). `runs/` stays the active append-only store at one ' +
      'samples generation.'
  )
  lines.push(
    '- **Adding a model is two commands:** `./scripts/bench.sh run --task decision --model <id>` ' +
      'then `./scripts/bench.sh report --task decision`. The flow never rewrites an existing run.'
  )
  return `${lines.join('\n')}\n`
}
