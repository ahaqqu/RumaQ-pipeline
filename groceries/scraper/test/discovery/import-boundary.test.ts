// Static architecture / import-boundary guard for v2 discovery:
// Proves zero transitive imports of ocr/, match/, categorize/, v1 publish/,
// pipeline.ts, preflight.ts, or OPEN_ROUTER_KEY from src/discovery/** or the
// discover branch of src/main.ts.

import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vite-plus/test'

const SRC_ROOT = fileURLToPath(new URL('../../src', import.meta.url))
const DISCOVERY_ROOT = path.join(SRC_ROOT, 'discovery')
const ENRICHMENT_ROOT = path.join(SRC_ROOT, 'enrichment')

const FORBIDDEN_PREFIXES = ['ocr/', 'match/', 'categorize/', 'publish/']
const FORBIDDEN_FILES = ['pipeline.ts', 'preflight.ts', 'config.ts', 'util/openrouter.ts']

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

describe('discovery import boundary (zero OCR/match/categorize/publish or OPEN_ROUTER_KEY)', () => {
  it('has zero transitive imports into forbidden legacy modules from src/discovery/**', () => {
    const discoveryFiles = collectTsFiles(DISCOVERY_ROOT)
    expect(discoveryFiles.length).toBeGreaterThanOrEqual(8)

    const visited = new Set<string>()
    const queue = [...discoveryFiles]
    const violations: string[] = []

    while (queue.length > 0) {
      const current = queue.shift()!
      if (visited.has(current)) continue
      visited.add(current)

      const rel = path.relative(SRC_ROOT, current).replaceAll('\\', '/')
      if (
        FORBIDDEN_PREFIXES.some((prefix) => rel.startsWith(prefix)) ||
        FORBIDDEN_FILES.includes(rel)
      ) {
        violations.push(rel)
        continue
      }

      const content = readFileSync(current, 'utf8')
      if (rel.startsWith('discovery/') && content.includes('OPEN_ROUTER_KEY')) {
        violations.push(`${rel}: references OPEN_ROUTER_KEY`)
      }

      for (const dep of extractRelativeImports(current)) {
        if (!visited.has(dep)) queue.push(dep)
      }
    }

    expect(violations).toEqual([])
  })

  it('has zero transitive imports into forbidden legacy modules from src/enrichment/**', () => {
    const enrichmentFiles = collectTsFiles(ENRICHMENT_ROOT)
    expect(enrichmentFiles.length).toBeGreaterThanOrEqual(5)

    const visited = new Set<string>()
    const queue = [...enrichmentFiles]
    const violations: string[] = []

    while (queue.length > 0) {
      const current = queue.shift()!
      if (visited.has(current)) continue
      visited.add(current)

      const rel = path.relative(SRC_ROOT, current).replaceAll('\\', '/')
      if (
        FORBIDDEN_PREFIXES.some((prefix) => rel.startsWith(prefix)) ||
        FORBIDDEN_FILES.includes(rel)
      ) {
        violations.push(rel)
        continue
      }

      const content = readFileSync(current, 'utf8')
      if (rel.startsWith('enrichment/') && content.includes('OPEN_ROUTER_KEY')) {
        violations.push(`${rel}: references OPEN_ROUTER_KEY`)
      }

      for (const dep of extractRelativeImports(current)) {
        if (!visited.has(dep)) queue.push(dep)
      }
    }

    expect(violations).toEqual([])
  })

  it('main.ts executes discover without statically importing legacy pipeline/ocr/match/categorize/publish', () => {
    const mainSource = readFileSync(path.join(SRC_ROOT, 'main.ts'), 'utf8')
    const discoverBranchEnd = mainSource.indexOf('if (args.storesError')
    expect(discoverBranchEnd).toBeGreaterThan(0)
    const preDiscoverSection = mainSource.slice(0, discoverBranchEnd)

    expect(preDiscoverSection).not.toContain('./pipeline')
    expect(preDiscoverSection).not.toContain('./selfcheck')
    expect(preDiscoverSection).not.toContain('./ocr')
    expect(preDiscoverSection).not.toContain('./match')
    expect(preDiscoverSection).not.toContain('./categorize')
    expect(preDiscoverSection).not.toContain('./publish')
  })
})
