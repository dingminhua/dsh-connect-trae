/**
 * `poolFailureText` — the three-tier rule for a refused pool request.
 *
 * Modelled on `dsh-connect-workbuddy`'s implementation so a user with both
 * plugins installed gets the same vocabulary for the same route. The tiers, in
 * order:
 *
 *   1. the STRUCTURED cause, localized;
 *   2. the Host's own text, for a cause this build does not know;
 *   3. a message keyed on the STATUS, for exits that carry no reason.
 *
 * Tier 1 is what makes the difference user-visible: before this, the 409
 * `no free model is available to test against` reached a Chinese UI as raw
 * English (or as a generic line), instead of 「当前区域没有可用的免费模型…」.
 *
 * @module dsh-connect-trae/tests/pool-failure-text
 */
import { describe, expect, it } from 'vitest'
import { poolFailureText, type PoolFailureInput } from '../src/client/AccountPool.tsx'

/** A translator that returns the KEY, so assertions name the branch taken. */
const t = (key: string, params?: Record<string, unknown>): string =>
  params === undefined ? key : `${key}(${JSON.stringify(params)})`

const text = (input: PoolFailureInput): string => poolFailureText(t, input)

describe('tier 1: a reason this build knows is localized', () => {
  it('maps every reason the Host can actually send', () => {
    // Enumerated from src/web-status.ts; a reason that only exists upstream
    // belongs in tier 2, not in this table.
    expect(text({ status: 409, reason: 'no-members' })).toBe('row.poolErrNoMembers')
    expect(text({ status: 409, reason: 'no-live-members' })).toBe('row.poolErrNoLiveMembers')
    expect(text({ status: 409, reason: 'no-free-model' })).toBe('row.poolErrNoFreeModel')
    expect(text({ status: 409, reason: 'target-model-stale' })).toBe('row.poolErrTargetStale')
    expect(text({ status: 409, reason: 'stale-target' })).toBe('row.poolErrTargetStale')
    expect(text({ status: 409, reason: 'checkin-unsupported' })).toBe('row.poolErrCheckinUnsupported')
    expect(text({ status: 409, reason: 'test-unsupported' })).toBe('row.poolErrUnavailable')
  })

  it('localizes `no-target-model`, the reason this plugin now sends for a missing model', () => {
    // Before the previous fix this arrived as 404 `unknown account` and had no
    // arm at all; a regression that drops the arm would send the user to their
    // account list for a problem in the model catalog.
    expect(text({ status: 409, reason: 'no-target-model' })).toBe('row.poolErrNoFreeModel')
  })

  it('passes the Host detail into the `pool-failed` sentence', () => {
    expect(text({ status: 200, reason: 'pool-failed', error: 'upstream 502' }))
      .toBe('row.poolErrFailed({"message":"upstream 502"})')
  })

  it('beats the Host text: a known reason never echoes raw English', () => {
    // The whole point of tier 1. `error` is an English developer sentence; a
    // Chinese UI must not show it when the reason is understood.
    const out = text({ status: 409, reason: 'no-free-model', error: 'no free model is available to test against' })
    expect(out).toBe('row.poolErrNoFreeModel')
    expect(out).not.toContain('no free model is available')
  })
})

describe('tier 2: an unknown reason falls back to the Host text', () => {
  it('shows the Host message rather than a generic line', () => {
    // A NEW upstream cause must stay visible; swallowing it is how the previous
    // defect stayed invisible for a whole release.
    expect(text({ status: 409, reason: 'some-future-reason', error: 'the pool is on fire' }))
      .toBe('the pool is on fire')
  })

  it('prefers the Host text over the status tier when there is no reason', () => {
    expect(text({ status: 500, error: 'probe exploded' })).toBe('probe exploded')
  })
})

describe('tier 3: no reason and no text — keyed on the status', () => {
  it('names each status the routes can answer', () => {
    expect(text({ status: 403 })).toBe('row.poolErrOrigin')
    expect(text({ status: 503 })).toBe('row.poolErrUnavailable')
    expect(text({ status: 405 })).toBe('row.poolErrMethod')
    expect(text({ status: 400 })).toBe('row.poolErrBadRequest')
    expect(text({ status: 500 })).toBe('row.poolErrGeneric({"status":"500"})')
  })

  it('tells "route never registered" apart from "plugin refused the method"', () => {
    // A 405 with an unparseable body did not come from the plugin: every handler
    // answers JSON, including its own 405. It is the Host's HTTP layer answering
    // for a path it does not have, i.e. a Host running older code — so the fix
    // is a restart, NOT "check the plugin version" (workbuddy's issue #86).
    expect(text({ status: 405, bodyUnreadable: true })).toBe('row.poolErrRouteMissing')
    expect(text({ status: 405, bodyUnreadable: false })).toBe('row.poolErrMethod')
    expect(text({ status: 405 })).toBe('row.poolErrMethod')
  })

  it('does NOT claim a missing route on other statuses', () => {
    // The `bodyUnreadable` branch is 405-only on purpose: a 500 with an HTML
    // body is still a real plugin failure, not a missing route.
    expect(text({ status: 500, bodyUnreadable: true })).toBe('row.poolErrGeneric({"status":"500"})')
  })
})
