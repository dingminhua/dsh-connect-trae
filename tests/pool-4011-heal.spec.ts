import { describe, expect, it } from 'vitest'
import { exclusionOf, healPoolProbe, poolOutcomeForFailure } from '../src/account-pool.ts'

describe('4011 access_rejected never permanently benches an account', () => {
  it('classifies a 4011/access_rejected live failure as rate-limited even if kind was misreported as authentication', () => {
    const outcome = poolOutcomeForFailure('authentication', '{"code":4011,"message":"access_rejected [U002]"}')
    expect(outcome).toBe('rate-limited')
  })

  it('still maps a genuine token failure (no 4011) to credential-rejected', () => {
    expect(poolOutcomeForFailure('authentication', 'token expired')).toBe('credential-rejected')
    expect(poolOutcomeForFailure('soft_rate', 'too many requests')).toBe('rate-limited')
    expect(poolOutcomeForFailure('transport', 'transport error: TypeError: fetch failed [ENOTFOUND]')).toBeUndefined()
  })

  it('heals a stale on-disk credential-rejected probe whose message carries 4011', () => {
    const now = Date.now()
    const old = {
      outcome: 'credential-rejected' as const,
      atMs: now - 24 * 3600_000,
      source: 'live-request' as const,
      message: 'authentication: {"code":4011,"message":"access_rejected [U002]"}',
    }
    const healed = healPoolProbe(old, now)
    expect(healed?.outcome).toBe('rate-limited')
    // A day-old cooldown has expired: the account is billable again.
    expect(exclusionOf(healed, now)).toBeUndefined()
  })

  it('leaves a genuine credential-rejected probe untouched', () => {
    const real = {
      outcome: 'credential-rejected' as const,
      atMs: Date.now(),
      source: 'live-request' as const,
      message: 'authentication: token revoked',
    }
    expect(healPoolProbe(real, Date.now())).toEqual(real)
    expect(exclusionOf(real, Date.now())).toBe('credential-rejected')
  })
})
