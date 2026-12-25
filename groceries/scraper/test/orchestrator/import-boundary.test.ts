// Static architecture / import-boundary guard for Phase 5 orchestrator:
// Proves zero transitive imports of ocr/, match/, categorize/classify.ts,
// categorize/research.ts, categorize/rules.ts, v1 publish/, pipeline.ts,
// preflight.ts, config.ts, util/openrouter.ts, or OPEN_ROUTER_KEY from src/orchestrator/**.
// Also proves run-publish.ts has zero imports of ai/, enrichment/, or GEMINI_API_KEY.

import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vite-plus/test'

const SRC_ROOT = fileURLToPath(new URL('../../src', import.meta.url))
const ORCHESTRATOR_ROOT = path.join(SRC_ROOT, 'orchestrator')

const FORBIDDEN_PREFIXES = ['ocr/', 'match/', 'publish/']
const FORBIDDEN_FILES = [
  'categorize/classify.ts',
  'categorize/research.ts',
  'categorize/rules.ts',
  'pipeline.ts',
  'preflight.ts',
  'config.ts',
  'util/openrouter.ts',
]

const IMPORT_SPECIFIER_RE =
  /(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g

function collectTsFiles(dir: string): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) {
      out.push(...collectTsFiles(full))
    } else if (name.endsWith('.ts') && !name.endsWith('.test.ts')) {
      out.push(full)
    }
  }
  return out.sort()
}

function resolveRelativeImport(fromFile: string, specifier: string): string | null {
  if (!specifier.startsWith('.')) return null
  const dir = path.dirname(fromFile)
  const rawTarget = path.resolve(dir, specifier)
  const candidates = [
    rawTarget.replace(/\.js$/, '.ts'),
    rawTarget,
    `${rawTarget}.ts`,
    path.join(rawTarget, 'index.ts'),
  ]
  for (const candidate of candidates) {
    try {
      if (statSync(candidate).isFile()) return candidate
    } catch {
      // try next candidate
    }
  }
  return null
}

function extractRelativeImports(filePath: string): string[] {
  const source = readFileSync(filePath, 'utf8')
  const imports: string[] = []
  let match: RegExpExecArray | null
  IMPORT_SPECIFIER_RE.lastIndex = 0
  while ((match = IMPORT_SPECIFIER_RE.exec(source)) !== null) {
    const spec = match[1] ?? match[2]
    if (!spec) continue
    const resolved = resolveRelativeImport(filePath, spec)
    if (resolved) imports.push(resolved)
  }
  return imports
}

function walkTransitiveDeps(entryFiles: readonly string[]): string[] {
  const visited = new Set<string>()
  const queue = [...entryFiles]
  while (queue.length > 0) {
    const current = queue.shift()!
    if (visited.has(current)) continue
    visited.add(current)
    for (const dep of extractRelativeImports(current)) {
      if (!visited.has(dep)) queue.push(dep)
    }
  }
  return [...visited].sort()
}

describe('orchestrator import boundary (zero legacy ocr/match/categorize-classify/publish)', () => {
  it('has zero transitive imports into forbidden legacy modules from src/orchestrator/**', () => {
    const files = collectTsFiles(ORCHESTRATOR_ROOT)
    expect(files.length).toBeGreaterThanOrEqual(3)

    const allDeps = walkTransitiveDeps(files)
    const violations: string[] = []

    for (const dep of allDeps) {
      const rel = path.relative(SRC_ROOT, dep).replaceAll('\\', '/')
      if (
        FORBIDDEN_PREFIXES.some((prefix) => rel.startsWith(prefix)) ||
        FORBIDDEN_FILES.includes(rel)
      ) {
        violations.push(rel)
      }
      if (rel.startsWith('orchestrator/')) {
        const content = readFileSync(dep, 'utf8')
        if (content.includes('OPEN_ROUTER_KEY')) {
          violations.push(`${rel}: references OPEN_ROUTER_KEY`)
        }
      }
    }

    expect(violations).toEqual([])
  })

  it('run-publish.ts has zero transitive imports of ai/, enrichment/, categorize/, or GEMINI_API_KEY', () => {
    const publishFile = path.join(ORCHESTRATOR_ROOT, 'run-publish.ts')
    const allDeps = walkTransitiveDeps([publishFile])
    const violations: string[] = []

    for (const dep of allDeps) {
      const rel = path.relative(SRC_ROOT, dep).replaceAll('\\', '/')
      if (
        rel.startsWith('ai/') ||
        rel.startsWith('enrichment/') ||
        rel.startsWith('categorize/') ||
        FORBIDDEN_PREFIXES.some((prefix) => rel.startsWith(prefix)) ||
        FORBIDDEN_FILES.includes(rel)
      ) {
        violations.push(rel)
      }
      const content = readFileSync(dep, 'utf8')
      if (content.includes('GEMINI_API_KEY') || content.includes('OPEN_ROUTER_KEY')) {
        violations.push(`${rel}: references AI API key`)
      }
    }

    expect(violations).toEqual([])
  })

  it('main.ts routes discover/extract/reprocess/enrich-images/publish dynamically before legacy imports', () => {
    const mainSource = readFileSync(path.join(SRC_ROOT, 'main.ts'), 'utf8')
    const legacySectionStart = mainSource.indexOf('if (args.storesError')
    expect(legacySectionStart).toBeGreaterThan(0)
    const v2Section = mainSource.slice(0, legacySectionStart)

    expect(v2Section).toContain("await import('./discovery/run-discover.js')")
    expect(v2Section).toContain("await import('./orchestrator/run-extract.js')")
    expect(v2Section).toContain("await import('./orchestrator/run-enrich-images.js')")
    expect(v2Section).toContain("await import('./orchestrator/run-publish.js')")
    expect(v2Section).toContain("await import('./orchestrator/run-scheduled.js')")

    expect(v2Section).not.toContain('./pipeline')
    expect(v2Section).not.toContain('./selfcheck')
    expect(v2Section).not.toContain('./ocr')
    expect(v2Section).not.toContain('./match')
    expect(v2Section).not.toContain('./categorize')
    expect(v2Section).not.toContain('./publish')
  })
})
