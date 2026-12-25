import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, Service } from '@deepseek-ai/cordis'
import LlmRuntime from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-settings'
import * as Trae from '../src/index.ts'
import { traeAccountId } from '../src/auth.ts'
import type { TraeCredential } from '../src/auth.ts'

function liveOf<T>(field: () => T): { get: () => T } { return { get: field } }

class MemorySettings extends Service {
  readonly document: Record<string, unknown>
  private revision = 0
  constructor(owner: Context, document: Record<string, unknown> = {}) { super(owner, 'settings'); this.document = document }
  configure(): () => void { return () => {} }
  describe(): { ns: string; writable: boolean; value: unknown; revision: number }[] {
    return [{ ns: 'trae', writable: true, value: this.document, revision: this.revision }]
  }
  async update(_ns: string, patch: Record<string, unknown>): Promise<void> {
    Object.assign(this.document, structuredClone(patch))
    this.revision += 1
    ;(this.ctx as unknown as { emit(name: string): void }).emit('loader/volatile-update')
  }
}

let context: Context | undefined
let home: string | undefined
let previousHome: string | undefined
afterEach(async () => {
  await context?.fiber.dispose()
  context = undefined
  vi.unstubAllGlobals()
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  previousHome = undefined
  if (home !== undefined) await rm(home, { recursive: true, force: true })
  home = undefined
})

function credential(token: string, userId: string): TraeCredential {
  return {
    accessToken: token, userId, accountName: `demo-${userId}`, host: 'https://api.trae.cn',
    expiresAtMs: Date.now() + 3_600_000, edition: 'cn', source: 'dsh',
  }
}

describe('account binding changes', () => {
  it('rediscovers the model directory after accounts.cn changes', async () => {
    home = await mkdtemp(join(tmpdir(), 'dsh-trae-binding-'))
    previousHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
    const a = credential('demo-token-a', 'demo-user-a')
    const b = credential('demo-token-b', 'demo-user-b')
    const idA = traeAccountId(a)
    const idB = traeAccountId(b)
    await writeFile(join(home, '.trae-auth.cn.json'), JSON.stringify({ version: 2, credentials: [a, b] }))

    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const token = new Headers(init?.headers).get('authorization') ?? ''
      const model = token.includes('demo-token-a') ? 'model-a' : 'model-b'
      if (url.includes('/api/remote/v1/models')) {
        return new Response(JSON.stringify({ code: 0, data: { list: [{ function: 'solo_agent', models: [{ name: model, display_name: model }] }] } }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('get_detail_param') && !url.includes('batch_get_detail_param')) {
        return new Response(JSON.stringify({ config_info_list: [{ config_name: model, display_config: { display_name: model }, usage: 'chat_completion', config_source: 1 }] }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }))

    const ctx = new Context()
    context = ctx
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(MemorySettings, { authFile: '/nonexistent/dsh-trae-binding-storage.json', edition: 'auto', accounts: { cn: idA } })
    const settings = ctx.get('settings') as unknown as MemorySettings
    await ctx.plugin({ name: Trae.name, inject: Trae.inject, apply: Trae.apply }, {
      authFile: liveOf(() => settings.document['authFile']),
      edition: liveOf(() => settings.document['edition']),
      accounts: liveOf(() => settings.document['accounts']),
    } as unknown as Trae.Config)

    await expect.poll(() => ctx.llm.listProviders().map(provider => provider.id)).toContain('trae')
    await expect.poll(async () => (await ctx.llm.listModels('trae')).map(model => model.id)).toContain('model-a')

    await ctx.settings.update('trae', { accounts: { cn: idB } })
    await expect.poll(async () => (await ctx.llm.listModels('trae')).map(model => model.id)).toContain('model-b')
    expect((await ctx.llm.listModels('trae')).map(model => model.id)).not.toContain('model-a')
  })

  it('serialises a slow old-account discovery before the new-account refresh', async () => {
    home = await mkdtemp(join(tmpdir(), 'dsh-trae-binding-serial-'))
    previousHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
    const a = credential('demo-token-a', 'demo-user-a')
    const b = credential('demo-token-b', 'demo-user-b')
    const idA = traeAccountId(a)
    const idB = traeAccountId(b)
    await writeFile(join(home, '.trae-auth.cn.json'), JSON.stringify({ version: 2, credentials: [a, b] }))

    let releaseA!: () => void
    const gateA = new Promise<void>(resolve => { releaseA = resolve })
    let aStarted = false
    let bStarted = false
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      const token = new Headers(init?.headers).get('authorization') ?? ''
      const isA = token.includes('demo-token-a')
      if (isA) { aStarted = true; await gateA } else { bStarted = true }
      const model = isA ? 'model-a' : 'model-b'
      if (url.includes('/api/remote/v1/models')) {
        return new Response(JSON.stringify({ code: 0, data: { list: [{ function: 'solo_agent', models: [{ name: model, display_name: model }] }] } }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('get_detail_param') && !url.includes('batch_get_detail_param')) {
        return new Response(JSON.stringify({ config_info_list: [{ config_name: model, display_config: { display_name: model }, usage: 'chat_completion', config_source: 1 }] }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }))

    const ctx = new Context()
    context = ctx
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(MemorySettings, { authFile: '/nonexistent/dsh-trae-binding-serial-storage.json', edition: 'auto', accounts: { cn: idA } })
    const settings = ctx.get('settings') as unknown as MemorySettings
    await ctx.plugin({ name: Trae.name, inject: Trae.inject, apply: Trae.apply }, {
      authFile: liveOf(() => settings.document['authFile']),
      edition: liveOf(() => settings.document['edition']),
      accounts: liveOf(() => settings.document['accounts']),
    } as unknown as Trae.Config)

    await expect.poll(() => ctx.llm.listProviders().map(provider => provider.id)).toContain('trae')
    await expect.poll(() => aStarted).toBe(true)
    await ctx.settings.update('trae', { accounts: { cn: idB } })
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(bStarted).toBe(false)
    releaseA()
    await expect.poll(async () => (await ctx.llm.listModels('trae')).map(model => model.id)).toContain('model-b')
    expect((await ctx.llm.listModels('trae')).map(model => model.id)).not.toContain('model-a')
  })

  it('discards a stale old-account result when the new-account refresh fails', async () => {
    home = await mkdtemp(join(tmpdir(), 'dsh-trae-binding-stale-'))
    previousHome = process.env.DSH_HOME
    process.env.DSH_HOME = home
    const a = credential('demo-token-a', 'demo-user-a')
    const b = credential('demo-token-b', 'demo-user-b')
    await writeFile(join(home, '.trae-auth.cn.json'), JSON.stringify({ version: 2, credentials: [a, b] }))
    let releaseA!: () => void
    const gateA = new Promise<void>(resolve => { releaseA = resolve })
    let aStarted = false
    let bStarted = false
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const token = new Headers(init?.headers).get('authorization') ?? ''
      if (token.includes('demo-token-a')) { aStarted = true; await gateA } else { bStarted = true; return new Response('unauthorized', { status: 401 }) }
      const url = String(input)
      if (url.includes('/api/remote/v1/models')) {
        return new Response(JSON.stringify({ code: 0, data: { list: [{ function: 'solo_agent', models: [{ name: 'model-a', display_name: 'model-a' }] }] } }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      if (url.includes('get_detail_param') && !url.includes('batch_get_detail_param')) {
        return new Response(JSON.stringify({ config_info_list: [{ config_name: 'model-a', display_config: { display_name: 'model-a' }, usage: 'chat_completion', config_source: 1 }] }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } })
    }))
    const ctx = new Context()
    context = ctx
    await ctx.plugin(LlmRuntime)
    await ctx.plugin(MemorySettings, { authFile: '/nonexistent/dsh-trae-binding-stale-storage.json', edition: 'auto', accounts: { cn: traeAccountId(a) } })
    const settings = ctx.get('settings') as unknown as MemorySettings
    await ctx.plugin({ name: Trae.name, inject: Trae.inject, apply: Trae.apply }, {
      authFile: liveOf(() => settings.document['authFile']),
      edition: liveOf(() => settings.document['edition']),
      accounts: liveOf(() => settings.document['accounts']),
    } as unknown as Trae.Config)
    await expect.poll(() => ctx.llm.listProviders().map(provider => provider.id)).toContain('trae')
    await expect.poll(() => aStarted).toBe(true)
    await ctx.settings.update('trae', { accounts: { cn: traeAccountId(b) } })
    releaseA()
    await expect.poll(() => bStarted).toBe(true)
    await new Promise(resolve => setTimeout(resolve, 100))
    expect((await ctx.llm.listModels('trae')).map(model => model.id)).not.toContain('model-a')
  })
})
