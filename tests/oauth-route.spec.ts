import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { TRAE_OAUTH_PATH } from '../src/status-paths.ts'
import type { TraeUsageRouteOptions } from '../src/web-status.ts'

function request(method: string, url: string, headers: Record<string, string> = {}): unknown {
  return { method, url, headers, [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) }
}

function response(): { res: unknown, status: () => number, body: () => unknown } {
  let status = 0
  let payload = ''
  return {
    res: { writeHead(code: number) { status = code }, end(value?: string) { payload = value ?? '' } },
    status: () => status,
    body: () => JSON.parse(payload) as unknown,
  }
}

async function mount(): Promise<{ handler: (req: unknown, res: unknown) => Promise<void>, oauth: { start: ReturnType<typeof vi.fn>, poll: ReturnType<typeof vi.fn>, cancel: ReturnType<typeof vi.fn> } }> {
  const oauth = {
    start: vi.fn(async () => ({ loginId: 'demo-login', url: 'https://www.trae.cn/authorization?demo=1' })),
    poll: vi.fn(async () => ({ state: 'pending' })),
    cancel: vi.fn(async () => undefined),
  }
  let captured: { path: string, handler: (req: unknown, res: unknown) => Promise<void> } | undefined
  const FakeWebServer = {
    name: 'webServer',
    inject: [] as const,
    apply(ctx: Context) {
      ctx.provide('webServer', {
        register(entry: { path: string, handler: (req: unknown, res: unknown) => Promise<void> }) {
          if (entry.path === TRAE_OAUTH_PATH) captured = entry
          return () => {}
        },
      })
    },
  }
  const ctx = new Context()
  await ctx.plugin(FakeWebServer)
  const { registerTraeUsageRoute } = await import('../src/web-status.ts')
  registerTraeUsageRoute(ctx, { oauth } as unknown as TraeUsageRouteOptions)
  await ctx.fiber.dispose()
  if (captured === undefined) throw new Error('OAuth route was not registered')
  return { handler: captured.handler, oauth }
}

describe('OAuth route', () => {
  it('dispatches start, poll and cancel with method and origin guards', async () => {
    const { handler, oauth } = await mount()
    const started = response()
    await handler(request('POST', `${TRAE_OAUTH_PATH}?region=cn&action=start`), started.res)
    expect(started.status()).toBe(200)
    expect(oauth.start).toHaveBeenCalledWith('cn')

    const polled = response()
    await handler(request('GET', `${TRAE_OAUTH_PATH}?region=cn&action=poll&loginId=demo-login`), polled.res)
    expect(polled.status()).toBe(200)
    expect(oauth.poll).toHaveBeenCalledWith('cn', 'demo-login')

    const cancelled = response()
    await handler(request('POST', `${TRAE_OAUTH_PATH}?region=cn&action=cancel&loginId=demo-login`), cancelled.res)
    expect(cancelled.status()).toBe(200)
    expect(oauth.cancel).toHaveBeenCalledWith('cn', 'demo-login')

    const wrongMethod = response()
    await handler(request('GET', `${TRAE_OAUTH_PATH}?region=cn&action=cancel&loginId=demo-login`), wrongMethod.res)
    expect(wrongMethod.status()).toBe(405)

    const foreign = response()
    await handler(request('POST', `${TRAE_OAUTH_PATH}?region=cn&action=start`, { origin: 'https://example.com' }), foreign.res)
    expect(foreign.status()).toBe(403)
  })
})
