// Deterministic page sampling for the OCR lab. No network, no clock: the same
// stored pages always yield the same sample, which is what makes a review run
// comparable across weeks.

import { readdirSync, statSync } from 'node:fs'
import path from 'node:path'

import type { PageRef } from './types.js'

const IMAGE_EXT = new Set(['.jpg', '.jpeg', '.png', '.webp'])

function isImageFile(name: string): boolean {
  return IMAGE_EXT.has(path.extname(name).toLowerCase())
}

function isDirectory(p: string): boolean {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

/**
 * Discover stored pages under `<root>/<store>/images/<period>/<file>` — the
 * exact layout the pipeline writes (state.ts), so a copied state directory
 * works unchanged. Missing stores/dirs are skipped, never an error.
 */
export function discoverPages(root: string, stores?: readonly string[]): PageRef[] {
  if (!isDirectory(root)) return []
  const wanted = stores && stores.length > 0 ? new Set(stores) : undefined
  const pages: PageRef[] = []
  for (const storeEntry of readdirSync(root, { withFileTypes: true })) {
    if (!storeEntry.isDirectory()) continue
    if (wanted && !wanted.has(storeEntry.name)) continue
    const imagesDir = path.join(root, storeEntry.name, 'images')
    if (!isDirectory(imagesDir)) continue
    for (const periodEntry of readdirSync(imagesDir, { withFileTypes: true })) {
      if (!periodEntry.isDirectory()) continue
      const periodDir = path.join(imagesDir, periodEntry.name)
      for (const fileEntry of readdirSync(periodDir, { withFileTypes: true })) {
        if (!fileEntry.isFile() || !isImageFile(fileEntry.name)) continue
        pages.push({
          store: storeEntry.name,
          period: periodEntry.name,
          filename: fileEntry.name,
          path: path.join(periodDir, fileEntry.name),
        })
      }
    }
  }
  return pages.sort(comparePages)
}

export function comparePages(a: PageRef, b: PageRef): number {
  return (
    a.store.localeCompare(b.store) ||
    a.period.localeCompare(b.period) ||
    a.filename.localeCompare(b.filename)
  )
}

/**
 * Keep only the requested period per store: a literal YYYYMMDD, or `latest`
 * (the newest period directory present for that store). `all` keeps history.
 */
export function filterPeriod(pages: readonly PageRef[], period: string): PageRef[] {
  if (period === 'all') return [...pages]
  if (period !== 'latest') return pages.filter((p) => p.period === period)
  const latest = new Map<string, string>()
  for (const page of pages) {
    const current = latest.get(page.store)
    if (current === undefined || page.period > current) latest.set(page.store, page.period)
  }
  return pages.filter((p) => latest.get(p.store) === p.period)
}

/** Evenly spaced `count` picks over an already-sorted list (deterministic). */
export function evenPick<T>(list: readonly T[], count: number): T[] {
  if (count <= 0 || list.length === 0) return []
  if (count >= list.length) return [...list]
  if (count === 1) return [list[Math.floor((list.length - 1) / 2)]!]
  const out: T[] = []
  const seen = new Set<number>()
  for (let i = 0; i < count; i++) {
    let idx = Math.round((i * (list.length - 1)) / (count - 1))
    // Round() can collide on short lists; walk forward to the next free slot.
    while (seen.has(idx)) idx = (idx + 1) % list.length
    seen.add(idx)
    out.push(list[idx]!)
  }
  return out.sort((a, b) => list.indexOf(a) - list.indexOf(b))
}

/**
 * Sample up to `total` pages, spread evenly across stores, each store's pages
 * spread evenly across its (period-filtered) set. `perStore` caps one store so
 * a 40-page Yogya run cannot crowd out the other stores.
 */
export function samplePages(
  pages: readonly PageRef[],
  options: { total: number; perStore?: number }
): PageRef[] {
  const byStore = new Map<string, PageRef[]>()
  for (const page of [...pages].sort(comparePages)) {
    const list = byStore.get(page.store) ?? []
    list.push(page)
    byStore.set(page.store, list)
  }
  const storeCount = byStore.size
  if (storeCount === 0 || options.total <= 0) return []
  const perStore =
    options.perStore && options.perStore > 0
      ? options.perStore
      : Math.ceil(options.total / storeCount)
  const picked: PageRef[] = []
  for (const [, list] of [...byStore.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    picked.push(...evenPick(list, Math.min(perStore, options.total)))
  }
  return evenPick(picked, options.total).sort(comparePages)
}

/** One-line plan rendering (stdout, no secrets involved). */
export function formatPlan(pages: readonly PageRef[]): string {
  const lines = [`${pages.length} page(s):`]
  for (const page of pages) {
    lines.push(`  ${page.store.padEnd(10)} ${page.period}  ${page.filename}`)
  }
  return lines.join('\n')
}

export function pageKey(page: Pick<PageRef, 'store' | 'period' | 'filename'>): string {
  return `${page.store}/${page.period}/${page.filename}`
}
