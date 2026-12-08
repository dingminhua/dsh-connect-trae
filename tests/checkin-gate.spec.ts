/**
 * The shared check-in device gate (issue #114).
 *
 * Trae allows one account's daily check-in per DEVICE, so the card greys out
 * every remaining check-in button once one account has claimed. With
 * `pool.perAccountCheckinDevice` ON, each account has its OWN derived device id
 * — so nothing is shared and nothing can be spent.
 *
 * @module dsh-connect-trae/tests/checkin-gate
 */
import { describe, expect, it } from 'vitest'
import { sharedDeviceSpent } from '../src/client/checkin-gate.ts'

describe('sharedDeviceSpent (issue #114)', () => {
  it('is spent when the shared device already claimed, so the rest are greyed', () => {
    expect(sharedDeviceSpent({
      perAccountCheckinDevice: false,
      accountStatus: { a: { checkin: { didCheckedIn: true } }, b: { checkin: { didCheckedIn: false } } },
      deviceSpent: {},
    })).toBe(true)
  })

  it('is NOT spent when each account has its own device, even if one claimed', () => {
    // THE REPORTED BUG. The user turned per-account devices ON, one account had
    // claimed, and every OTHER account's button was disabled — next to a row
    // still offering `签到 +100`. The gate must not fire here.
    expect(sharedDeviceSpent({
      perAccountCheckinDevice: true,
      accountStatus: { a: { checkin: { didCheckedIn: true } }, b: { checkin: { didCheckedIn: false } } },
      deviceSpent: { a: true },
      poolAccounts: [{ deviceCheckedIn: true }],
    })).toBe(false)
  })

  it('is not spent when nobody claimed', () => {
    expect(sharedDeviceSpent({
      perAccountCheckinDevice: false,
      accountStatus: { a: { checkin: { didCheckedIn: false } } },
      deviceSpent: {},
    })).toBe(false)
  })

  it('honours the locally recorded device-spent flag', () => {
    // Set when a claim was refused with `9074`, which is the ONLY evidence that
    // this device is spent — the account's own `didCheckedIn` stays false.
    expect(sharedDeviceSpent({
      perAccountCheckinDevice: false,
      accountStatus: {},
      deviceSpent: { a: true },
    })).toBe(true)
  })

  it('honours the pool roster flag', () => {
    expect(sharedDeviceSpent({
      perAccountCheckinDevice: false,
      accountStatus: {},
      deviceSpent: {},
      poolAccounts: [{ deviceCheckedIn: false }, { deviceCheckedIn: true }],
    })).toBe(true)
  })

  it('treats a missing pool roster as "no evidence"', () => {
    expect(sharedDeviceSpent({
      perAccountCheckinDevice: false,
      accountStatus: {},
      deviceSpent: {},
    })).toBe(false)
  })
})
