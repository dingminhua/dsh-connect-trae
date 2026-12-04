/**
 * Refusal text for a pool request — the three-tier rule, and nothing that
 * needs React.
 *
 * This lived inside `AccountPool.tsx`, which made it unreachable from a `.ts`
 * test: the root `tsconfig.json` excludes `src/client` and does not enable
 * `jsx`, so importing the `.tsx` from `tests/*.spec.ts` fails typecheck
 * (`TS6142: '--jsx' is not set`). The logic is pure — it only formats a
 * message — so it belongs in a plain module, the same way `checkin-error.ts`
 * and `request-url.ts` are.
 *
 * @module dsh-connect-trae/client/pool-failure
 */
import type { TraeSettingsKey } from './locales.ts'

/** The card's translator: returns the localized string for a key. */
type T = (key: TraeSettingsKey, params?: Record<string, unknown> | undefined) => string

/**
 * What the Host said about a refused pool request.
 *
 * Mirrors `dsh-connect-workbuddy`'s `PoolFailureInput` so the two plugins answer
 * the same failure the same way — a user with both installed should not have to
 * learn two vocabularies for one route.
 */
export interface PoolFailureInput {
  status: number
  reason?: string | undefined
  error?: string | undefined
  /**
   * The response carried no JSON document at all (the body would not parse).
   *
   * Every handler behind these routes answers JSON, INCLUDING its own 405
   * (`{error:'method not allowed'}`). So a 405 whose body is empty or unparseable
   * did not come from the plugin: it is the Host's HTTP layer answering for a
   * path that was never registered, i.e. a Host process still running a build
   * from before this route existed. The fix is to restart DSH — NOT to check the
   * plugin version, which is the misleading advice this branch replaces
   * (workbuddy hit this as issue #86).
   */
  bodyUnreadable?: boolean
}

/**
 * The STRUCTURED cause, localized. `undefined` when this build does not know
 * the reason, so the caller can fall through to the Host's own text.
 *
 * Every value here is one this Host can actually send (`src/web-status.ts`);
 * a reason that appears only upstream belongs in the `error` fallback, not in
 * this table.
 */
function poolErrorText(t: T, reason: string | undefined, detail?: string): string | undefined {
  switch (reason) {
    case 'no-members': return t('row.poolErrNoMembers')
    case 'no-live-members': return t('row.poolErrNoLiveMembers')
    case 'no-free-model': return t('row.poolErrNoFreeModel')
    case 'no-target-model': return t('row.poolErrNoFreeModel')
    case 'target-model-stale': return t('row.poolErrTargetStale')
    case 'stale-target': return t('row.poolErrTargetStale')
    case 'checkin-unsupported': return t('row.poolErrCheckinUnsupported')
    // `test-unsupported` is the pool object missing from this build, which is
    // the same situation `poolErrUnavailable` describes for the batch route.
    case 'test-unsupported': return t('row.poolErrUnavailable')
    case 'pool-failed': return t('row.poolErrFailed', { message: detail ?? '' })
    default: return undefined
  }
}

/**
 * The message to show for a refused pool request, from every signal available.
 *
 * Three tiers, in order — the same rule `dsh-connect-workbuddy` uses:
 *
 *  1. the STRUCTURED cause, localized. The Host's `error` is an English
 *     developer sentence, and echoing it put untranslated prose in a Chinese UI
 *     — which is exactly what a user saw before this: the 409 body said
 *     `no free model is available to test against` and the card showed either
 *     that raw English or a generic line;
 *  2. the Host's raw text, for a cause this build does not know. Still more
 *     informative than a generic message, and it keeps a NEW upstream cause
 *     visible instead of swallowed;
 *  3. a message keyed on the STATUS, because every exit that carries no reason
 *     (403/400/405 and the generic 500) otherwise reached the user as bare
 *     `HTTP 405`.
 *
 * Tier 3 splits once more when the body was not JSON at all — see
 * {@link PoolFailureInput.bodyUnreadable}.
 *
 * Exported because the composer's credit popover drives the SAME route and was
 * the one caller that never checked `response.ok`.
 */
export function poolFailureText(t: T, input: PoolFailureInput): string {
  return poolErrorText(t, input.reason, input.error)
    ?? input.error
    ?? (input.bodyUnreadable === true && input.status === 405
      ? t('row.poolErrRouteMissing')
      : input.status === 403
        ? t('row.poolErrOrigin')
        : input.status === 503
          ? t('row.poolErrUnavailable')
          : input.status === 405
            ? t('row.poolErrMethod')
            : input.status === 400
              ? t('row.poolErrBadRequest')
              : t('row.poolErrGeneric', { status: String(input.status) }))
}

/**
 * Read a refused response into {@link PoolFailureInput}.
 *
 * One helper so the three call sites cannot disagree about what "unreadable"
 * means: `body` stays `undefined` only when the body would not parse, which is
 * the signal tier 3 uses to tell "this Host never registered the route" from
 * "the plugin refused the method".
 */
export async function poolFailureOf(t: T, response: Response): Promise<string> {
  const body = await response.json().catch(() => undefined) as
    | { reason?: unknown, error?: unknown }
    | undefined
  return poolFailureText(t, {
    status: response.status,
    ...typeof body?.reason === 'string' ? { reason: body.reason } : {},
    ...typeof body?.error === 'string' ? { error: body.error } : {},
    bodyUnreadable: body === undefined,
  })
}
