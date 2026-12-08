/**
 * Whether the shared check-in device has already been spent today.
 *
 * Trae's rule is per DEVICE, not per account: one device may claim one account's
 * daily check-in reward per day (business code `9074` refuses the rest). That is
 * why the card greys out every remaining check-in button once one account has
 * claimed — the next click was never going to succeed.
 *
 * THE EXCEPTION (issue #114). `pool.perAccountCheckinDevice` derives a separate
 * 16-digit device id per account, so with it ON each account has its OWN device
 * and each may claim. The gate above is then simply false: nothing is shared, so
 * nothing can be "spent".
 *
 * The bug this module fixes: the card computed the gate UNCONDITIONALLY, so with
 * per-account devices ON and one account already claimed, every OTHER account's
 * button was disabled too — reported as "签到按钮出现了，但是是灰的无法点击"
 * next to a row still showing `签到 +100`. The account could have claimed; the
 * button just refused to offer it.
 *
 * @module dsh-connect-trae/client/checkin-gate
 */

export interface DeviceSpentInput {
  /**
   * `pool.perAccountCheckinDevice` for the active panel. When true each account
   * owns a derived device id, so one account's claim says nothing about another's.
   */
  perAccountCheckinDevice: boolean
  /** Per-account check-in state for the active region, keyed by account id. */
  accountStatus: Record<string, { checkin?: { didCheckedIn?: boolean } } | undefined>
  /** Locally recorded "this account's device already claimed today" flags. */
  deviceSpent: Record<string, boolean | undefined>
  /** The pool roster, when the status read carried one. */
  poolAccounts?: readonly { deviceCheckedIn?: boolean }[]
}

/**
 * Whether the SHARED device is already spent today.
 *
 * Always `false` when `perAccountCheckinDevice` is on: the premise of the rule
 * ("one device, one account") does not hold, so the gate must not fire.
 */
export function sharedDeviceSpent(input: DeviceSpentInput): boolean {
  if (input.perAccountCheckinDevice) return false
  for (const state of Object.values(input.accountStatus)) {
    if (state?.checkin?.didCheckedIn === true) return true
  }
  for (const spent of Object.values(input.deviceSpent)) {
    if (spent) return true
  }
  return input.poolAccounts?.some(account => account.deviceCheckedIn === true) === true
}
