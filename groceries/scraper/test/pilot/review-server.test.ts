import { readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import * as v from 'valibot'
import { afterEach, describe, expect, it } from 'vite-plus/test'

import { goldPageSchema } from '../../gold/schema.js'
import { runOcrPilot } from '../../src/pilot/ocr-pilot.js'
import { startReviewServer, type ReviewServerHandle } from '../../src/pilot/review-server.js'
import { createMockExtractionProvider, createSyntheticPilotFixture } from './fixtures.js'

function rawHttpGet(port: number, rawPath: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'GET' }, (res) => {
      const chunks: Buffer[] = []
      res.on('data', (c: Buffer) => chunks.push(c))
      res.on('end', () => {
        resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') })
      })
    })
    req.on('error', reject)
    req.end()
  })
}

describe('review-server (127.0.0.1 Side-by-Side HTML Verification Studio)', () => {
  let activeServer: ReviewServerHandle | null = null

  afterEach(async () => {
    if (activeServer) {
      await activeServer.close()
      activeServer = null
    }
  })

  it('serves self-contained HTML, verified JPEGs, blocks path traversal/symlinks, enforces bias-guard & goldPageSchema on POST save', async () => {
    const fx = await createSyntheticPilotFixture()
    const { provider } = createMockExtractionProvider()

    await runOcrPilot({
      freezeDir: fx.freezeDir,
      outDir: fx.outDir,
      arm: 'ocr-both',
      provider,
      subsetPath: fx.subsetPath,
      manifestPath: fx.manifestPath,
    })

    activeServer = await startReviewServer({
      freezeDir: fx.freezeDir,
      outDir: fx.outDir,
      port: 0,
      subsetPath: fx.subsetPath,
      manifestPath: fx.manifestPath,
    })

    expect(activeServer.host).toBe('127.0.0.1')
    expect(activeServer.port).toBeGreaterThan(0)

    // 1. HTML studio is self-contained (zero external CDNs)
    const htmlResp = await fetch(`${activeServer.url}/`)
    expect(htmlResp.status).toBe(200)
    expect(htmlResp.headers.get('content-type')).toContain('text/html')
    expect(htmlResp.headers.get('content-security-policy')).toContain("default-src 'self'")
    const html = await htmlResp.text()
    expect(html).toContain('RumaQ Verification Studio')
    expect(html).toContain('tile.size?.value ?? null')
    expect(html).not.toMatch(/https?:\/\/cdn/i)
    expect(html).not.toMatch(/<script[^>]+src=/i)
    expect(html).not.toMatch(/<link[^>]+href=/i)

    // 2. Serves verified frozen JPEG bytes
    const hash2 = fx.pageHashes.get(2)!
    const imgResp = await fetch(`${activeServer.url}/images/${hash2}.jpg`)
    expect(imgResp.status).toBe(200)
    expect(imgResp.headers.get('content-type')).toBe('image/jpeg')
    const imgBytes = Buffer.from(await imgResp.arrayBuffer())
    expect(imgBytes.equals(fx.imageBytesByPage.get(2)!)).toBe(true)

    // 3. Refuses path traversal & non-SHA-256 filenames (raw HTTP to avoid client URL normalization)
    for (const badPath of [
      '/images/..%2f..%2fetc/passwd',
      '/images/../../etc/passwd',
      '/images/not-a-sha256.jpg',
      `/images/${'a'.repeat(64)}.png`,
    ]) {
      const badResp = await rawHttpGet(activeServer.port, badPath)
      expect(badResp.status).toBe(400)
    }

    // 4. GET /api/state returns 6 pages + diff summary
    const stateResp = await fetch(`${activeServer.url}/api/state`)
    expect(stateResp.status).toBe(200)
    const state = (await stateResp.json()) as {
      ok: boolean
      pages: Array<{ pageNo: number; goldPage: unknown; diff: unknown }>
    }
    expect(state.ok).toBe(true)
    expect(state.pages).toHaveLength(6)
    expect(state.pages[0]!.diff).not.toBeNull()

    // 5. GET /api/pages/2
    const page2Resp = await fetch(`${activeServer.url}/api/pages/2`)
    expect(page2Resp.status).toBe(200)
    const page2Data = (await page2Resp.json()) as { page: v.InferOutput<typeof goldPageSchema> }
    const draftPage2 = page2Data.page
    expect(draftPage2.adjudicationStatus).toBe('pending')

    // 6. POST /api/pages/2 rejects missing or mismatched verifiedTileCount (bias guard)
    const missingCountResp = await fetch(`${activeServer.url}/api/pages/2`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...draftPage2, verifiedTileCount: null }),
    })
    expect(missingCountResp.status).toBe(400)

    const mismatchCountResp = await fetch(`${activeServer.url}/api/pages/2`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...draftPage2, verifiedTileCount: 99 }),
    })
    expect(mismatchCountResp.status).toBe(400)
    const mismatchJson = (await mismatchCountResp.json()) as { error: string }
    expect(mismatchJson.error).toContain('Bias guard mismatch')

    // 7. POST /api/pages/2 with valid verifiedTileCount atomically saves adjudicated goldPageSchema file
    const tileCount = draftPage2.regions.filter((r) => r.kind === 'priced_tile').length
    const saveResp = await fetch(`${activeServer.url}/api/pages/2`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...draftPage2,
        verifiedTileCount: tileCount,
        labeledBy: 'owner',
      }),
    })
    expect(saveResp.status).toBe(200)
    const savedPayload = (await saveResp.json()) as { ok: boolean; page: unknown }
    expect(savedPayload.ok).toBe(true)

    const onDisk = v.parse(
      goldPageSchema,
      JSON.parse(readFileSync(path.join(fx.outDir, 'labels', 'page-02.gold.json'), 'utf8'))
    )
    expect(onDisk.adjudicationStatus).toBe('adjudicated')
    expect(onDisk.verifiedTileCount).toBe(tileCount)
    expect(onDisk.labeledBy).toBe('owner')

    // 8. Runtime symlink replacement in freeze-dir/pages is also refused
    const symlinkTarget = path.join(fx.dir, 'swap.jpg')
    writeFileSync(symlinkTarget, fx.imageBytesByPage.get(3)!)
    const hash3 = fx.pageHashes.get(3)!
    const page3ImgPath = path.join(fx.freezeDir, 'pages', `${hash3}.jpg`)
    rmSync(page3ImgPath)
    symlinkSync(symlinkTarget, page3ImgPath)
    const symResp = await fetch(`${activeServer.url}/images/${hash3}.jpg`)
    expect(symResp.status).toBe(403)
  })
})
