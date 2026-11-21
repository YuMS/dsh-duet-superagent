import { afterEach, expect, it, vi } from 'vitest'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import { freezeMessage, MessageId, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Agent, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { key } from '../src/core/index.ts'
import { startRuntime, type Host } from './fixtures/host.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })
const typed = (id: string, text = 'Change the title to green') => freezeMessage({
  id: MessageId(id), role: 'user' as const, source: { kind: 'user' as const, rpcId: id }, content: [{ type: 'text' as const, text }],
})
async function task() {
  h = await startRuntime(undefined, true)
  h.duet!.receive({ protocol: 'duet_agent_v1', request_id: 'initial', message: { text: 'Make a page' } })
  await h.runtime.idle()
  const result = await h.route({ kind: 'accept', trigger_id: key('duet', 'initial'), title: 'Page', worktree_name: 'page', acknowledgement: 'Starting' })
  await h.runtime.idle()
  const id = (result.ticket as { ticket_id: string }).ticket_id
  return { id, session: `worker-${id}` }
}
function admit(session: string, messages: UserMessage[], next?: () => Promise<PreStepDecision>) {
  const agent = h!.agents.get(session) as unknown as Agent
  return agentEvents(h!.ctx, agent).waterfall('agent/pre-step',
    { messages, turn: 2, step: 1, signal: new AbortController().signal },
    next ?? (async () => ({ kind: 'enter', messages })))
}

it('resumes a completed ticket before executing typed input and relays it only once', async () => {
  const { id, session } = await task()
  await h!.runTool(session, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  expect(h!.runtime.store.tickets.get(id)?.ended?.outcome).toBe('completed')
  const before = h!.deliveries.mock.calls.length
  const message = typed('typed-1')
  expect(await admit(session, [message])).toEqual({ kind: 'reject' })
  expect(h!.runtime.store.tickets.get(id)?.ended).toBeUndefined()
  expect(h!.runtime.store.tickets.get(id)?.assignments).toHaveLength(2)
  await h!.runtime.idle()
  const deliveries = h!.deliveries.mock.calls.slice(before).map(([call]) => call)
  expect(deliveries.filter(d => d.sessionId === session && d.text.includes('Change the title to green'))).toHaveLength(1)
  expect(deliveries.filter(d => d.sessionId === h!.runtime.masterId && d.text.includes('"kind":"follow_up"'))).toHaveLength(1)
  expect(h!.duet!.overview().sessions[h!.duet!.overview().session_order[0]!]).toMatchObject({
    latest_task_excerpt: { text: 'Change the title to green' }, run_count: 2,
  })
  expect(await admit(session, [message])).toEqual({ kind: 'reject' })
  await h!.runtime.idle()
  expect(h!.deliveries.mock.calls.length).toBe(before + deliveries.length)
  expect(h!.runtime.store.tickets.get(id)?.assignments).toHaveLength(2)
})

it('notifies the main session for active follow-ups without creating another assignment or audio event', async () => {
  const { id, session } = await task()
  const cursor = h!.duet!.latestSequence()
  expect(await admit(session, [typed('active-1')])).toEqual({ kind: 'reject' })
  await h!.runtime.idle()
  expect(h!.runtime.store.tickets.get(id)?.assignments).toHaveLength(1)
  const notices = h!.deliveries.mock.calls.map(([c]) => c).filter(c => c.sessionId === h!.runtime.masterId && c.text.includes('"kind":"follow_up"'))
  expect(notices).toHaveLength(1)
  expect(JSON.parse(notices[0]!.text)).toMatchObject({ duet_session: { input: 'typed', ticket_id: id }, delivered_to: [{ ticket_id: id }] })
  expect(h!.duet!.latestSequence()).toBe(cursor)
})

it('does not revive a human-stopped task and sends the new input to the main session for a decision', async () => {
  const { id, session } = await task()
  h!.runtime.engine.stopTicket(id, 'User cancelled')
  await h!.runtime.idle()
  const before = h!.deliveries.mock.calls.length
  expect(await admit(session, [typed('stopped-1', 'Hello')])).toEqual({ kind: 'reject' })
  await h!.runtime.idle()
  expect(h!.runtime.store.tickets.get(id)?.ended?.by).toBe('human')
  expect(h!.runtime.store.tickets.get(id)?.assignments).toHaveLength(1)
  const deliveries = h!.deliveries.mock.calls.slice(before).map(([c]) => c)
  expect(deliveries.filter(c => c.sessionId === session)).toHaveLength(0)
  const candidate = deliveries.find(c => c.sessionId === h!.runtime.masterId && c.text.includes('"kind":"candidate"'))
  expect(candidate).toBeDefined()
  expect(candidate!.text).toContain('"stopped":true')
})

it('keeps relays, notices, empty steps and unrelated sessions on the original path', async () => {
  const { session } = await task()
  const relay = freezeMessage({ ...typed('relay'), source: { kind: 'dsh-superagent' as const, form: 'relay' as const } })
  expect(await admit(session, [relay])).toEqual({ kind: 'enter', messages: [relay] })
  expect(await admit(session, [])).toEqual({ kind: 'enter', messages: [] })
  const m = typed('main-input')
  expect(await admit(h!.runtime.masterId, [m])).toEqual({ kind: 'enter', messages: [m] })
  expect(await admit(session, [m], async () => ({ kind: 'reject' }))).toEqual({ kind: 'reject' })
  expect(h!.runtime.store.triggers.get(key('duet', key('duet-session', session, m.id)))).toBeUndefined()
})

it('does not run a context-only model step after intercepting a human message', async () => {
  const { session } = await task()
  await h!.runTool(session, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  const message = typed('with-runtime-context')
  const context = freezeMessage({ ...typed('runtime-context', 'Current time and workspace'),
    source: { kind: 'dsh-superagent' as const, form: 'notice' as const, summary: 'Context' } })
  const next = async (): Promise<PreStepDecision> => ({ kind: 'enter', messages: [message, context] })
  expect(await admit(session, [message], next)).toEqual({ kind: 'reject' })
})

it('rolls intake back on authorization failure instead of running the original input', async () => {
  const { session } = await task()
  const message = typed('denied')
  const attach = vi.spyOn(h!.runtime.engine, 'attach').mockImplementationOnce(() => { throw Error('mandateRevoked') })
  await expect(admit(session, [message])).rejects.toThrow('mandateRevoked')
  expect(h!.runtime.store.triggers.get(key('duet', key('duet-session', session, message.id)))).toBeUndefined()
  attach.mockRestore()
  expect(await admit(session, [message])).toEqual({ kind: 'reject' })
})

it('holds resumed work while processing is paused and resumes after the normal engine pass', async () => {
  const { id, session } = await task()
  await h!.runTool(session, 'orchestrator_report', { state: 'ready', summary: 'Done' })
  const settings = h!.runtime.store.settings()
  h!.runtime.store.saveSettings({ ...settings, paused: true })
  expect(await admit(session, [typed('paused')])).toEqual({ kind: 'reject' })
  expect(h!.runtime.store.tickets.get(id)?.ended).toBeDefined()
  h!.runtime.store.saveSettings({ ...settings, paused: false })
  await h!.runtime.passes.pump()
  await h!.runtime.idle()
  expect(h!.runtime.store.tickets.get(id)?.ended).toBeUndefined()
})
