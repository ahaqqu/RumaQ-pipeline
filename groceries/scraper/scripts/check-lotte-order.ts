// Lotte ORDERING-site reachability gate (issue #25) — the operator probe for
// order.lottemart.co.id, mirroring scripts/check-lotte.ts (the www probe) in
// invocation (`bun scraper/scripts/check-lotte-order.ts`) and exit-code
// discipline. The sequence is the plugin's resolution ladder exactly:
//   GET /promo-detail/harga-spesial → GET the page chunk (action id) →
//   GET the shared api-client chunk (AES key, when the page chunk has none) →
//   ONE encrypted page-1 server-action POST (credential-free, read-only).
//
// Exit codes (§6 — the probe exists to separate the two failure ladders an
// operator must never confuse):
//   0 = page + chunks + action POST all clean, flight decrypts OK
//       (Tier 1 sufficient end-to-end)
//   3 = challenge markers on any response (Incapsula / TSP / F5)
//       → set LOTTE_PROXY_URL; if challenged through the proxy too → typed
//         `blocked`, browser-tier escape hatch discussion
//   4 = network unreachable → egress/DNS problem
//   5 = transport clean but action 404 / decrypt garbage / no blob
//       → STRUCTURE churn — the resolver regex or the pinned id/key need a PR
//         (diff the chunk; update the pins). "The WAF moved" (3) vs "the
//         build moved" (5) is exactly the distinction this table buys.
//
// Not wired into the deploy self-check (PM §2): a dev/operator tool.

import {
  extractActionIds,
  extractAesKey,
  extractChunkUrl,
  extractKeyChunkUrl,
  parseFlightResponse,
  buildActionPayload,
  encryptActionPayload,
  PINNED_ACTION_ID,
  PINNED_AES_KEY,
  PROMO_ORIGIN,
  PROMO_URL,
} from '../src/stores/lotte-grosir.js'
import {
  hasF5BlockPageMarkers,
  hasIncapsulaChallengeMarkers,
  hasTspChallengeMarkers,
} from '../src/fetch/challenge.js'

export {}

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
const HEADERS = {
  'User-Agent': UA,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'id-ID,id;q=0.9,en-US;q=0.8,en;q=0.7',
}

function challengeMarkers(body: string): string[] {
  const markers: string[] = []
  if (hasIncapsulaChallengeMarkers(body)) markers.push('Incapsula')
  if (hasTspChallengeMarkers(body)) markers.push('Trend Micro TSP')
  if (hasF5BlockPageMarkers(body)) markers.push('F5 policy block')
  return markers
}

// The jar: the GET warms the incap cookies the POST reuses (the probe's
// working sequence).
const jar = new Map<string, string>()
function noteSetCookies(response: Response): void {
  const setCookies =
    typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
  for (const raw of setCookies) {
    const [pair] = raw.split(';')
    const eq = pair.indexOf('=')
    if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim())
  }
}

let worst = 0
try {
  // 1. The promo page (challenge sniff + chunk-URL source + cookie warm).
  const pageRes = await fetch(PROMO_URL, { headers: HEADERS, redirect: 'follow' })
  noteSetCookies(pageRes)
  const pageHtml = await pageRes.text()
  const pageMarkers = challengeMarkers(pageHtml)
  if (pageRes.status !== 200) {
    process.stdout.write(`FAIL  page GET → HTTP ${pageRes.status} (non-200)\n`)
    process.exit(4)
  }
  if (pageMarkers.length > 0) {
    process.stdout.write(
      `FAIL  page GET → HTTP 200 but a challenge: ${pageMarkers.join(' + ')} ` +
        `(${pageHtml.length} chars)\n`
    )
    process.exit(3)
  }
  process.stdout.write(
    `OK    page GET → HTTP 200, ${pageHtml.length} chars, no challenge markers\n`
  )

  // 2. The page chunk (the action-id/key resolution source).
  const chunkUrl = extractChunkUrl(pageHtml)
  let actionId = PINNED_ACTION_ID
  let aesKey = PINNED_AES_KEY
  let keyResolved = false
  let resolution = 'pinned'
  if (chunkUrl === null) {
    worst = Math.max(worst, 5)
    process.stdout.write(
      `WARN  no page-chunk URL in the HTML — proceeding with the pinned id/key\n`
    )
  } else {
    const chunkRes = await fetch(`${PROMO_ORIGIN}${chunkUrl}`, {
      headers: { ...HEADERS, Accept: '*/*' },
      redirect: 'follow',
    })
    noteSetCookies(chunkRes)
    const chunkJs = await chunkRes.text()
    const chunkMarkers = challengeMarkers(chunkJs)
    if (chunkRes.status !== 200) {
      process.stdout.write(`FAIL  chunk GET → HTTP ${chunkRes.status}\n`)
      process.exit(4)
    }
    if (chunkMarkers.length > 0) {
      process.stdout.write(
        `FAIL  chunk GET → HTTP 200 but a challenge: ${chunkMarkers.join(' + ')}\n`
      )
      process.exit(3)
    }
    const ids = extractActionIds(chunkJs)
    const key = extractAesKey(chunkJs)
    process.stdout.write(
      `OK    chunk GET → HTTP 200, ${chunkJs.length} chars — ` +
        `ids: ${ids.length === 0 ? 'NONE' : ids.join(', ')}; ` +
        `key: ${key ?? 'NONE (the build keeps it in a shared chunk)'}\n`
    )
    if (ids.length > 0) {
      actionId = ids[0]!
      resolution = 'runtime id'
    }
    if (key !== null) {
      aesKey = key
      keyResolved = true
      resolution += ids.length > 0 ? ' + runtime key' : ' + runtime key (pinned id)'
    }
  }

  // 2b. The shared api-client chunk (the AES key's home on the probed build —
  // the page chunk quotes the id but not the key). Attempted only when the
  // page-chunk scan left the key unresolved; same discipline as the plugin's
  // third resolution GET.
  if (!keyResolved) {
    const keyChunkUrl = extractKeyChunkUrl(pageHtml)
    if (keyChunkUrl === null) {
      worst = Math.max(worst, 5)
      process.stdout.write(
        `WARN  no shared api-client chunk (9853) reference in the HTML — proceeding with the pinned key\n`
      )
    } else {
      const keyChunkRes = await fetch(`${PROMO_ORIGIN}${keyChunkUrl}`, {
        headers: { ...HEADERS, Accept: '*/*' },
        redirect: 'follow',
      })
      noteSetCookies(keyChunkRes)
      const keyChunkJs = await keyChunkRes.text()
      if (keyChunkRes.status !== 200) {
        worst = Math.max(worst, 5)
        process.stdout.write(
          `WARN  key-chunk GET → HTTP ${keyChunkRes.status} — proceeding with the pinned key\n`
        )
      } else if (challengeMarkers(keyChunkJs).length > 0) {
        process.stdout.write(
          `FAIL  key-chunk GET → HTTP 200 but a challenge: ${challengeMarkers(keyChunkJs).join(' + ')}\n`
        )
        process.exit(3)
      } else {
        const sharedKey = extractAesKey(keyChunkJs)
        if (sharedKey !== null) {
          aesKey = sharedKey
          resolution += ' + runtime key (shared chunk)'
        } else {
          worst = Math.max(worst, 5)
          process.stdout.write(
            `WARN  the shared api-client chunk carried no key candidate — proceeding with the pinned key\n`
          )
        }
      }
    }
  }
  process.stdout.write(`[probe] using ${resolution}\n`)

  // 3. The page-1 server-action POST (the probe's reason to exist).
  const body = encryptActionPayload(aesKey, buildActionPayload('06007', 'harga-spesial', 1))
  const cookie =
    jar.size > 0 ? [...jar.entries()].map(([k, v]) => `${k}=${v}`).join('; ') : undefined
  const postRes = await fetch(PROMO_URL, {
    method: 'POST',
    headers: {
      ...HEADERS,
      Accept: 'text/x-component',
      'Content-Type': 'text/plain;charset=UTF-8',
      'Next-Action': actionId,
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body,
    redirect: 'follow',
  })
  noteSetCookies(postRes)
  const flight = await postRes.text()
  const postMarkers = challengeMarkers(flight)
  if (postRes.status === 404) {
    process.stdout.write(`FAIL  action POST → HTTP 404 — the action id rotated (build moved)\n`)
    process.exit(5)
  }
  if (postRes.status !== 200) {
    process.stdout.write(`FAIL  action POST → HTTP ${postRes.status}\n`)
    process.exit(4)
  }
  if (postMarkers.length > 0) {
    process.stdout.write(
      `FAIL  action POST → HTTP 200 but a challenge: ${postMarkers.join(' + ')} ` +
        '(the WAF moved)\n'
    )
    process.exit(3)
  }
  const parsed = parseFlightResponse(flight, aesKey)
  if (!parsed.ok) {
    process.stdout.write(
      `FAIL  action POST → HTTP 200 text/x-component but the flight did not decrypt/parse ` +
        `(${parsed.reason}) — wrong key or the flight format moved (build moved)\n`
    )
    process.exit(5)
  }
  process.stdout.write(
    `OK    action POST → HTTP 200 — totalItems ${parsed.totalItems}, ` +
      `${parsed.records.length} records on page 1\n`
  )
  if (worst === 0) {
    process.stdout.write(
      `\nPASS: Tier 1 reaches order.lottemart.co.id end-to-end (page + chunks + encrypted ` +
        `action POST, flight decrypted).\n`
    )
  } else {
    // Resolution carried warnings (worst = 5) yet the pinned/runtime pair
    // still completed the flow: reachable, but the resolver needs a PR.
    process.stdout.write(
      `\nDONE (exit ${worst}): the action POST succeeded, but resolution carried ` +
        `warnings — see the WARN lines above; the resolver regex or pins need a PR.\n`
    )
  }
  process.exit(worst)
} catch (error) {
  process.stdout.write(`ERR   network-level failure: ${String(error)}\n`)
  process.exit(4)
}
