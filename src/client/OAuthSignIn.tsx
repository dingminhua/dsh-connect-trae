/**
 * 「浏览器登录」：给这个区域加一个账号，不需要本机 Trae 应用已经登录。
 *
 * 为什么不是卡片内二维码：逆向 Trae CN 3.4.46（`resources/app/out/main.js`）
 * 的登录链路得到的是「浏览器授权页 + 127.0.0.1 loopback 回调」——官方客户端
 * 自己也不画二维码，它把 `https://www.trae.cn/authorization?...` 交给系统浏览器，
 * 由那个页面渲染扫码 / 手机号入口。所以这里复刻同一条链路：按钮 → Host 起一次性
 * loopback server → 在用户浏览器打开授权页 → 用户扫码 → 回调落盘 → 这里轮询到结果。
 *
 * 与 `AccountTransfer` 的分工：那个搬的是「已经存在的凭据」，这个产生「新的凭据」。
 * 两者都只往卡片送账号名和 id，token 从不经过浏览器。
 *
 * @module dsh-connect-trae/client/OAuthSignIn
 */

import { useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { TRAE_OAUTH_PATH, withTraeOAuthAction, withTraeOAuthPoll } from '../status-paths.ts'
import type { TraePanel } from '../status-paths.ts'
import type { TraeSettingsKey } from './locales.ts'
import { resolveRequestUrl } from './request-url.ts'

/** 轮询间隔：够快让按钮一回来就变绿，够慢不至于把 Host 打成忙循环。 */
const POLL_INTERVAL_MS = 2_000

/** 本地放弃等待的时限，与 Host 侧 loopback server 的 30 分钟一致。 */
const WAIT_TIMEOUT_MS = 30 * 60_000

/** Loopback OAuth only works when the browser runs on the DSH host itself. */
export function supportsLoopbackOAuth(hostname: string = typeof window === 'undefined' ? '' : window.location.hostname): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/gu, '')
  return host === '' || host === 'localhost' || host === '127.0.0.1' || host === '::1'
}

/** `?action=start` 的应答形状（token 不在其中）。 */
interface StartAnswer {
  loginId?: unknown
  url?: unknown
  error?: unknown
}

/** `?action=poll` 的应答形状。 */
interface PollAnswer {
  state?: unknown
  accountName?: unknown
  accountId?: unknown
  error?: unknown
}

type Phase =
  | { kind: 'idle' }
  | { kind: 'opening' }
  /** 服务端已起 loopback，浏览器那头还没回来。 */
  | { kind: 'waiting', loginId: string, url: string, seconds: number }
  | { kind: 'done', message: string }
  | { kind: 'error', message: string }

export interface OAuthSignInProps {
  t: (key: TraeSettingsKey, params?: Record<string, unknown>) => string
  panel: TraePanel
  /** 凭据落盘后重读这个区域，新账号才会出现在表里。 */
  onChanged?: () => void | Promise<unknown>
}

function textOf(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function OAuthSignIn({ t, panel, onChanged }: OAuthSignInProps): ReactElement {
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' })
  const mounted = useRef(true)
  const activeLoginId = useRef<string | undefined>(undefined)
  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])
  useEffect(() => () => {
    const loginId = activeLoginId.current
    if (loginId === undefined) return
    activeLoginId.current = undefined
    void fetch(resolveRequestUrl(`${withTraeOAuthAction(TRAE_OAUTH_PATH, panel, 'cancel')}&loginId=${encodeURIComponent(loginId)}`), {
      method: 'POST',
      headers: { accept: 'application/json' },
      credentials: 'same-origin',
    }).then(response => { if (!response.ok) return }).catch(() => undefined)
  }, [panel])

  const start = async (): Promise<void> => {
    // 同步开一个空标签页，占住「用户手势」这个窗口期。授权页地址要等 Host 起了
    // loopback server 才知道，而那时异步回调早已脱离手势，浏览器会把
    // `window.open` 当弹窗拦掉 —— 先占位再改地址是唯一稳定的写法。
    const tab = typeof window === 'undefined' ? null : window.open('', '_blank')
    setPhase({ kind: 'opening' })
    try {
      const response = await fetch(resolveRequestUrl(withTraeOAuthAction(TRAE_OAUTH_PATH, panel, 'start')), {
        method: 'POST',
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      })
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as StartAnswer
        tab?.close()
        if (mounted.current) setPhase({ kind: 'error', message: textOf(body.error) === '' ? `HTTP ${String(response.status)}` : textOf(body.error) })
        return
      }
      const body = await response.json() as StartAnswer
      const loginId = textOf(body.loginId)
      const url = textOf(body.url)
      if (!mounted.current) {
        tab?.close()
        if (loginId !== '') void fetch(resolveRequestUrl(`${withTraeOAuthAction(TRAE_OAUTH_PATH, panel, 'cancel')}&loginId=${encodeURIComponent(loginId)}`), {
          method: 'POST',
          headers: { accept: 'application/json' },
          credentials: 'same-origin',
        }).then(response => { if (!response.ok) return }).catch(() => undefined)
        return
      }
      if (loginId === '' || url === '') {
        tab?.close()
        setPhase({ kind: 'error', message: textOf(body.error) === '' ? `HTTP ${String(response.status)}` : textOf(body.error) })
        return
      }
      if (tab !== null) {
        tab.opener = null
        tab.location.href = url
      }
      activeLoginId.current = loginId
      setPhase({ kind: 'waiting', loginId, url, seconds: 0 })
    } catch (error: unknown) {
      tab?.close()
      if (mounted.current) setPhase({ kind: 'error', message: error instanceof Error ? error.message : String(error) })
    }
  }

  // 轮询。依赖只有 loginId：计时用的 `seconds` 每拍都变，放进依赖会让这个
  // effect 自己重启自己，轮询节奏就跟着渲染节奏走了。
  const pending = phase.kind === 'waiting' ? phase : undefined
  const loginId = pending?.loginId
  const startedAt = useRef(0)
  useEffect(() => {
    if (loginId === undefined) return
    startedAt.current = Date.now()
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const tick = async (): Promise<void> => {
      if (cancelled) return
      try {
        const response = await fetch(resolveRequestUrl(withTraeOAuthPoll(TRAE_OAUTH_PATH, panel, loginId)), {
          method: 'GET',
          headers: { accept: 'application/json' },
          credentials: 'same-origin',
        })
        if (!response.ok) {
          const body = await response.json().catch(() => ({})) as PollAnswer
          if (cancelled || !mounted.current) return
          activeLoginId.current = undefined
          setPhase({ kind: 'error', message: textOf(body.error) === '' ? `HTTP ${String(response.status)}` : textOf(body.error) })
          return
        }
        const body = await response.json() as PollAnswer
        if (cancelled || !mounted.current) return
        const state = textOf(body.state)
        if (state === 'done') {
          activeLoginId.current = undefined
          const account = textOf(body.accountName)
          setPhase({ kind: 'done', message: t('row.oauthDone', { account: account === '' ? t('row.transferUnnamed') : account }) })
          await onChanged?.()
          return
        }
        if (state === 'error') {
          activeLoginId.current = undefined
          setPhase({ kind: 'error', message: textOf(body.error) === '' ? t('row.oauthSessionLost') : textOf(body.error) })
          return
        }
      } catch {
        // 一次网络抖动不该终结一段可能已经成功的授权：下一拍继续问。
      }
      if (cancelled) return
      const elapsed = Date.now() - startedAt.current
      if (elapsed >= WAIT_TIMEOUT_MS) {
        setPhase({ kind: 'error', message: t('row.oauthTimeout') })
        return
      }
      setPhase(current => current.kind === 'waiting' ? { ...current, seconds: Math.floor(elapsed / 1000) } : current)
      timer = setTimeout(() => { void tick() }, POLL_INTERVAL_MS)
    }
    void tick()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [loginId, panel, t, onChanged])

  const busy = phase.kind === 'opening' || phase.kind === 'waiting'
  const cancel = async (): Promise<void> => {
    const loginId = activeLoginId.current
    if (loginId === undefined) return
    try {
      const response = await fetch(resolveRequestUrl(`${withTraeOAuthAction(TRAE_OAUTH_PATH, panel, 'cancel')}&loginId=${encodeURIComponent(loginId)}`), {
        method: 'POST',
        headers: { accept: 'application/json' },
        credentials: 'same-origin',
      })
      if (!response.ok) throw new Error(`HTTP ${String(response.status)}`)
      activeLoginId.current = undefined
      if (mounted.current) setPhase({ kind: 'idle' })
    } catch (error: unknown) {
      if (mounted.current) setPhase({ kind: 'error', message: error instanceof Error ? error.message : String(error) })
    }
  }

  if (panel === 'ai' || !supportsLoopbackOAuth()) {
    return (
      <section className="dsm-trae-oauth" aria-label={t('row.oauthTitle')}>
        <p className="dsm-trae-transfer-label">{t('row.oauthTitle')}</p>
        <p className="dsm-trae-hint">{t(panel === 'ai' ? 'row.oauthRegionUnsupported' : 'row.oauthRemoteUnsupported')}</p>
      </section>
    )
  }

  return (
    <section className="dsm-trae-oauth" aria-label={t('row.oauthTitle')}>
      <p className="dsm-trae-transfer-label">{t('row.oauthTitle')}</p>
      {phase.kind === 'done'
        ? <p className="dsm-trae-transfer-status dsm-trae-transfer-ok" role="status">{phase.message}</p>
        : phase.kind === 'error'
          ? <p className="dsm-trae-transfer-status dsm-trae-transfer-error" role="status">{t('row.oauthError', { message: phase.message })}</p>
          : phase.kind === 'waiting'
            ? <p className="dsm-trae-transfer-status" role="status">{t('row.oauthWaiting', { seconds: phase.seconds })}</p>
            : <p className="dsm-trae-hint">{t('row.oauthHint')}</p>}
      <div className="dsm-trae-transfer-actions">
        <button
          type="button"
          className="dsm-btn dsm-btn-outline"
          disabled={busy}
          onClick={() => { void start() }}
        >
          {phase.kind === 'opening'
            ? t('row.oauthOpening')
            : phase.kind === 'waiting'
              ? t('row.oauthWaitingShort')
              : t('row.oauthStart')}
        </button>
        {phase.kind === 'waiting'
          ? <button
              type="button"
              className="dsm-btn dsm-btn-outline"
              onClick={() => { void cancel() }}
            >
              {t('row.oauthCancel')}
            </button>
          : null}
      </div>
      {/* 弹窗被拦时的出路： Host 已经把授权页地址起好了，用户手动点一下照样能走完，
          下一拍轮询会照常发现回调。 */}
      {phase.kind === 'waiting'
        ? <p className="dsm-trae-hint">
            {t('row.oauthBlocked')}
            {' '}
            <a href={phase.url} target="_blank" rel="noreferrer">{t('row.oauthOpenManually')}</a>
          </p>
        : null}
    </section>
  )
}
