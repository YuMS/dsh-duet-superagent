import type { Context } from '@deepseek-ai/cordis'

/** Own service registrations as well as Runtime resources, including failed constructors. */
export async function ownedRuntime<T extends { ready: Promise<unknown>; stop(): Promise<void> }>(
  parent: Context, create: (ctx: Context) => T, inject: string[] = [],
): Promise<{ runtime: T; dispose(): Promise<void> }> {
  let runtime!: T
  const scope = parent.plugin({ inject, apply: async ctx => {
    runtime = create(ctx)
    ctx.effect(() => () => runtime.stop())
    await runtime.ready
  } })
  try {
    await scope
    if (!runtime) throw Error('duet_agent_dependencies_unavailable')
    return { runtime, dispose: async () => { await scope.dispose() } }
  } catch (error) {
    await scope.dispose()
    throw error
  }
}
