// The escalation session's launch-once guard (#202 review C3, extracted by
// #203): the per-run memo stores the LAUNCH PROMISE, so two concurrent first
// escalations share ONE launch. The pre-refactor guard assigned `await
// launcher.launch()` to the memo — both concurrent callers saw the same
// undefined memo before either assignment landed, double-launched, and the
// losing session leaked (nothing held it for close).

import { describe, expect, it } from 'vite-plus/test'

import type { StoreConfig } from '../../src/config.js'
import type { BrowserLauncher, BrowserSession } from '../../src/fetch/browser.js'
import { createEscalationSessions } from '../../src/fetch/escalation.js'

const store: StoreConfig = {
  slug: 'yogya',
  name: 'Yogya',
  kind: 'brochure',
  strategy: 'browser',
  region: 'yogyakarta',
  website: 'https://www.yogyagroup.com/',
  maxPages: 40,
}

/** A launcher that counts launches and hands out inert sessions. */
function countingLauncher(): { launcher: BrowserLauncher; launches: () => number } {
  let launches = 0
  return {
    launcher: {
      async launch(): Promise<BrowserSession> {
        launches++
        return {
          newPage: async () => {
            throw new Error('unused in this test')
          },
          close: async () => {},
        }
      },
    },
    launches: () => launches,
  }
}

describe('createEscalationSessions — the promise-backed launch-once guard (#202 review C3)', () => {
  it('two concurrent ensureEscalationSession calls share ONE launch', async () => {
    const { launcher, launches } = countingLauncher()
    const logs: string[] = []
    const sessions = createEscalationSessions({
      store,
      escalationLauncher: launcher,
      log: (message) => logs.push(message),
    })
    const [first, second] = await Promise.all([
      sessions.ensureEscalationSession(),
      sessions.ensureEscalationSession(),
    ])
    // ONE launch, ONE session for both concurrent first escalations — the
    // pre-refactor guard double-launched here.
    expect(launches()).toBe(1)
    expect(first).toBe(second)
    // The launch log fired once too: the second call never re-entered it.
    expect(
      logs.filter((message) => message.includes('launching the Tier-3 escalation session'))
    ).toHaveLength(1)
    // A settled memo hands the SAME session to later calls, still one launch.
    const third = await sessions.ensureEscalationSession()
    expect(third).toBe(first)
    expect(launches()).toBe(1)
    // takeSession is the fetcher close's grab-and-clear discipline.
    expect(sessions.takeSession()).toBe(first)
    expect(sessions.takeSession()).toBeUndefined()
  })

  it('concurrent callers share a failed launch, and the next call relaunches', async () => {
    let launches = 0
    const launcher: BrowserLauncher = {
      async launch(): Promise<BrowserSession> {
        launches++
        if (launches === 1) throw new Error('proxy dial failed')
        return {
          newPage: async () => {
            throw new Error('unused in this test')
          },
          close: async () => {},
        }
      },
    }
    const sessions = createEscalationSessions({
      store,
      escalationLauncher: launcher,
      log: () => {},
    })
    const settled = await Promise.allSettled([
      sessions.ensureEscalationSession(),
      sessions.ensureEscalationSession(),
    ])
    // Both concurrent callers awaited the SAME failed launch (one attempt).
    expect(launches).toBe(1)
    expect(settled[0].status).toBe('rejected')
    expect(settled[1].status).toBe('rejected')
    // The guard released without memoizing: the next escalation relaunches,
    // exactly like the pre-refactor memo did after a failed launch.
    const session = await sessions.ensureEscalationSession()
    expect(launches).toBe(2)
    expect(sessions.takeSession()).toBe(session)
  })
})
