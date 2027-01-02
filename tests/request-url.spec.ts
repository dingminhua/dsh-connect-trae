/**
 * Sub-path-safe request URLs — the reverse-proxy 502.
 *
 * When DSH is mounted under a path prefix (e.g. the fnOS gateway serving it at
 * `/app/Harness/dsh/`), a hardcoded `fetch('/plugins/...')` resolves against the
 * SITE ROOT and loses the prefix. The gateway then answers its own HTML page —
 * measured on a real deployment, `location /p` (a prefix match for its photo
 * app) swallowed the request and forwarded it to a socket that was not running,
 * so the answer was a 502 `<!doctype html>`:
 *
 * ```
 * connect() to unix:/var/run/trim_photos.sock failed (111: Connection refused)
 *   request: "POST /plugins/dsh-connect-trae/transfer?region=cn&action=preview"
 * ```
 *
 * The card's `response.json()` then throws `Unexpected token '<'`. DSH itself
 * resolves its own API paths against `document.baseURI`; these tests pin the
 * plugin's equivalent, with the base injected so they run in Node.
 *
 * @module dsh-connect-trae/tests/request-url
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolveRequestUrl } from '../src/client/request-url.ts'

const PATH = '/plugins/dsh-connect-trae/transfer?region=cn&action=preview'

describe('resolveRequestUrl', () => {
  it('leaves the path unchanged at the site root (direct / desktop deployment)', () => {
    // Byte-for-byte the old URL: this is the assertion that makes the fix
    // safe to ship to every existing user, not only the ones behind a proxy.
    expect(resolveRequestUrl(PATH, 'http://127.0.0.1:13080/')).toBe(PATH)
    expect(resolveRequestUrl(PATH, 'dsh-app://app/')).toBe(PATH)
  })

  it('prepends a gateway sub-path when DSH is mounted under one', () => {
    expect(resolveRequestUrl(PATH, 'https://nas.example:2639/app/Harness/dsh/'))
      .toBe('/app/Harness/dsh/plugins/dsh-connect-trae/transfer?region=cn&action=preview')
  })

  it('keeps query strings and never changes the origin', () => {
    const out = resolveRequestUrl('/plugins/x?a=1&b=2', 'https://nas.example:2639/app/Harness/dsh/')
    expect(out).toBe('/app/Harness/dsh/plugins/x?a=1&b=2')
    // Origin-relative result only — no scheme/host, so same-origin credentials
    // keep their meaning and no base can redirect the request off-box.
    expect(out.startsWith('/')).toBe(true)
    expect(out).not.toContain('://')
  })

  it('ignores a base query/hash and falls back safely on bad input', () => {
    expect(resolveRequestUrl('/plugins/x', 'https://nas.example:2639/app/Harness/dsh/?q=1#f'))
      .toBe('/app/Harness/dsh/plugins/x')
    // No `document` in Node: the old behaviour, unchanged.
    expect(resolveRequestUrl(PATH, undefined)).toBe(PATH)
    // An unparseable base must not turn a working request into a crash.
    expect(resolveRequestUrl(PATH, 'not a url')).toBe(PATH)
  })
})

describe('every client fetch of a plugin route goes through resolveRequestUrl', () => {
  // Source guard. A new route added with a bare `fetch('/plugins/...')` would
  // silently break sub-path deployments, and a behavioural test at the site
  // root cannot see it (at `/` both forms produce the same URL). This is the
  // only way to catch "the next caller forgot to wrap" without a browser at a
  // prefixed base.
  const CLIENT_MODULES = [
    'AccountPool.tsx',
    'AccountTransfer.tsx',
    'OAuthSignIn.tsx',
    'ComposerPoints.tsx',
    'TraeModelLabel.tsx',
    'TraeUsageCard.tsx',
    'index.tsx',
  ] as const

  it('has no unwrapped fetch in any client module', () => {
    const offenders: string[] = []
    for (const file of CLIENT_MODULES) {
      const source = readFileSync(new URL(`../src/client/${file}`, import.meta.url), 'utf8')
      // Every `fetch(` in these modules addresses a plugin route. The call may
      // be split across lines (`fetch(\n  resolveRequestUrl(...)`), so the check
      // looks at what follows the opening paren rather than at the same line.
      const call = /fetch\(([\s\S]{0,80}?)\)/gu
      for (const match of source.matchAll(call)) {
        const argument = match[1]?.trimStart() ?? ''
        if (!argument.startsWith('resolveRequestUrl(')) {
          offenders.push(`${file}: fetch(${argument.slice(0, 40)}…`)
        }
      }
    }
    expect(offenders).toEqual([])
  })

  it('imports the helper in every module that fetches', () => {
    for (const file of CLIENT_MODULES) {
      const source = readFileSync(new URL(`../src/client/${file}`, import.meta.url), 'utf8')
      expect(source, `${file} must import resolveRequestUrl`).toContain(
        "import { resolveRequestUrl } from './request-url.ts'",
      )
    }
  })

  it('keeps the server-side route constants absolute', () => {
    // The Host registers these routes at the SITE ROOT; only the browser half
    // may rewrite a URL. A relative constant would break direct deployments,
    // where the page base is `/` and a relative path has nothing to resolve
    // against. Enumerated from the source rather than hardcoded, so a route
    // added later is covered without touching this list.
    const source = readFileSync(new URL('../src/status-paths.ts', import.meta.url), 'utf8')
    const declarations = [...source.matchAll(
      /export const (TRAE_\w*_PATH) = '([^']*)'/gu,
    )].map(m => ({ name: m[1] ?? '', value: m[2] ?? '' }))

    // Every route constant in this module is exported under `TRAE_*_PATH`.
    expect(declarations.length).toBeGreaterThanOrEqual(9)
    for (const { name, value } of declarations) {
      expect(value, `${name} must stay absolute`).toMatch(/^\/plugins\/dsh-connect-trae\//u)
    }
    // And the bridge module must stay free of the browser helper. Checked
    // against the code only: the word "document" is ordinary prose in that
    // module's comments ("the usage document"), so a whole-file match would
    // assert nothing.
    expect(source).not.toContain('resolveRequestUrl')
    const code = source.replace(/\/\*[\s\S]*?\*\//gu, '').replace(/^\s*\/\/.*$/gmu, '')
    expect(code).not.toMatch(/\bdocument\b|\bwindow\b/u)
  })
})
