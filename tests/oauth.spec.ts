import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import {
  authCodeOfCallbackQuery,
  buildTraeAuthorizeUrl,
  generateTraeDeviceKeyPair,
  traePkcePair,
  TraeOAuthService,
  readTraeOAuthDeviceKeyPair,
  resolveSignInKeyPair,
} from '../src/oauth.ts'
import * as OAuth from '../src/oauth.ts'
import type { TraeOAuthStartResult } from '../src/oauth.ts'
import type { TraeCredential } from '../src/auth.ts'
import type { TraeIdentity } from '../src/identity.ts'

/**
 * 浏览器登录（OAuth）的协议与状态机。
 *
 * 这一层要钉住的性质，是「凭据只能从 loopback 回调进来」：
 *  - 授权 URL 的字段与官方 `buildLoginUrl` 一致（少一个字段，授权页就会
 *    把回调打到一个不存在的地址，用户看到的是登录成功但插件永远等不到）；
 *  - `authCodeInfo` 是 URL 编码过的 JSON，解析失败必须退化成「没有授权码」
 *    而不是抛出 JSON 语法错误；
 *  - start → pending → 浏览器回调 → done 的整条链路真的能走通（用真的
 *    loopback server，因为端口汇总正是最容易写错的一段）；
 *  - 轮询应答**只**带账号名与 id，token 一次都不出现。
 */

const EXCHANGE_MARK = '/trae/api/v3/oauth/ExchangeToken'
const USER_INFO_MARK = '/cloudide/api/v3/trae/GetUserInfo'

let home: string | undefined
let previousHome: string | undefined
afterEach(async () => {
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  previousHome = undefined
  if (home !== undefined) await rm(home, { recursive: true, force: true })
  home = undefined
})

/** 演示身份：形状真实、值全是假的（仓库守则：不写真实设备标识）。 */
function demoIdentity(over: Partial<TraeIdentity> = {}): TraeIdentity {
  return {
    edition: 'cn',
    machineId: 'machine-demo-0001',
    deviceId: 'device-demo-0001',
    appVersion: '3.4.46',
    buildVersion: '2.3.127174',
    osVersion: '10.0.26100',
    platform: 'win32',
    // 自带 keypair，`resolveSignInKeyPair` 就直接用它，不会往 DSH home 写文件。
    deviceKeyPair: generateTraeDeviceKeyPair(),
    ...over,
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

interface FetchCall {
  url: string
  body: unknown
  authorization?: string
  /** 官方 `getUserInfo` 的鉴权头：`x-cloudide-token`，不是 `Authorization`。 */
  cloudideToken?: string
  region?: string
}

/** 上游两条请求的替身；`calls` 让断言能看见实际发了什么。 */
function stubUpstream(options: {
  exchange?: unknown
  exchangeStatus?: number
  profile?: unknown
} = {}): { impl: typeof fetch, calls: FetchCall[] } {
  const calls: FetchCall[] = []
  // `RequestInfo` 是 DOM lib 里的名字，这里的 tsconfig 只带 Node 类型；写成
  // 具体联合类型既避开它，也和 `typeof fetch` 的签名兼容。
  const impl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    const headers = (init?.headers ?? {}) as Record<string, string>
    calls.push({
      url,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) as unknown : undefined,
      ...headers['Authorization'] === undefined ? {} : { authorization: headers['Authorization'] },
      ...headers['x-cloudide-token'] === undefined ? {} : { cloudideToken: headers['x-cloudide-token'] },
      ...headers['X-User-Region'] === undefined ? {} : { region: headers['X-User-Region'] },
    })
    if (url.includes(EXCHANGE_MARK)) {
      return jsonResponse(options.exchange ?? {
        Result: {
          Token: 'demo-access-token',
          RefreshToken: 'demo-refresh-token',
          TokenExpireDuration: 3600,
          RefreshExpireAt: 1_893_456_000_000,
        },
      }, options.exchangeStatus ?? 200)
    }
    if (url.includes(USER_INFO_MARK)) {
      return jsonResponse(options.profile ?? {
        Result: {
          Data: {
            UserInfo: { UserID: 'demo-user-1', Name: 'demo-user', Email: 'demo@example.invalid', AIRegion: 'CN' },
            TenantInfoBase: {},
          },
          HostInfo: { Api: 'https://api.trae.cn' },
        },
      })
    }
    return new Response('not found', { status: 404 })
  }) as typeof fetch
  return { impl, calls }
}

interface Harness {
  service: TraeOAuthService
  imports: Omit<TraeCredential, 'source'>[][]
  calls: FetchCall[]
}

function harness(options: {
  identity?: TraeIdentity
  exchange?: unknown
  exchangeStatus?: number
  profile?: unknown
} = {}): Harness {
  const imports: Omit<TraeCredential, 'source'>[][] = []
  const upstream = stubUpstream(options)
  const service = new TraeOAuthService({
    identity: async () => options.identity ?? demoIdentity(),
    store: () => ({
      async importAccounts(values: readonly Omit<TraeCredential, 'source'>[]): Promise<string[]> {
        imports.push([...values])
        return values.map(value => value.userId)
      },
    }),
    fetchImpl: upstream.impl,
  })
  return { service, imports, calls: upstream.calls }
}

/** 回调地址，就是授权 URL 里 `auth_callback_url` 那一段。 */
function callbackUrlOf(started: TraeOAuthStartResult): string {
  const value = new URL(started.url).searchParams.get('auth_callback_url')
  if (value === null) throw new Error('authorize URL carries no auth_callback_url')
  return value
}

/** 走一遍浏览器那侧的动作：带着 authCodeInfo 打回 loopback。 */
async function browserReturns(callbackUrl: string, authCode = 'demo-auth-code'): Promise<number> {
  const query = encodeURIComponent(JSON.stringify({ AuthCode: authCode }))
  const answer = await fetch(`${callbackUrl}?authCodeInfo=${query}`)
  return answer.status
}

function stateOf(started: TraeOAuthStartResult): string {
  return new URL(started.url).searchParams.get('state') ?? ''
}

async function browserReturnsFor(started: TraeOAuthStartResult, authCode = 'demo-auth-code'): Promise<Response> {
  const url = new URL(callbackUrlOf(started))
  url.searchParams.set('state', stateOf(started))
  url.searchParams.set('authCodeInfo', JSON.stringify({ AuthCode: authCode }))
  return fetch(url)
}

describe('PKCE', () => {
  it('builds the 48-byte verifier and its S256 challenge', () => {
    const { codeVerifier, codeChallenge } = traePkcePair()
    // randomBytes(48) → base64url 64 chars, no padding.
    expect(codeVerifier).toMatch(/^[A-Za-z0-9_-]{64}$/u)
    expect(codeChallenge).toBe(createHash('sha256').update(codeVerifier).digest('base64url'))
    expect(codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/u)
    expect(traePkcePair().codeVerifier).not.toBe(codeVerifier)
  })
})

describe('authorize URL', () => {
  const build = (edition: TraeIdentity['edition']): URL => new URL(buildTraeAuthorizeUrl({
    consoleHost: 'https://www.trae.cn',
    clientId: 'client-demo',
    edition,
    buildVersion: '2.3.127174',
    callbackUrl: 'http://127.0.0.1:41234/authorize',
    identity: demoIdentity({ edition }),
    platformCode: 'IDE_PC',
    codeChallenge: 'challenge-demo',
    state: 'state-demo',
    traceId: 'trace-demo',
  }))

  it('carries every field the authorisation page reads', () => {
    const url = build('cn')
    expect(url.origin + url.pathname).toBe('https://www.trae.cn/authorization')
    const query = url.searchParams
    expect(query.get('login_version')).toBe('1')
    expect(query.get('auth_from')).toBe('trae')
    expect(query.get('login_channel')).toBe('native_ide')
    expect(query.get('auth_type')).toBe('local')
    expect(query.get('client_id')).toBe('client-demo')
    expect(query.get('plugin_version')).toBe('2.3.127174')
    expect(query.get('auth_callback_url')).toBe('http://127.0.0.1:41234/authorize')
    expect(query.get('machine_id')).toBe('machine-demo-0001')
    expect(query.get('device_id')).toBe('device-demo-0001')
    expect(query.get('x_device_type')).toBe('windows')
    expect(query.get('x_app_type')).toBe('IDE_PC')
    expect(query.get('code_challenge')).toBe('challenge-demo')
    expect(query.get('code_challenge_method')).toBe('S256')
    expect(query.get('state')).toBe('state-demo')
    // 这两个参数就是授权页愿意提供扫码 / 手机号入口的原因。
    expect(query.get('doubao_passport')).toBe('1')
    expect(query.get('loginScope')).toBe('toc')
  })

  it('reports a SOLO package as a solo sign-in', () => {
    for (const edition of ['solo', 'solo-sg'] as const) {
      expect(build(edition).searchParams.get('auth_from')).toBe('solo')
    }
  })
})

describe('callback query', () => {
  it('reads AuthCode out of the URL-encoded authCodeInfo JSON', () => {
    const query = encodeURIComponent(JSON.stringify({ AuthCode: 'abc-123' }))
    expect(authCodeOfCallbackQuery(`authCodeInfo=${query}`)).toBe('abc-123')
    // 未编码的 JSON 也要能读：官方页面两种都可能出现。
    expect(authCodeOfCallbackQuery('authCodeInfo={"AuthCode":"abc-123"}')).toBe('abc-123')
  })

  it('degrades to an empty code instead of throwing', () => {
    expect(authCodeOfCallbackQuery('')).toBe('')
    expect(authCodeOfCallbackQuery('authCodeInfo=')).toBe('')
    expect(authCodeOfCallbackQuery('authCodeInfo=not-json')).toBe('')
    expect(authCodeOfCallbackQuery(`authCodeInfo=${encodeURIComponent('[1,2,3]')}`)).toBe('')
    expect(authCodeOfCallbackQuery('somethingElse=1')).toBe('')
  })
})

describe('sign-in state machine', () => {
  it('binds a one-off loopback server and reports pending until the browser returns', async () => {
    const { service, calls } = harness()
    try {
      const started = await service.start('cn')
      expect(started.loginId).not.toBe('')
      const callbackUrl = callbackUrlOf(started)
      expect(callbackUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/authorize$/u)
      // 只有回调地址回来了，才说明 loopback server 真的起来了。
      expect(await service.poll('cn', started.loginId)).toMatchObject({ state: 'pending' })
      expect(calls).toHaveLength(0)

      expect((await browserReturnsFor(started)).status).toBe(200)

      const settled = await service.poll('cn', started.loginId)
      expect(settled).toMatchObject({ state: 'done', accountName: 'demo-user', accountId: 'demo-user-1' })
      // 轮询应答绝不带 token。
      expect(JSON.stringify(settled)).not.toContain('demo-access-token')
    } finally {
      service.dispose()
    }
  })

  it('exchanges the code with the PKCE verifier and stores one credential', async () => {
    const { service, imports, calls } = harness()
    try {
      const started = await service.start('cn')
      await browserReturnsFor(started, 'code-from-browser')

      const exchange = calls.find(call => call.url.includes(EXCHANGE_MARK))
      expect(exchange?.body).toMatchObject({
        ClientID: expect.any(String) as unknown,
        AuthCode: 'code-from-browser',
        CodeVerifier: expect.any(String) as unknown,
        IDEVersion: '3.4.46',
        DeviceInfo: {
          DeviceID: 'device-demo-0001',
          MachineID: 'machine-demo-0001',
          DeviceType: 'PC',
          OSInfo: 'windows',
          DevicePublicKey: expect.any(String) as unknown,
        },
      })
      // 公钥必须是 PEM，否则服务端登记的设备与之后 refresh 的签名对不上。
      const deviceInfo = (exchange?.body as { DeviceInfo?: { DevicePublicKey?: string } } | undefined)?.DeviceInfo
      expect(deviceInfo?.DevicePublicKey?.startsWith('-----BEGIN PUBLIC KEY-----')).toBe(true)

      const profile = calls.find(call => call.url.includes(USER_INFO_MARK))
      // 官方 `getHeaders(token)` 只带 `Content-Type` 与 `x-cloudide-token`；
      // `GetUserInfo` 被 `solo-lite-websocket-headers` 拦截器列进跳过名单，
      // 所以它收到的 `Authorization` / `X-User-Region` 恒为空 —— 发了反而 401。
      expect(profile?.cloudideToken).toBe('demo-access-token')
      expect(profile?.authorization).toBeUndefined()
      expect(profile?.region).toBeUndefined()

      expect(imports).toHaveLength(1)
      expect(imports[0]?.[0]).toMatchObject({
        accessToken: 'demo-access-token',
        refreshToken: 'demo-refresh-token',
        userId: 'demo-user-1',
        accountName: 'demo-user',
        host: 'https://api.trae.cn',
        edition: 'cn',
      })
    } finally {
      service.dispose()
    }
  })

  it('settles on error when the exchange is refused, and stores nothing', async () => {
    const { service, imports } = harness({ exchangeStatus: 500 })
    try {
      const started = await service.start('cn')
      expect((await browserReturnsFor(started)).status).toBe(500)
      const settled = await service.poll('cn', started.loginId)
      expect(settled.state).toBe('error')
      expect(settled.error ?? '').toContain('ExchangeToken')
      expect(imports).toHaveLength(0)
    } finally {
      service.dispose()
    }
  })

  // 官方的 `GetUserInfo` 应答有两套形状，两条分支都在用：iCube/SaaS 读嵌套的
  // `Result.Data.UserInfo`，marscode 直接把 `Result` 当用户信息读（`ScreenName`、
  // `NonPlainTextEmail`、`UserID`）。只认嵌套那一套时，走平铺分支就是
  // 「HTTP 200 但账号名与 userId 全空」，存下来的凭据没人认得出来。
  it('reads the flat marscode profile shape as well as the nested one', async () => {
    const { service, imports } = harness({
      profile: {
        Result: {
          UserID: 'demo-flat-1',
          ScreenName: 'demo-flat-user',
          NonPlainTextEmail: 'demo-flat@example.invalid',
          AIRegion: 'CN',
          UIDFusionInfo: { businessUid: 'demo-biz-1' },
        },
      },
    })
    try {
      const started = await service.start('cn')
      await browserReturnsFor(started)
      const settled = await service.poll('cn', started.loginId)
      expect(settled).toMatchObject({ state: 'done', accountName: 'demo-flat-user', accountId: 'demo-flat-1' })
      expect(imports).toHaveLength(1)
      expect(imports[0]?.[0]).toMatchObject({
        userId: 'demo-flat-1',
        accountName: 'demo-flat-user',
        uidFusionInfo: { businessUid: 'demo-biz-1' },
      })
    } finally {
      service.dispose()
    }
  })

  it('reports an error when the browser comes back without a code', async () => {
    const { service, imports } = harness()
    try {
      const started = await service.start('cn')
      const url = new URL(callbackUrlOf(started))
      url.searchParams.set('state', stateOf(started))
      url.searchParams.set('nothing', '1')
      const answer = await fetch(url)
      expect(answer.status).toBe(400)
      const settled = await service.poll('cn', started.loginId)
      expect(settled.state).toBe('error')
      expect(settled.error ?? '').toContain('authorisation code')
      expect(imports).toHaveLength(0)
    } finally {
      service.dispose()
    }
  })

  it('rejects a callback with the wrong state without settling the session', async () => {
    const { service, imports } = harness()
    try {
      const started = await service.start('cn')
      const url = new URL(callbackUrlOf(started))
      url.searchParams.set('state', 'wrong-state')
      url.searchParams.set('authCodeInfo', JSON.stringify({ AuthCode: 'demo-auth-code' }))
      expect((await fetch(url)).status).toBe(400)
      await expect(service.poll('cn', started.loginId)).resolves.toMatchObject({ state: 'pending' })
      expect(imports).toHaveLength(0)
      expect((await browserReturnsFor(started)).status).toBe(200)
      await expect(service.poll('cn', started.loginId)).resolves.toMatchObject({ state: 'done' })
    } finally {
      service.dispose()
    }
  })

  it('escapes an upstream account name in the callback page', async () => {
    const { service } = harness({
      profile: { Result: { Data: { UserInfo: { UserID: 'demo-user-1', Name: '</p><script>globalThis.__oauthXss=1</script><p>', AIRegion: 'CN' } } } },
    })
    try {
      const started = await service.start('cn')
      const response = await browserReturnsFor(started)
      const html = await response.text()
      expect(response.status).toBe(200)
      expect(html).not.toContain('<script>')
      expect(html).toContain('&lt;script&gt;')
      expect(response.headers.get('content-security-policy')).toContain("script-src 'none'")
    } finally {
      service.dispose()
    }
  })

  it('refuses a session id that belongs to another panel or does not exist', async () => {
    const { service } = harness()
    try {
      const started = await service.start('cn')
      // enterprise 共用 cn 的凭据存储，但会话是 per-panel 的：拿 cn 的 id 去
      // enterprise 轮询必须被挡住，否则一个面板能读走另一个面板的登录结果。
      expect(await service.poll('enterprise', started.loginId)).toMatchObject({ state: 'error' })
      expect(await service.poll('cn', 'no-such-session')).toMatchObject({ state: 'error' })
    } finally {
      service.dispose()
    }
  })

  it('cancels a pending session and drops its loopback server', async () => {
    const { service } = harness()
    try {
      const started = await service.start('cn')
      await service.cancel('cn', started.loginId)
      expect(await service.poll('cn', started.loginId)).toMatchObject({ state: 'error' })
      // 服务已经关掉：再打一次回调不会有人接。
      await expect(fetch(`${callbackUrlOf(started)}?authCodeInfo=%7B%22AuthCode%22%3A%22x%22%7D`)).rejects.toThrow()
    } finally {
      service.dispose()
    }
  })

  it('aborts an in-flight token exchange when the session is cancelled', async () => {
    const imports: Omit<TraeCredential, 'source'>[][] = []
    let markExchange: (() => void) | undefined
    const exchangeStarted = new Promise<void>(resolve => { markExchange = resolve })
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      markExchange?.()
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    }) as typeof fetch
    const service = new TraeOAuthService({
      identity: async () => demoIdentity(),
      store: () => ({ async importAccounts(values) { imports.push([...values]); return values.map(value => value.userId) } }),
      fetchImpl,
    })
    try {
      const started = await service.start('cn')
      const callback = browserReturnsFor(started)
      await exchangeStarted
      await service.cancel('cn', started.loginId)
      const outcome = await Promise.race([
        callback.then(() => 'returned', () => 'aborted'),
        new Promise<string>(resolve => setTimeout(() => resolve('timed-out'), 200)),
      ])
      expect(outcome).not.toBe('timed-out')
      expect(imports).toHaveLength(0)
      await expect(service.poll('cn', started.loginId)).resolves.toMatchObject({ state: 'error' })
    } finally {
      service.dispose()
    }
  })

  it('persists an OAuth keypair that can be merged into a CLI identity for refresh', async () => {
    home = await mkdtemp(join(tmpdir(), 'trae-oauth-home-'))
    previousHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
    const identity = demoIdentity()
    delete identity.deviceKeyPair
    const keyPair = await resolveSignInKeyPair(identity)
    await expect(readTraeOAuthDeviceKeyPair()).resolves.toEqual({
      privateKeyPEM: keyPair.privateKeyPEM.trim(),
      publicKeyPEM: keyPair.publicKeyPEM.trim(),
    })
    const merge = (OAuth as { withTraeOAuthDeviceKeyPair?: unknown }).withTraeOAuthDeviceKeyPair
    expect(merge).toBeTypeOf('function')
    const cliIdentity = { edition: 'cn' as const, machineId: identity.machineId, deviceId: identity.deviceId, platform: 'win32' as const }
    await expect((merge as (value: typeof cliIdentity) => Promise<typeof cliIdentity>)(cliIdentity)).resolves.toMatchObject({
      deviceKeyPair: { privateKeyPEM: keyPair.privateKeyPEM.trim(), publicKeyPEM: keyPair.publicKeyPEM.trim() },
    })
    const stored = JSON.parse(await readFile(join(home, '.trae-oauth-device.json'), 'utf8')) as Record<string, unknown>
    expect(stored).toMatchObject({ edition: 'cn', deviceId: identity.deviceId, machineId: identity.machineId })
  })

  it('single-flights first keypair creation across concurrent sign-ins', async () => {
    home = await mkdtemp(join(tmpdir(), 'trae-oauth-race-'))
    previousHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
    const identity = demoIdentity()
    delete identity.deviceKeyPair
    const [first, second] = await Promise.all([
      resolveSignInKeyPair(identity),
      resolveSignInKeyPair(identity),
    ])
    expect(first).toEqual(second)
    await expect(readTraeOAuthDeviceKeyPair(identity)).resolves.toEqual({
      privateKeyPEM: first.privateKeyPEM.trim(),
      publicKeyPEM: first.publicKeyPEM.trim(),
    })
  })

  it('fails loudly for a region whose sign-in host is not wired', async () => {
    const { service } = harness({ identity: demoIdentity({ edition: 'sg' }) })
    try {
      // `ai` 的 OAuth console host 从未实测过，宁可报错也不注册一台来路不明的设备。
      await expect(service.start('ai')).rejects.toThrow(/not wired/u)
    } finally {
      service.dispose()
    }
  })

  it('limits concurrent starts to four pending sessions', async () => {
    const { service } = harness()
    try {
      const results = await Promise.allSettled(Array.from({ length: 5 }, () => service.start('cn')))
      expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(4)
      expect(results.filter(result => result.status === 'rejected')).toHaveLength(1)
    } finally {
      service.dispose()
    }
  })
})
