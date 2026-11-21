/** Route typed follow-ups through the same durable task intake as voice requests. */
import type { Context } from '@deepseek-ai/cordis'
import type { DuetSource } from './source.ts'

export function installSessionInput(ctx: Context, source: DuetSource): () => void {
  return ctx.on('agent/pre-step', async ({ agent, signal, messages: offered }, next) => {
    const decision = await next()
    if (decision.kind !== 'enter') return decision
    signal.throwIfAborted()
    // A routed message is delivered later by the Executor with its own source. Never
    // run the original input as well, or count a tool notice/relay as a new request.
    const routed = new Set<string>()
    const messages = decision.messages.filter(message => {
      if (!source.receiveSessionInput(agent.id, message)) return true
      routed.add(message.id)
      return false
    })
    if (messages.length === decision.messages.length) return decision
    // DSH appends runtime/model context while preparing the step. Such synthetic
    // context must not start a model call on the old request before task delivery.
    if (!offered.some(message => !routed.has(message.id))) return { kind: 'reject' }
    return messages.length ? { ...decision, messages } : { kind: 'reject' }
  })
}
