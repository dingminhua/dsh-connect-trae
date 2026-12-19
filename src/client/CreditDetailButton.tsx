/**
 * 账号行积分数字的积分包明细弹窗。
 *
 * 行里显示的是通用积分（`generalAvailable`，endpoint 0 的包之和）。点击后按
 * 包列出构成来源：通用积分、工作积分（对话不使用）和其他积分包分别成组，每行
 * 给出包名、到期日与剩余/总额。数据来自 Host 在同一次余额读数中带回的
 * `creditPacks`，不在点击时重读——另读一次可能与行内数字不一致。
 *
 * 每组内按到期时间从近到远稳定排序：没有可用时间的包放最后，相等时间用原始
 * 下标做 tie-break，不依赖引擎对相同 key 的任意排列。
 *
 * @module dsh-connect-trae/client/CreditDetailButton
 */

import { useEffect, useRef, useState } from 'react'
import type { ReactElement } from 'react'
import { createPortal } from 'react-dom'
import type { TraeWebCreditAccount } from '../status-paths.ts'
import type { TraeSettingsKey } from './locales.ts'

export interface CreditDetailButtonProps {
  t: (key: TraeSettingsKey, params?: Record<string, unknown> | undefined) => string
  /** Shown in the dialog's aria-label and account line. */
  accountName: string
  credit?: number | undefined
  packs?: readonly TraeWebCreditAccount[] | undefined
}

function formatNumber(value: number): string {
  return new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 }).format(value)
}

/** `MM/DD`, the same date shape the row's expiry line uses. */
function shortDate(atMs: number): string {
  const at = new Date(atMs)
  const pad = (value: number): string => (value < 10 ? `0${value}` : String(value))
  return `${pad(at.getMonth() + 1)}/${pad(at.getDate())}`
}

function usableTime(atMs: number | undefined): number {
  return typeof atMs === 'number' && Number.isFinite(atMs) && atMs > 0
    ? atMs
    : Number.POSITIVE_INFINITY
}

export function CreditDetailButton({ t, accountName, credit, packs }: CreditDetailButtonProps): ReactElement {
  const [open, setOpen] = useState(false)
  const triggerRef = useRef<HTMLButtonElement>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!open) return undefined
    // Focus enters the mounted portal on the close button; cleanup restores it
    // to the row trigger for every close path so the keyboard position is not
    // lost with the unmounted dialog.
    closeRef.current?.focus()
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setOpen(false)
        return
      }
      if (event.key !== 'Tab') return
      const dialog = dialogRef.current
      if (dialog === null) return
      const focusable = Array.from(dialog.querySelectorAll<HTMLElement>(
        'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
      ))
      if (focusable.length === 0) {
        event.preventDefault()
        dialog.focus()
        return
      }
      const first = focusable[0]!
      const last = focusable[focusable.length - 1]!
      const active = document.activeElement
      if (active === null || !dialog.contains(active)) {
        event.preventDefault()
        const target = event.shiftKey ? last : first
        target.focus()
        return
      }
      if (event.shiftKey) {
        if (active === first) {
          event.preventDefault()
          last.focus()
        }
      } else if (active === last) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      triggerRef.current?.focus()
    }
  }, [open])

  const all = packs === undefined ? [] : packs
  const sorted = all
    .map((pack, index) => ({ pack, index }))
    .sort((left, right) => {
      const leftAt = usableTime(left.pack.expiresAtMs)
      const rightAt = usableTime(right.pack.expiresAtMs)
      if (leftAt !== rightAt) return leftAt < rightAt ? -1 : 1
      return left.index - right.index
    })
    .map(entry => entry.pack)

  const groups = [
    ...sorted.some(pack => pack.endpoint === 0)
      ? [{ key: 'general', title: t('row.creditDetailGroupGeneral'), packs: sorted.filter(pack => pack.endpoint === 0) }]
      : [],
    ...sorted.some(pack => pack.endpoint === 1)
      ? [{ key: 'work', title: t('row.creditDetailGroupWork'), packs: sorted.filter(pack => pack.endpoint === 1) }]
      : [],
    ...sorted.some(pack => pack.endpoint !== 0 && pack.endpoint !== 1)
      ? [{ key: 'other', title: t('row.creditDetailGroupOther'), packs: sorted.filter(pack => pack.endpoint !== 0 && pack.endpoint !== 1) }]
      : [],
  ]

  const valueText = credit === undefined ? t('row.poolCreditNone') : formatNumber(credit)
  const triggerLabel = t('row.creditDetailTriggerAria', { accountName, credit: valueText })

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className="dsm-trae-pool-credit-num dsm-trae-pool-credit-btn"
        title={t('row.creditDetailHint')}
        aria-label={triggerLabel}
        onClick={() => { setOpen(true) }}
      >
        {valueText}
      </button>
      {open && createPortal(
        <div
          className="dsm-trae-credit-detail-backdrop"
          role="presentation"
          onClick={event => {
            if (event.target === event.currentTarget) setOpen(false)
          }}
        >
          <div
            ref={dialogRef}
            className="dsm-trae-credit-detail-dialog"
            role="dialog"
            aria-modal="true"
            aria-label={t('row.creditDetailAria', { accountName })}
            tabIndex={-1}
          >
            <div className="dsm-trae-credit-detail-head">
              <h4 className="dsm-trae-credit-detail-title">{t('row.creditDetailTitle')}</h4>
              <button
                ref={closeRef}
                type="button"
                className="dsm-trae-credit-detail-close"
                title={t('row.creditDetailClose')}
                aria-label={t('row.creditDetailClose')}
                onClick={() => { setOpen(false) }}
              >×</button>
            </div>
            <p className="dsm-trae-credit-detail-sub">
              {t('row.creditDetailAccount', { accountName })}
            </p>
            <div className="dsm-trae-credit-detail-total">
              <span>{t('row.creditDetailBalance')}</span>
              <b>{valueText}</b>
            </div>
            {groups.length === 0
              ? <p className="dsm-trae-credit-detail-empty">{t('row.creditDetailEmpty')}</p>
              : (
                  <>
                    <p className="dsm-trae-credit-detail-count">
                      {t(sorted.length === 1 ? 'row.creditDetailPackCountOne' : 'row.creditDetailPackCount', { count: sorted.length })}
                    </p>
                    <div className="dsm-trae-credit-detail-groups">
                      {groups.map(group => (
                        <div className="dsm-trae-credit-detail-group" key={group.key}>
                          <h5 className="dsm-trae-credit-detail-group-title">{group.title}</h5>
                          <div className="dsm-trae-credit-detail-list">
                            {group.packs.map((pack, index) => (
                              <div className="dsm-trae-credit-detail-row" key={`${pack.displayDesc}-${index}`}>
                                <span className="dsm-trae-credit-detail-copy">
                                  <span className="dsm-trae-credit-detail-name">
                                    {pack.displayDesc !== '' ? pack.displayDesc : t('row.creditDetailUnnamedPack')}
                                  </span>
                                  {pack.expiresAtMs === undefined || !Number.isFinite(pack.expiresAtMs) || pack.expiresAtMs <= 0
                                    ? null
                                    : (
                                        <span className="dsm-trae-credit-detail-meta">
                                          {t('row.creditDetailExpires', { when: shortDate(pack.expiresAtMs) })}
                                        </span>
                                      )}
                                </span>
                                <span className="dsm-trae-credit-detail-amount">
                                  {formatNumber(Number.isFinite(pack.remain) ? pack.remain : 0)
                                    + (Number.isFinite(pack.size) && pack.size > 0
                                      ? ` / ${formatNumber(pack.size)}`
                                      : '')}
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                      ))}
                    </div>
                  </>
                )}
          </div>
        </div>,
        document.body,
      )}
    </>
  )
}
