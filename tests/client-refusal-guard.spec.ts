/**
 * Source guard: a client `fetch` of a plugin route must CHECK `response.ok`
 * before reading the body.
 *
 * Why this exists. Issue #112 shipped with a real defect of exactly this shape:
 * the single-account "test" request in `AccountPool.tsx` was the one call in the
 * whole card that never looked at `response.ok`. When the Host answered
 * `409 {reason:'no-target-model'}` — a perfectly clear JSON refusal — the code
 * handed that body to `testLinesOf()`, which expected an SSE stream, produced no
 * rows, and the card reported `批量操作失败：账号池未返回可用的结果`. Three wrong
 * statements for one missing model, and nothing failed: the request "worked",
 * the body parsed, the UI just said something untrue.
 *
 * A behavioural test cannot catch this class — it needs a refusal to happen at
 * the right moment. A source guard can, because "did this call look at `.ok`"
 * is a property of the code, not of a run.
 *
 * Deliberately NOT included: a scan for `undefined` doing double duty as both
 * "absent" and "failed" (the `testOne` half of #112). That is a semantic
 * judgement — only a reader can say which meaning a given `undefined` carries —
 * so a mechanical rule would either miss it or drown the real hits in false
 * positives.
 *
 * @module dsh-connect-trae/tests/client-refusal-guard
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

/**
 * The client modules that talk to plugin routes.
 *
 * Kept in sync with `tests/request-url.spec.ts`'s list on purpose rather than
 * shared: the two guards answer different questions about the same files, and a
 * module added to one but not the other should be a visible diff, not a silent
 * import.
 */
const CLIENT_MODULES = [
  'AccountPool.tsx',
  'AccountTransfer.tsx',
  'OAuthSignIn.tsx',
  'ComposerPoints.tsx',
  'TraeModelLabel.tsx',
  'TraeUsageCard.tsx',
  'index.tsx',
] as const

/**
 * How far past `fetch(` to look for the `.ok` check.
 *
 * Wide enough to cover a call whose `await`/`.then` and the following `if` are
 * a few lines down (the largest real case is ~1200 characters), narrow enough
 * that a LATER request's `.ok` cannot vouch for an earlier one.
 */
const LOOKAHEAD = 1400

interface Offender {
  file: string
  line: number
}

/** Every `fetch(` whose enclosing statement never reads `.ok`. */
function unguardedFetches(source: string, file: string): Offender[] {
  const offenders: Offender[] = []
  for (const match of source.matchAll(/fetch\(/gu)) {
    const at = match.index
    const window = source.slice(at, at + LOOKAHEAD)
    if (/\.ok\b/u.test(window)) continue
    offenders.push({ file, line: source.slice(0, at).split('\n').length })
  }
  return offenders
}

describe('every client fetch checks response.ok before reading the body', () => {
  it('has no unguarded fetch in any client module', () => {
    const offenders: Offender[] = []
    for (const file of CLIENT_MODULES) {
      const source = readFileSync(new URL(`../src/client/${file}`, import.meta.url), 'utf8')
      offenders.push(...unguardedFetches(source, file))
    }
    // Named, not just counted: the failure must say which call to go fix.
    expect(offenders.map(o => `${o.file}:${o.line}`)).toEqual([])
  })

  it('catches the shape issue #112 shipped (a refusal read as a stream)', () => {
    // The guard is only worth its upkeep if it fails on the real defect, so the
    // defect is reproduced here as source text. This is the exact call that was
    // live in `AccountPool.tsx` at 52edb19: fetch, then straight into the
    // stream reader, with no `.ok` anywhere.
    const shipped = [
      'const response = await fetch(withTraePoolAccount(panel, \'test\', account.accountId), { method: \'POST\' })',
      'let sawAny = false',
      'for await (const line of testLinesOf(response)) {',
      '  applyTestLine(line)',
      '}',
    ].join('\n')
    expect(unguardedFetches(shipped, 'AccountPool.tsx')).toEqual([{ file: 'AccountPool.tsx', line: 1 }])
  })

  it('accepts the fixed shape, and a later request does not vouch for an earlier one', () => {
    const fixed = [
      'const response = await fetch(withTraePoolAccount(panel, \'test\', id), { method: \'POST\' })',
      'if (!response.ok) throw new Error(await poolFailureOf(t, response))',
      'for await (const line of testLinesOf(response)) {',
      '  applyTestLine(line)',
      '}',
    ].join('\n')
    expect(unguardedFetches(fixed, 'AccountPool.tsx')).toEqual([])

    // A guarded call followed by an unguarded one: the first `.ok` must not
    // cover the second. `LOOKAHEAD` bounds the window for exactly this reason.
    const mixed = [
      'const a = await fetch(urlA)',
      'if (!a.ok) throw new Error(await poolFailureOf(t, a))',
      'const body = await a.json()',
    ].join('\n') + '\n' + 'x'.repeat(LOOKAHEAD) + '\nconst b = await fetch(urlB)\nconst data = await b.json()'
    // Lines: 1 fetch-a, 2 its .ok, 3 its body, 4 the filler, 5 fetch-b.
    expect(unguardedFetches(mixed, 'AccountPool.tsx').map(o => o.line)).toEqual([5])
  })
})
