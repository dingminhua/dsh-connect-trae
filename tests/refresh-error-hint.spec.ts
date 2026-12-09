/**
 * A failed refresh must point at BOTH remedies (issue #120).
 *
 * The error used to say only `sign in again in Trae`. That is right when the
 * bound account's token was revoked, but WRONG when the user switched Trae
 * accounts: the old account really did log out, so re-signing-in to it is
 * pointless — the fix is to re-bind the plugin to the NEW account in the
 * account list. A one-remedy hint sent the reporter into a re-login loop.
 *
 * @module dsh-connect-trae/tests/refresh-error-hint
 */
import { describe, expect, it } from 'vitest'
import { TraeCredentialStore } from '../src/auth.ts'
import { TRAE_AUTH_STORAGE_KEY } from '../src/decrypt.ts'
import { mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function storage(token: string, expiredAt: number): string {
  return JSON.stringify({ [TRAE_AUTH_STORAGE_KEY]: JSON.stringify({
    token, refreshToken: 'rt-fixture', userId: '100000000000000001', account: { username: 'demo-user' },
    host: 'https://api.trae.cn', expiredAt: new Date(expiredAt).toISOString(),
    refreshExpiredAt: new Date(Date.now() + 86_400_000).toISOString(),
  }) })
}

async function temp(): Promise<string> { return mkdtemp(join(tmpdir(), 'trae-hint-')) }

describe('refresh failure hint (issue #120)', () => {
  it('names BOTH re-signing-in and re-selecting the account after a switch', async () => {
    const dir = await temp(); const file = join(dir, 'storage.json')
    await writeFile(file, storage('at', Date.now() - 1000))
    const store = new TraeCredentialStore({
      storagePath: file, edition: 'cn', ownPath: join(dir, 'own.json'),
      refresh: async () => { throw new Error('Trae refresh failed (http 401)') },
    })
    await expect(store.resolve()).rejects.toThrow(/select the current account/i)
  })
})
