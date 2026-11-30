/**
 * Describe a `fetch` rejection for the transport-failure message (issue #107).
 *
 * Node's `fetch` throws the SAME `TypeError: fetch failed` for every network
 * failure — DNS, connection refused, reset, proxy cut — and keeps the real
 * reason (`ENOTFOUND` / `ECONNREFUSED` / `ECONNRESET` / …) in `error.cause`.
 * `String(error)` alone therefore made all four indistinguishable in the card,
 * the pool record, and the issue report. Append ONLY the short cause code:
 * the card's reason line has a 72-char limit, so a full cause message would be
 * truncated and read worse than no detail at all.
 *
 * Only one cause level is read: fetch's cause is the Node socket/DNS error;
 * below that is the system errno. A cause without a `code` degrades to its
 * constructor name (still more information than the bare `fetch failed`).
 * The appended `[CODE]` comes AFTER `fetch failed`, so the
 * `/transport error:.*fetch failed/iu` discrimination still matches and the
 * `transport error` prefix still marks the failure as retryable.
 */
export function describeFetchError(error: unknown): string {
  const text = String(error)
  const cause = error instanceof Error ? (error as { cause?: unknown }).cause : undefined
  const code = cause instanceof Error
    ? (cause as NodeJS.ErrnoException).code
    : undefined
  if (typeof code === 'string' && code !== '') return `${text} [${code}]`
  const name = cause instanceof Error ? cause.constructor.name : undefined
  return name === undefined || name === 'Error' ? text : `${text} [${name}]`
}
