/**
 * Trae OAuth sign-in — add an account by authorising in a browser, without
 * requiring the Trae desktop app to be signed in first.
 *
 * 逆向依据（Trae CN 3.4.46，`resources/app/out/main.js`）：
 *
 *   - `out-build/vs/code/electron-main/oauth/userLogin/loginUrlBuilder.js` 的
 *     `C_e.buildLoginUrl` 拼出授权页：
 *     `${consoleHost}/authorization?login_version=1&auth_from=…&client_id=…`
 *     `&login_trace_id=…&auth_callback_url=http://127.0.0.1:{port}/authorize`
 *     `&machine_id=…&device_id=…&<设备头 + PKCE>`。
 *   - `out-build/vs/code/electron-main/oauth/oauthLocalServer.js` 起一个**只
 *     监听 127.0.0.1** 的一次性 HTTP server，路径常量为 `/login-confirm`、
 *     `/login-success`、`/authorize`；浏览器回调打到 `/authorize`，query 原样
 *     交给 authCodeHandler。
 *   - `oauth/marscode/login.js` 的 `convertCredentialToUserInfo` 解析
 *     `authCodeInfo`（JSON，字段 `AuthCode`），配合 `codeVerifier` 调
 *     `exchangeTokenByAuthCode`。
 *   - `ExchangeToken` body：
 *     `{ ClientID, AuthCode, CodeVerifier, DeviceInfo, IDEVersion }`，
 *     `DeviceInfo` 里带 `DevicePublicKey`（本次登录登记的 SPKI PEM）。
 *   - 拿到 `Token` 后再 `POST /cloudide/api/v3/trae/GetUserInfo` 取账号资料。
 *     注意这条请求的鉴权头是 **`x-cloudide-token: <token>`**，不是
 *     `Authorization: Cloud-IDE-JWT`：官方 `request.js` 的 `getHeaders(token)`
 *     只返回 `{ 'Content-Type', 'x-cloudide-token' }`，而
 *     `solo-lite-websocket-headers` 拦截器把 `GetUserInfo`、`ExchangeToken`、
 *     `CheckLogin` 三条路径直接列进跳过名单，不会给它们补 `Authorization` /
 *     `X-User-Region`。发那两个头反而 401。
 *
 * 也就是说：**官方没有“客户端内二维码”**，它是「浏览器授权页 + loopback 回调」。
 * 授权页本身（`https://www.trae.cn/authorization`）就是一个带扫码入口的登录页，
 * 所以用户体感仍是扫码登录，只是二维码由浏览器页面渲染。这里复刻同一条链路：
 * 授权页在用户自己的浏览器里打开，回调打回插件自己起的一次性 loopback server。
 *
 * 与 `dsh-connect-workbuddy` 的 `src/oauth.ts` 同构：两步 `start` / `poll`，
 * 会话状态只活在进程内，拿到凭据即终结，落盘交给 `TraeCredentialStore`
 * （`importAccounts`），因此与桌面端发现的账号共用同一套发现/选择/刷新机制。
 *
 * @module dsh-connect-trae/oauth
 */

import { createHash, generateKeyPairSync, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'
import { withFileLock, writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { normalizeTraeCredential, normalizeTraeUidFusionInfo } from './auth.ts'
import type { TraeCredential } from './auth.ts'
import type { TraeDeviceKeyPair, TraeIdentity } from './identity.ts'
import type { TraeEdition } from './paths.ts'
import { refreshClientIdOf, refreshPlatformCodeOf } from './refresh.ts'
import { regionOfPanel, type TraePanel, type TraeRegion } from './region.ts'

/** The browser page the desktop client opens for every non-USDS sign-in. */
const AUTHORIZE_PAGE_PATH = '/authorization'

/** The loopback path the browser is told to come back to (`km.AUTHORIZE`). */
const CALLBACK_PATH = '/authorize'

/** The loopback path the official client also serves, kept for completeness. */
const LOGIN_CONFIRM_PATH = '/login-confirm'

/** Current token-exchange endpoint, relative to the API host. */
const EXCHANGE_TOKEN_PATH = '/trae/api/v3/oauth/ExchangeToken'

/** Account profile endpoint, relative to the API host. */
const USER_INFO_PATH = '/cloudide/api/v3/trae/GetUserInfo'

/**
 * Per-region site hosts.
 *
 * ONLY `cn` is listed. The international OAuth host is genuinely unverified:
 * `refresh.ts` records that only the CN exchange endpoint was measured, and a
 * sign-in against a guessed host would register a device on a cluster that may
 * not exist. An unlisted region therefore fails loudly at `start` instead of
 * shipping a credential nobody can refresh.
 */
const CONSOLE_HOST: Readonly<Partial<Record<TraeRegion, string>>> = {
  cn: 'https://www.trae.cn',
}

const API_HOST: Readonly<Partial<Record<TraeRegion, string>>> = {
  cn: 'https://api.trae.cn',
}

/** Plugin-owned file holding a keypair this plugin itself registered. */
export const OAUTH_DEVICE_FILENAME = '.trae-oauth-device.json'

/**
 * How long a started sign-in may wait for the browser before it is torn down.
 *
 * Same value the official client uses for its loopback server
 * (`OAuthLocalServer.TIMEOUT_MS = 30 min`): long enough that a user who walks
 * away to fetch a verification code still lands on a live server.
 */
const AUTHORIZATION_TIMEOUT_MS = 30 * 60_000

/** How long a settled session's result stays readable by a poll. */
const SETTLED_RETENTION_MS = 5 * 60_000

/** Everything one callback needs, captured when the sign-in started. */
interface LoginAttempt {
  readonly panel: TraePanel
  readonly apiHost: string
  readonly edition: TraeEdition
  readonly keyPair: TraeDeviceKeyPair
  readonly identity: TraeIdentity
  readonly codeVerifier: string
  readonly state: string
}

/** One started sign-in: the loopback server plus everything the exchange needs. */
interface LoginSession {
  readonly id: string
  readonly panel: TraePanel
  readonly close: () => void
  readonly abort: AbortController
  handled: boolean
  /** Authorisation timeout while pending; retention timer once settled. */
  timer: NodeJS.Timeout
  state: 'pending' | 'done' | 'error'
  accountName?: string
  accountId?: string
  error?: string
}

/** What `start` hands the card: the id to poll and the URL to open. */
export interface TraeOAuthStartResult {
  loginId: string
  url: string
}

/** One poll answer. `pending` means "the browser has not come back yet". */
export interface TraeOAuthPollResult {
  state: 'pending' | 'done' | 'error'
  accountName?: string
  accountId?: string
  error?: string
}

/** The Host-side surface the settings route calls. */
export interface TraeOAuthDeps {
  start(panel: TraePanel): Promise<TraeOAuthStartResult>
  poll(panel: TraePanel, loginId: string): Promise<TraeOAuthPollResult>
  cancel?(panel: TraePanel, loginId: string): Promise<void>
  /** Release every loopback server (plugin unload). */
  dispose?(): void
}

/**
 * The slice of `TraeCredentialStore` a sign-in needs.
 *
 * Narrow on purpose: a browser sign-in only ever ADDS an account copy, and
 * `importAccounts` already merges onto the existing document instead of
 * replacing it, so a freshly signed-in account cannot drop the ones the user
 * already had.
 */
export interface TraeOAuthCredentialSink {
  importAccounts(credentials: readonly Omit<TraeCredential, 'source'>[]): Promise<string[]>
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** `OSInfo` / `DeviceType` spelling the official client sends. */
function platformWord(platform: NodeJS.Platform): string {
  return platform === 'darwin' ? 'mac' : platform === 'win32' ? 'windows' : platform
}

/**
 * PKCE pair, exactly as `oet()` builds it: 48 random bytes base64url, and the
 * base64url SHA-256 of that string as the challenge (S256).
 */
export function traePkcePair(): { codeVerifier: string; codeChallenge: string } {
  const codeVerifier = randomBytes(48).toString('base64url')
  const codeChallenge = createHash('sha256').update(codeVerifier).digest('base64url')
  return { codeVerifier, codeChallenge }
}

/** Generate the EC P-256 keypair the official client registers per device. */
export function generateTraeDeviceKeyPair(): TraeDeviceKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync('ec', {
    namedCurve: 'P-256',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  return { privateKeyPEM: privateKey.trim(), publicKeyPEM: publicKey.trim() }
}

/** Where this plugin keeps a keypair it registered itself. */
export function traeOAuthDevicePath(): string {
  return join(resolveDshHome(), OAUTH_DEVICE_FILENAME)
}

/**
 * Read the keypair a PREVIOUS browser sign-in registered.
 *
 * A machine with a signed-in Trae app already carries a registered keypair in
 * `storage.json` and never needs this file. It exists for the machine that has
 * no desktop install at all: sign-in still works (it registers a fresh key with
 * the new device), but a later refresh must sign its `DeviceProof` with the SAME
 * key or upstream answers `20403 Token device not match`. Persisting it here is
 * what keeps that second step possible.
 */
export async function readTraeOAuthDeviceKeyPair(identity?: TraeIdentity): Promise<TraeDeviceKeyPair | undefined> {
  try {
    const raw = recordOf(JSON.parse(await readFile(traeOAuthDevicePath(), 'utf8')) as unknown)
    const privateKeyPEM = textOf(raw?.['privateKeyPEM'])
    const publicKeyPEM = textOf(raw?.['publicKeyPEM'])
    if (privateKeyPEM === '' || publicKeyPEM === '') return undefined
    // Older copies carried only the keypair. When metadata is present it must
    // match the installation asking for it, or a refresh would sign a device
    // proof with a key registered for another machine/edition.
    if (identity !== undefined) {
      const edition = textOf(raw?.['edition'])
      const deviceId = textOf(raw?.['deviceId'])
      const machineId = textOf(raw?.['machineId'])
      if ((edition !== '' && edition !== identity.edition)
        || (deviceId !== '' && deviceId !== identity.deviceId)
        || (machineId !== '' && machineId !== identity.machineId)) return undefined
    }
    return { privateKeyPEM, publicKeyPEM }
  } catch {
    return undefined
  }
}

/** Persist the keypair atomically; a failure must abort before authorization. */
async function saveTraeOAuthDeviceKeyPair(identity: TraeIdentity, keyPair: TraeDeviceKeyPair): Promise<void> {
  await writeFileAtomic(traeOAuthDevicePath(), `${JSON.stringify({
    edition: identity.edition,
    deviceId: identity.deviceId,
    machineId: identity.machineId,
    ...keyPair,
  }, null, 2)}\n`, { mode: 0o600, dirMode: 0o700 })
}

/** Merge the plugin-registered OAuth keypair into a desktop/CLI identity. */
export async function withTraeOAuthDeviceKeyPair(identity: TraeIdentity): Promise<TraeIdentity> {
  if (identity.deviceKeyPair !== undefined) return identity
  const stored = await readTraeOAuthDeviceKeyPair(identity)
  return stored === undefined ? identity : { ...identity, deviceKeyPair: stored }
}

/**
 * The keypair this sign-in should present, creating one only when the machine
 * has registered none.
 *
 * Order matters: the install's own key WINS, because it is the key the app's
 * existing device registration is bound to. Minting a second key beside it
 * would leave two registrations for one device id.
 */
export async function resolveSignInKeyPair(identity: TraeIdentity): Promise<TraeDeviceKeyPair> {
  if (identity.deviceKeyPair !== undefined) return identity.deviceKeyPair
  // First sign-in can be started from several cards at once. The read,
  // generate and replace must be one transaction: otherwise two sessions
  // register different public keys and the last file write makes the other
  // account impossible to refresh (20403 Token device not match).
  return withFileLock(traeOAuthDevicePath(), async () => {
    const stored = await readTraeOAuthDeviceKeyPair(identity)
    if (stored !== undefined) return stored
    const created = generateTraeDeviceKeyPair()
    await saveTraeOAuthDeviceKeyPair(identity, created)
    return created
  })
}

/** The `auth_from` value: SOLO packages say `solo`, everything else `trae`. */
function authFromOf(edition: TraeEdition): 'trae' | 'solo' {
  return edition === 'solo' || edition === 'solo-sg' ? 'solo' : 'trae'
}

/**
 * Build the authorisation page URL.
 *
 * Field-for-field what `C_e.buildLoginUrl` produces for a non-USDS sign-in,
 * minus the optional `email` / `channel_name` / `click_id` decorations (those
 * only pre-fill a form, and this plugin has nothing to pre-fill). Exported so a
 * test can assert the query without starting a server.
 */
export function buildTraeAuthorizeUrl(input: {
  consoleHost: string
  clientId: string
  edition: TraeEdition
  buildVersion: string
  callbackUrl: string
  identity: TraeIdentity
  platformCode: string
  codeChallenge: string
  state: string
  traceId: string
}): string {
  const query = new URLSearchParams([
    ['login_version', '1'],
    ['auth_from', authFromOf(input.edition)],
    ['login_channel', 'native_ide'],
    ['plugin_version', input.buildVersion],
    ['auth_type', 'local'],
    ['client_id', input.clientId],
    ['redirect', '0'],
    ['login_trace_id', input.traceId],
    ['auth_callback_url', input.callbackUrl],
    ['machine_id', input.identity.machineId],
    ['device_id', input.identity.deviceId],
    // The official client appends these as one pre-stringified querystring
    // fragment (`&${_}`); the page reads them by name, so the order is free.
    ['x_device_id', input.identity.deviceId],
    ['x_machine_id', input.identity.machineId],
    ['x_device_type', platformWord(input.identity.platform)],
    ['x_os_version', input.identity.osVersion ?? ''],
    ['x_app_version', input.identity.appVersion ?? ''],
    ['x_app_type', input.platformCode],
    ['code_challenge', input.codeChallenge],
    ['code_challenge_method', 'S256'],
    ['state', input.state],
    // `loginScope === TRAE` in the official client: the consumer passport, and
    // the flag that makes the page offer Doubao/phone sign-in (the QR entry).
    ['doubao_passport', '1'],
    ['loginScope', 'toc'],
  ])
  return `${input.consoleHost}${AUTHORIZE_PAGE_PATH}?${query.toString()}`
}

/**
 * Read `authCodeInfo.AuthCode` out of the loopback callback's query string.
 *
 * The page sends it as JSON (`{"AuthCode":"…"}`), the same shape the official
 * client parses; an unparsable value yields `''` so the caller reports "no
 * authorisation code" instead of a JSON syntax error.
 */
export function authCodeOfCallbackQuery(rawQuery: string): string {
  const query = new URLSearchParams(rawQuery)
  const raw = query.get('authCodeInfo')
  if (raw === null || raw.trim() === '') return ''
  try {
    const parsed = recordOf(JSON.parse(raw) as unknown)
    return textOf(parsed?.['AuthCode'])
  } catch {
    return ''
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char]!)
}

/** A tiny HTML answer; the user is looking at a browser tab, not the card. */
function callbackPage(title: string, detail: string): string {
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
    + `<title>${escapeHtml(title)}</title><style>body{font:16px/1.6 system-ui,sans-serif;margin:64px auto;max-width:32rem;padding:0 1.5rem}`
    + 'h1{font-size:1.25rem}p{color:#555}</style></head>'
    + `<body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p></body></html>`
}

function callbackHeaders(): Record<string, string> {
  return {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; base-uri 'none'; form-action 'none'",
    'X-Content-Type-Options': 'nosniff',
  }
}

function stateMatches(expected: string, received: string): boolean {
  const left = Buffer.from(expected)
  const right = Buffer.from(received)
  return left.length === right.length && timingSafeEqual(left, right)
}

/** Bind a one-off server to an ephemeral loopback port and report it. */
function listenOnLoopback(server: ReturnType<typeof createServer>): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (typeof address === 'object' && address !== null) resolve(address.port)
      else reject(new Error('Trae sign-in loopback server has no port'))
    })
  })
}

/** Milliseconds from a value that may be an epoch (s or ms) or an ISO string. */
function timeMsOf(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return value > 1e12 ? value : value * 1000
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const numeric = Number(value)
  if (Number.isFinite(numeric) && numeric > 0) return numeric > 1e12 ? numeric : numeric * 1000
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

/** Read a JSON body, turning a non-2xx into a labelled error. */
async function readJsonResponse(response: Response, label: string): Promise<Record<string, unknown>> {
  const text = await response.text()
  let parsed: unknown
  try {
    parsed = JSON.parse(text) as unknown
  } catch {
    parsed = undefined
  }
  if (!response.ok) throw new Error(`${label} failed (http ${String(response.status)})`)
  const record = recordOf(parsed)
  if (record === undefined) throw new Error(`${label} returned no JSON object`)
  return record
}

/**
 * Browser sign-in for one panel: `start` opens a loopback server and returns the
 * URL to open, `poll` reports whether the browser has come back.
 */
export class TraeOAuthService implements TraeOAuthDeps {
  private readonly sessions = new Map<string, LoginSession>()
  private starting = 0
  private readonly identity: (panel: TraePanel) => Promise<TraeIdentity>
  private readonly store: (panel: TraePanel) => TraeOAuthCredentialSink
  private readonly log: (message: string, detail?: unknown) => void
  private readonly fetchImpl: typeof fetch

  constructor(options: {
    identity: (panel: TraePanel) => Promise<TraeIdentity>
    store: (panel: TraePanel) => TraeOAuthCredentialSink
    log?: (message: string, detail?: unknown) => void
    fetchImpl?: typeof fetch
  }) {
    this.identity = options.identity
    this.store = options.store
    this.log = options.log ?? (() => undefined)
    this.fetchImpl = options.fetchImpl ?? fetch
  }

  async start(panel: TraePanel): Promise<TraeOAuthStartResult> {
    const pending = [...this.sessions.values()].filter(session => session.state === 'pending').length
    if (pending + this.starting >= 4) {
      throw new Error('too many pending browser sign-ins; finish or cancel one before starting another')
    }
    this.starting += 1
    try {
      return await this.startSession(panel)
    } finally {
      this.starting -= 1
    }
  }

  private async startSession(panel: TraePanel): Promise<TraeOAuthStartResult> {
    const region = regionOfPanel(panel)
    const consoleHost = CONSOLE_HOST[region]
    const apiHost = API_HOST[region]
    if (consoleHost === undefined || apiHost === undefined) {
      throw new Error(`Trae browser sign-in is not wired for the ${region} site yet`)
    }
    const identity = await this.identity(panel)
    const keyPair = await resolveSignInKeyPair(identity)
    const { codeVerifier, codeChallenge } = traePkcePair()
    const loginId = randomUUID()
    const state = randomBytes(32).toString('base64url')
    const attempt: LoginAttempt = {
      panel,
      apiHost,
      edition: identity.edition,
      keyPair,
      identity,
      codeVerifier,
      state,
    }

    // The handler closes over `slot`, which is filled once the port is known —
    // a request cannot arrive before the URL exists, because the URL is what
    // tells the browser where the port is.
    const slot: { session?: LoginSession } = {}
    const server = createServer((req, res) => {
      void this.handleCallback(attempt, slot, req, res)
    })
    const port = await listenOnLoopback(server)
    const abort = new AbortController()
    const close = (): void => {
      abort.abort()
      try {
        server.close()
      } catch {
        // Already gone; nothing to release.
      }
    }
    const timer = setTimeout(() => {
      const session = this.sessions.get(loginId)
      if (session === undefined || session.state !== 'pending') return
      this.settle(session, { state: 'error', error: 'the browser never came back (sign-in timed out)' })
    }, AUTHORIZATION_TIMEOUT_MS)
    timer.unref?.()

    const session: LoginSession = { id: loginId, panel, close, abort, handled: false, timer, state: 'pending' }
    this.sessions.set(loginId, session)
    slot.session = session

    const url = buildTraeAuthorizeUrl({
      consoleHost,
      clientId: refreshClientIdOf(identity.edition),
      edition: identity.edition,
      buildVersion: identity.buildVersion ?? identity.appVersion ?? 'local',
      callbackUrl: `http://127.0.0.1:${String(port)}${CALLBACK_PATH}`,
      identity,
      platformCode: refreshPlatformCodeOf(identity.edition),
      codeChallenge,
      state,
      traceId: loginId,
    })
    this.log('[trae-oauth] started', { panel, edition: identity.edition })
    return { loginId, url }
  }

  async poll(panel: TraePanel, loginId: string): Promise<TraeOAuthPollResult> {
    const session = this.sessions.get(loginId)
    if (session === undefined || session.panel !== panel) {
      return { state: 'error', error: 'this sign-in session is gone; start a new one' }
    }
    return {
      state: session.state,
      ...session.accountName === undefined ? {} : { accountName: session.accountName },
      ...session.accountId === undefined ? {} : { accountId: session.accountId },
      ...session.error === undefined ? {} : { error: session.error },
    }
  }

  async cancel(panel: TraePanel, loginId: string): Promise<void> {
    const session = this.sessions.get(loginId)
    if (session === undefined || session.panel !== panel) return
    session.state = 'error'
    session.error = 'sign-in cancelled'
    clearTimeout(session.timer)
    session.close()
    this.sessions.delete(loginId)
  }

  /** Release every loopback server (plugin unload / DSH shutdown). */
  dispose(): void {
    for (const session of this.sessions.values()) {
      session.state = 'error'
      clearTimeout(session.timer)
      session.close()
    }
    this.sessions.clear()
  }

  /**
   * One browser callback.
   *
   * Only `/authorize` (and the USDS `/login-confirm` sibling) carries a
   * credential: the page calls it with `?authCodeInfo=<json>` once the user has
   * finished signing in. Anything else — a favicon probe, a scanner — is
   * answered 404 so a stray request cannot settle the session.
   */
  private async handleCallback(
    attempt: LoginAttempt,
    slot: { session?: LoginSession },
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const session = slot.session
    if (session === undefined) {
      res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('sign-in is not ready')
      return
    }
    const url = req.url ?? '/'
    const at = url.indexOf('?')
    const path = at === -1 ? url : url.slice(0, at)
    const rawQuery = at === -1 ? '' : url.slice(at + 1)
    const query = new URLSearchParams(rawQuery)
    if (path !== CALLBACK_PATH && path !== LOGIN_CONFIRM_PATH) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('not found')
      return
    }
    if (session.handled || session.state !== 'pending') {
      res.writeHead(409, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('sign-in session is no longer pending')
      return
    }
    if (!stateMatches(attempt.state, query.get('state') ?? '')) {
      // A local scan or malicious page must not be able to cancel the user's
      // legitimate browser authorization.
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('invalid sign-in state')
      return
    }
    session.handled = true
    const authCode = authCodeOfCallbackQuery(rawQuery)
    if (authCode === '') {
      this.settle(session, { state: 'error', error: 'the browser came back without an authorisation code' })
      res.writeHead(400, callbackHeaders())
      res.end(callbackPage('登录未完成', '授权页没有返回授权码。请回到设置页重新点击登录。'))
      return
    }
    try {
      const credential = await this.exchange(attempt, authCode, session.abort.signal)
      if (session.state !== 'pending' || session.abort.signal.aborted) {
        res.writeHead(409, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('sign-in session was cancelled')
        return
      }
      const { source: _source, ...storable } = credential
      const written = await this.store(attempt.panel).importAccounts([storable])
      const accountName = credential.accountName ?? ''
      const accountId = written[written.length - 1]
      this.settle(session, {
        state: 'done',
        accountName,
        // `written` is normally one id, but an empty answer is possible when the
        // store deduped the record away; `exactOptionalPropertyTypes` forbids
        // passing the undefined through, and an absent id reads the same.
        ...accountId === undefined ? {} : { accountId },
      })
      res.writeHead(200, callbackHeaders())
      res.end(callbackPage('登录成功', `${accountName === '' ? '账号' : accountName} 已加入 dsh-connect-trae，可以关闭此页返回 DSH。`))
      this.log('[trae-oauth] credential stored', { panel: attempt.panel, edition: attempt.edition, accounts: written.length })
    } catch (error: unknown) {
      if (session.state !== 'pending' || session.abort.signal.aborted) {
        res.writeHead(409, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('sign-in session was cancelled')
        return
      }
      const message = error instanceof Error ? error.message : String(error)
      this.settle(session, { state: 'error', error: message })
      res.writeHead(500, callbackHeaders())
      res.end(callbackPage('登录失败', '换取凭据失败，请回到设置页查看错误信息并重试。'))
      this.log('[trae-oauth] exchange failed', { panel: attempt.panel, edition: attempt.edition, message })
    }
  }

  /** Close the loopback server and keep the result readable for a while. */
  private settle(session: LoginSession, outcome: TraeOAuthPollResult): void {
    session.state = outcome.state
    if (outcome.accountName !== undefined) session.accountName = outcome.accountName
    if (outcome.accountId !== undefined) session.accountId = outcome.accountId
    if (outcome.error !== undefined) session.error = outcome.error
    clearTimeout(session.timer)
    session.close()
    session.timer = setTimeout(() => { this.sessions.delete(session.id) }, SETTLED_RETENTION_MS)
    session.timer.unref?.()
  }

  /**
   * Exchange the authorisation code for a token pair, then read the profile.
   *
   * Two calls, in this order, because the profile endpoint needs the token the
   * first one returns — the same order `convertCredentialToUserInfo` uses.
   */
  private async exchange(attempt: LoginAttempt, authCode: string, signal: AbortSignal): Promise<TraeCredential> {
    const { identity, edition, keyPair, apiHost } = attempt
    const os = platformWord(identity.platform)
    const exchangeBody = {
      ClientID: refreshClientIdOf(edition),
      AuthCode: authCode,
      CodeVerifier: attempt.codeVerifier,
      DeviceInfo: {
        DeviceID: identity.deviceId,
        MachineID: identity.machineId,
        PlatformCode: refreshPlatformCodeOf(edition),
        DeviceType: 'PC',
        ...identity.deviceName === undefined ? {} : { DeviceName: identity.deviceName },
        ...identity.deviceModel === undefined ? {} : { DeviceModel: identity.deviceModel },
        ...identity.appVersion === undefined ? {} : { ClientVersion: identity.appVersion },
        DevicePublicKey: keyPair.publicKeyPEM,
        ...identity.deviceBrand === undefined ? {} : { DeviceBrand: identity.deviceBrand },
        ...identity.deviceCpu === undefined ? {} : { DeviceCPU: identity.deviceCpu },
        OSInfo: os,
        OSVersion: identity.osVersion ?? os,
      },
      IDEVersion: identity.appVersion ?? '',
    }
    const exchanged = await this.fetchImpl(`${apiHost}${EXCHANGE_TOKEN_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(exchangeBody),
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    })
    const exchangePayload = await readJsonResponse(exchanged, 'Trae sign-in ExchangeToken')
    const result = recordOf(exchangePayload['Result'])
    const accessToken = textOf(result?.['Token'])
    if (accessToken === '') throw new Error('Trae sign-in ExchangeToken returned no token')
    const refreshToken = textOf(result?.['RefreshToken'])
    // `TokenExpireDuration` is a SECONDS count, not a timestamp: reading it with
    // `timeMsOf` would work by accident (both scale by 1000) but it would also
    // accept an ISO string, which this field is never. The absolute expiry wins
    // when present; the duration only covers the older 200s that omit it.
    const durationSeconds = Number(result?.['TokenExpireDuration'])
    const expiresAtMs = timeMsOf(result?.['TokenExpireAt'])
      ?? Date.now() + (Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds * 1000 : 3_600_000)
    const refreshExpiresAtMs = timeMsOf(result?.['RefreshExpireAt'])

    const region = regionOfPanel(attempt.panel)
    const regionWord = region === 'ai' ? 'SG' : 'CN'
    const profile = await this.fetchImpl(`${apiHost}${USER_INFO_PATH}`, {
      method: 'POST',
      // 头必须和官方 `getHeaders(token)` 一致：只有 `Content-Type` 与
      // `x-cloudide-token`。`Authorization: Cloud-IDE-JWT` + `X-User-Region` 是
      // 网页端/拦截器对其他路径的写法，`GetUserInfo` 拿它们会被判成
      // 未登录（实测 HTTP 401）；`identityHeaders` 里的设备头同理不带。
      headers: {
        'Content-Type': 'application/json',
        'x-cloudide-token': accessToken,
      },
      // `ReqSource` is `Lite` for every SOLO package and `IDE` otherwise, as the
      // official `getUserInfo` computes it; `GetUIDFusionInfo` asks for the
      // old/new uid mapping the CN account pool needs to dedupe logins.
      body: JSON.stringify({
        ReqSource: authFromOf(edition) === 'solo' ? 'Lite' : 'IDE',
        IDEVersion: identity.appVersion ?? '',
        GetUIDFusionInfo: true,
      }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    })
    const profilePayload = await readJsonResponse(profile, 'Trae sign-in GetUserInfo')
    const profileResult = recordOf(profilePayload['Result']) ?? {}
    const data = recordOf(profileResult['Data']) ?? {}
    const userInfo = recordOf(data['UserInfo']) ?? {}
    const tenant = recordOf(data['TenantInfoBase']) ?? {}
    const hostInfo = recordOf(profileResult['HostInfo']) ?? {}
    // 同一份应答里官方存在两套形状，且两套都在用：
    //  - iCube / SaaS 分支读嵌套的 `Result.Data.UserInfo`（`convertToICubeAccountUserInfo`）；
    //  - marscode 分支把 `Result` 本身当用户信息读（`Result.UserID`、`ScreenName`、
    //    `NonPlainTextEmail`、`AvatarUrl`、`AIRegion`、`UIDFusionInfo`）。
    // 只认其中一套，走到另一条分支上就会拿到「HTTP 200 但账号名与 userId 全空」。
    // 所以两套都读，嵌套优先 —— 它字段更全。
    const pick = (key: string, flatKey: string = key): string => {
      const nested = textOf(userInfo[key])
      return nested === '' ? textOf(profileResult[flatKey]) : nested
    }
    const aiRegion = pick('AIRegion')
    const tenantId = textOf(tenant['TenantID']) !== ''
      ? textOf(tenant['TenantID'])
      : pick('TenantID', 'cloudIdeTenantId')
    const uidFusionInfo = normalizeTraeUidFusionInfo(userInfo['UIDFusionInfo'])
      ?? normalizeTraeUidFusionInfo(profileResult['UIDFusionInfo'])
    const host = textOf(hostInfo['Api']) === '' ? apiHost : textOf(hostInfo['Api'])
    const raw: Record<string, unknown> = {
      token: accessToken,
      ...refreshToken === '' ? {} : { refreshToken },
      expiredAt: expiresAtMs,
      ...refreshExpiresAtMs === undefined ? {} : { refreshExpiresAt: refreshExpiresAtMs },
      userId: pick('UserID'),
      // The API host is what a later refresh must target (`refreshHostOf` reads
      // this field); the console host answers no ExchangeToken.
      host,
      userRegion: { region: aiRegion === '' ? regionWord : aiRegion, _aiRegion: aiRegion },
      ...uidFusionInfo === undefined ? {} : { uidFusionInfo },
      account: {
        username: pick('Name', 'ScreenName'),
        email: pick('Email', 'NonPlainTextEmail'),
        ...tenantId === '' ? {} : { tenant_id: tenantId },
        ...textOf(tenant['TenantName']) === '' ? {} : { tenant_name: textOf(tenant['TenantName']) },
        ...pick('Scope') === '' ? {} : { scope: pick('Scope') },
        saasBootConfig: { apiHost: host },
      },
    }
    const credential = normalizeTraeCredential(raw, edition, 'dsh')
    if (credential === undefined) throw new Error('Trae sign-in returned no usable credential')
    return credential
  }
}
