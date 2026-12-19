// @vitest-environment jsdom
/**
 * 账号行积分按钮：点击看包明细、按到期时间稳定排序、按 endpoint 分组。
 *
 * 组件只负责展示和交互；Host 行投影与 poolCreditsOf 的透传分别在
 * account-pool-store.spec.ts 与 account-pool.spec.ts 覆盖。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'
import { CreditDetailButton } from '../src/client/CreditDetailButton.tsx'
import type { TraeSettingsKey } from '../src/client/locales.ts'
import type { TraeWebCreditAccount } from '../src/status-paths.ts'

const t = ((key: TraeSettingsKey, params?: Record<string, unknown>) =>
  params === undefined ? key : `${key}:${JSON.stringify(params)}`) as (
  key: TraeSettingsKey, params?: Record<string, unknown> | undefined
) => string

const DAY = 86_400_000
const NOW = 1_800_000_000_000

afterEach(cleanup)

function mountButton(packs?: readonly TraeWebCreditAccount[]) {
  const view = render(
    <CreditDetailButton t={t} accountName="demo-account" credit={30} packs={packs} />,
  )
  const trigger = view.container.querySelector<HTMLButtonElement>('.dsm-trae-pool-credit-btn')
  expect(trigger, '积分数字必须是按钮').not.toBeNull()
  expect(trigger?.textContent).toBe('30')
  fireEvent.click(trigger!)
  const dialog = screen.getByRole('dialog')
  return { view, dialog }
}

function namesIn(group: Element): (string | null | undefined)[] {
  return Array.from(group.querySelectorAll('.dsm-trae-credit-detail-name')).map(node => node.textContent)
}

describe('CreditDetailButton', () => {
  it('sorts each group near-to-far by expiry with a stable tie-break and no-date last', () => {
    const packs: TraeWebCreditAccount[] = [
      { displayDesc: '通用后', remain: 80, size: 100, expiresAtMs: NOW + 30 * DAY, endpoint: 0 },
      { displayDesc: '通用先A', remain: 10, size: 20, expiresAtMs: NOW + 5 * DAY, endpoint: 0 },
      { displayDesc: '工作包', remain: 1, size: 5, expiresAtMs: NOW + 2 * DAY, endpoint: 1 },
      { displayDesc: '通用先B', remain: 20, size: 20, expiresAtMs: NOW + 5 * DAY, endpoint: 0 },
      { displayDesc: '无日期', remain: 3, size: 3, endpoint: 0 },
      { displayDesc: '其他包', remain: 2, size: 4, expiresAtMs: NOW + DAY },
    ]
    const { dialog } = mountButton(packs)
    expect(dialog.textContent).toContain('row.creditDetailBalance')
    expect(dialog.textContent).toContain('row.creditDetailPackCount:{"count":6}')
    const groups = Array.from(dialog.querySelectorAll<HTMLElement>('.dsm-trae-credit-detail-group'))
    expect(groups.map(group => group.querySelector('.dsm-trae-credit-detail-group-title')?.textContent)).toEqual([
      'row.creditDetailGroupGeneral',
      'row.creditDetailGroupWork',
      'row.creditDetailGroupOther',
    ])
    expect(namesIn(groups[0]!)).toEqual(['通用先A', '通用先B', '通用后', '无日期'])
    expect(namesIn(groups[1]!)).toEqual(['工作包'])
    expect(namesIn(groups[2]!)).toEqual(['其他包'])
    const generalSecond = groups[0]!.querySelectorAll('.dsm-trae-credit-detail-row')[1]
    expect(generalSecond?.textContent).toContain('row.creditDetailExpires')
    expect(groups[0]!.querySelectorAll('.dsm-trae-credit-detail-row')[3]?.textContent)
      .not.toContain('row.creditDetailExpires')
  })

  it('closes from ×, Escape and a backdrop click', () => {
    const { view } = mountButton([
      { displayDesc: '包', remain: 1, size: 1, expiresAtMs: NOW + DAY, endpoint: 0 },
    ])
    const dialog = () => screen.queryByRole('dialog')
    fireEvent.click(document.body.querySelector('.dsm-trae-credit-detail-close')!)
    expect(dialog()).toBeNull()
    fireEvent.click(view.container.querySelector('.dsm-trae-pool-credit-btn')!)
    expect(dialog()).not.toBeNull()
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(dialog()).toBeNull()
    fireEvent.click(view.container.querySelector('.dsm-trae-pool-credit-btn')!)
    expect(dialog()).not.toBeNull()
    fireEvent.click(document.body.querySelector('.dsm-trae-credit-detail-backdrop')!)
    expect(dialog()).toBeNull()
  })

  it('shows the empty hint when the Host supplied no packs', () => {
    const { dialog } = mountButton(undefined)
    expect(dialog.querySelector('.dsm-trae-credit-detail-empty')?.textContent).toBe('row.creditDetailEmpty')
    expect(dialog.querySelectorAll('.dsm-trae-credit-detail-row').length).toBe(0)
  })

  it('includes the visible balance in the trigger name and uses the singular package count', () => {
    const view = render(
      <CreditDetailButton
        t={t}
        accountName="demo-account"
        credit={30}
        packs={[{ displayDesc: '包', remain: 1, size: 1, expiresAtMs: NOW + DAY, endpoint: 0 }]}
      />,
    )
    const trigger = view.container.querySelector<HTMLButtonElement>('.dsm-trae-pool-credit-btn')!
    expect(trigger.getAttribute('aria-label')).toContain('row.creditDetailTriggerAria')
    expect(trigger.getAttribute('aria-label')).toContain('"credit":"30"')
    fireEvent.click(trigger)
    const dialog = screen.getByRole('dialog')
    expect(dialog.textContent).toContain('row.creditDetailPackCountOne')
    expect(dialog.textContent).toContain('"count":1')
  })

  it('moves focus into the dialog, traps Tab, and returns focus to the trigger on Escape', () => {
    const { view } = mountButton([
      { displayDesc: '包', remain: 1, size: 1, expiresAtMs: NOW + DAY, endpoint: 0 },
    ])
    const trigger = view.container.querySelector<HTMLButtonElement>('.dsm-trae-pool-credit-btn')!
    const dialog = screen.getByRole('dialog')
    const close = document.body.querySelector<HTMLButtonElement>('.dsm-trae-credit-detail-close')!
    expect(document.activeElement, 'opening moves focus into the dialog').toBe(close)
    expect(fireEvent.keyDown(window, { key: 'Tab' }), 'Tab at the last focusable is trapped').toBe(false)
    expect(dialog.contains(document.activeElement)).toBe(true)
    expect(document.activeElement).toBe(close)
    expect(fireEvent.keyDown(window, { key: 'Tab', shiftKey: true }), 'Shift+Tab at the first focusable is trapped').toBe(false)
    expect(dialog.contains(document.activeElement)).toBe(true)
    fireEvent.keyDown(window, { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(document.activeElement, 'closing returns focus to the trigger').toBe(trigger)
  })
})
