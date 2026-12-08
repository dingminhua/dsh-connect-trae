/**
 * A credential's HOST must survive the client dropping the top-level field
 * (issue #115).
 *
 * Trae CN 3.4.28 stopped writing `host` at the top level of the decrypted
 * `iCubeAuthInfo://icube.cloudide` payload. Enterprise/team installs now carry
 * the endpoints one level down, under `account.saasBootConfig`, and the desktop
 * `storage.json` keeps a plaintext `iCubeHostInfo` beside it.
 *
 * `normalizeTraeCredential` read only the top level, so `host` became `''`,
 * `refreshTraeCredential` threw `Trae refresh host is missing` on BOTH the
 * current and the legacy contract, and the enterprise panel sat at
 * `signed-out` forever — signing in again did not help, because the new
 * credential has no top-level host either.
 *
 * @module dsh-connect-trae/tests/credential-host
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { normalizeTraeCredential } from '../src/auth.ts'
import { refreshTraeCredential, TRAE_EXCHANGE_TOKEN_PATH } from '../src/refresh.ts'

/** The shape Trae CN 3.4.28 writes for a team install (values are fixtures). */
const enterprisePayload = {
  token: 'at-fixture',
  refreshToken: 'rt-fixture',
  expiredAt: '2030-01-01T00:00:00.000Z',
  refreshExpiredAt: '2031-01-01T00:00:00.000Z',
  userId: '100000000000000001',
  userRegion: { _aiRegion: 'cn-beijing' },
  // NOTE: no top-level `host` — that is the whole point.
  account: {
    username: 'demo-team-user',
    scope: 'saas',
    tenant_id: '200000000000000001',
    saas_product_type_name: '团队版',
    saasBootConfig: {
      consoleHost: 'https://console.enterprise.trae.cn',
      apiHost: 'https://api.trae.cn',
      remoteApi: 'https://work.enterprise.trae.cn',
      soloDomain: 'https://work.enterprise.trae.cn',
    },
  },
}

describe('credential host survives the missing top-level field (issue #115)', () => {
  it('falls back to account.saasBootConfig.apiHost', () => {
    const credential = normalizeTraeCredential(enterprisePayload, 'cn', 'desktop')
    expect(credential?.host).toBe('https://api.trae.cn')
  })

  it('prefers the top-level host when the client still writes one', () => {
    const credential = normalizeTraeCredential(
      { ...enterprisePayload, host: 'https://api.trae.cn' },
      'cn',
      'desktop',
    )
    expect(credential?.host).toBe('https://api.trae.cn')
  })

  it('does NOT fall back to consoleHost, which answers ExchangeToken with 404', () => {
    // The reporter measured console.enterprise.trae.cn -> 404 on
    // /trae/api/v3/oauth/ExchangeToken. Using it would move the failure from
    // "host missing" to "404", which is worse: it looks like a real answer.
    const payload = {
      ...enterprisePayload,
      account: {
        ...enterprisePayload.account,
        saasBootConfig: { consoleHost: 'https://console.enterprise.trae.cn' },
      },
    }
    expect(normalizeTraeCredential(payload, 'cn', 'desktop')?.host).not.toBe('https://console.enterprise.trae.cn')
  })

  it('keeps host empty when nothing declares one, so the failure stays honest', () => {
    // No top level, no saasBootConfig: inventing a host here would hide a real
    // missing-endpoint condition behind a wrong request.
    const credential = normalizeTraeCredential({ token: 'at-fixture', account: { username: 'demo-user' } }, 'cn', 'desktop')
    expect(credential?.host).toBe('')
  })
})

describe('refresh survives an empty host by falling back per region (issue #115)', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('refreshes a CN credential against api.trae.cn when host is empty', async () => {
    // Second layer of the fix. `normalizeTraeCredential` now recovers the host
    // from `saasBootConfig`, but a credential ALREADY SAVED with `host: ''`
    // (the reporter has 17 of them) must still refresh rather than staying dead
    // until the user signs in again.
    const urls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(url)
      return new Response(JSON.stringify({
        Result: { Token: 'fresh', RefreshToken: 'rt2', TokenExpireAt: Date.now() + 60_000 },
      }), { status: 200 })
    }))
    const { generateKeyPairSync } = await import('node:crypto')
    const { privateKey, publicKey } = generateKeyPairSync('ec', {
      namedCurve: 'P-256',
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })
    const outcome = await refreshTraeCredential(
      { accessToken: 'at', refreshToken: 'rt', userId: 'u', host: '', edition: 'cn', expiresAtMs: 0, source: 'desktop' },
      undefined,
      { deviceId: 'device-1', machineId: 'machine-1', deviceKeyPair: { privateKeyPEM: privateKey, publicKeyPEM: publicKey } },
    )
    expect(urls[0]).toBe(`https://api.trae.cn${TRAE_EXCHANGE_TOKEN_PATH}`)
    expect(outcome.accessToken).toBe('fresh')
  })

  it('does NOT invent a host for an edition with no verified default', async () => {
    // The fallback is per-region and only where the endpoint is KNOWN. An
    // unverified edition must keep failing honestly rather than guessing a host
    // that may not exist (see docs/INTL_SG_EVIDENCE.md).
    await expect(refreshTraeCredential(
      { accessToken: 'at', refreshToken: 'rt', userId: 'u', host: '', edition: 'ai' as never, expiresAtMs: 0, source: 'desktop' },
      undefined,
      undefined,
    )).rejects.toThrow(/refresh contract is not verified/)
  })
})
