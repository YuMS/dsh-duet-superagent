import { Context, Service } from '@deepseek-ai/cordis'
import { afterEach, expect, it, vi } from 'vitest'
import { ownedRuntime } from '../src/duet/runtime-scope.ts'

const contexts: Context[] = []
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())) })
function parent() { const ctx = new Context(); contexts.push(ctx); return ctx }
it('declares services on the owned child scope and releases it independently', async () => {
  const ctx = parent()
  await ctx.plugin({ apply(child) {
    new class extends Service {
      constructor() { super(child, 'duet-test-dependency') }
      ping() { return 'ok' }
    }()
  } })
  let owned: Awaited<ReturnType<typeof ownedRuntime>> | undefined
  await ctx.plugin({ inject: ['duet-test-dependency'], async apply(child) {
    owned = await ownedRuntime(child, scope => {
      // Property access exercises Cordis injection enforcement, unlike get().
      const dependency = (scope as unknown as Record<string, { ping(): string }>)['duet-test-dependency']!
      expect(dependency.ping()).toBe('ok')
      return new Probe(scope, 'injected-runtime')
    }, ['duet-test-dependency'])
  } })
  expect(owned).toBeDefined()
  await owned!.dispose()
  expect(ctx.get('injected-runtime')).toBeUndefined()
  expect(ctx.get('duet-test-dependency')).toBeDefined()
})
class Probe extends Service {
  readonly ready: Promise<void>
  readonly stop = vi.fn(async () => {})
  constructor(ctx: Context, name: string, failure?: 'constructor' | 'ready') {
    super(ctx, name)
    if (failure === 'constructor') throw Error('constructor failed after service registration')
    this.ready = failure === 'ready' ? Promise.reject(Error('initialization failed')) : Promise.resolve()
  }
}
it('reports missing dependencies without returning an uninitialized runtime', async () => {
  const ctx = parent(), create = vi.fn((child: Context) => new Probe(child, 'missing-runtime'))
  await expect(ownedRuntime(ctx, create, ['unavailable-service'])).rejects.toThrow('duet_agent_dependencies_unavailable')
  expect(create).not.toHaveBeenCalled()
  expect(ctx.get('missing-runtime')).toBeUndefined()
})
for (const failure of ['constructor', 'ready'] as const) it(`releases registration after ${failure} failure and permits retry`, async () => {
  const ctx = parent()
  let failed: Probe | undefined
  await expect(ownedRuntime(ctx, child => failed = new Probe(child, 'duet-test-runtime', failure))).rejects.toThrow(/failed/)
  if (failure === 'ready') expect(failed!.stop).toHaveBeenCalledTimes(1)
  expect(ctx.get('duet-test-runtime')).toBeUndefined()
  const current = await ownedRuntime(ctx, child => new Probe(child, 'duet-test-runtime'))
  expect(Boolean(ctx.get('duet-test-runtime'))).toBe(true)
  await current.dispose()
  expect(current.runtime.stop).toHaveBeenCalledTimes(1)
  expect(ctx.get('duet-test-runtime')).toBeUndefined()
})
it('failure in one workspace does not dispose another and parent teardown releases the survivor', async () => {
  const ctx = parent()
  const a = await ownedRuntime(ctx, child => new Probe(child, 'workspace-a'))
  await expect(ownedRuntime(ctx, child => new Probe(child, 'workspace-b', 'ready'))).rejects.toThrow()
  expect(Boolean(ctx.get('workspace-a'))).toBe(true)
  expect(a.runtime.stop).not.toHaveBeenCalled()
  await ctx.fiber.dispose()
  expect(a.runtime.stop).toHaveBeenCalledTimes(1)
  await a.dispose()
  expect(a.runtime.stop).toHaveBeenCalledTimes(1)
})
