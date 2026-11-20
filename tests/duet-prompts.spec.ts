import { afterEach, expect, it } from 'vitest'
import { startRuntime, type Host } from './fixtures/host.ts'
import { composePrompt, defaultPrompts } from '../src/app/prompts.ts'
import { upgradeLocalPrompts } from '../src/duet/prompts.ts'
import { updateLocalPrompts } from '../src/duet/index.ts'
import { key } from '../src/core/index.ts'

let h: Host | undefined
afterEach(async () => { await h?.stop(); h = undefined })

it('separates brief reports from complete final deliverables without forcing Chinese or PRs', async () => {
  h = await startRuntime(undefined, true)
  const config = h.runtime.prompts.current().config
  const worker = composePrompt(config, 'worker')
  expect(worker).not.toContain('用中文')
  expect(worker).toContain('report: a brief result for the main session to understand and announce.')
  expect(worker).toContain('final: the complete deliverable shown directly to the user.')
  expect(worker).not.toContain('one or two short sentences')
  expect(worker).not.toContain('150 characters')
  expect(worker).toContain('The final response has no report or notification length limit.')
  expect(worker).not.toContain('A code change without a PR is not ready')
  expect(worker).not.toContain('Keep full evidence in summary')
  expect(worker).toContain('human_action:null or a ready report clears it')
  expect(worker).toContain('100-word limit. This is not a limit on the worker')
  const upstream = composePrompt(defaultPrompts(), 'worker')
  expect(upstream).toContain('A code change without a PR is not ready')
  expect(upstream).toContain('Keep full evidence in summary')
  const revision = h.runtime.prompts.current().revision
  updateLocalPrompts(h.runtime)
  expect(h.runtime.prompts.current().revision).toBe(revision)
})

it('upgrades saved local defaults once and preserves history and custom prompt sections', async () => {
  h = await startRuntime(undefined, true)
  const old = structuredClone(h.runtime.prompts.current().config)
  old.communication = '用中文简短自然地回复用户。消息来自本地 duet，不需要 GitHub 或飞书。先判断是询问还是委托执行；普通询问直接使用 replies answer，不必创建任务。不要将收到请求说成任务完成。'
  old.delivery = old.delivery.split('\n')[0]!
  for (const part of ['runtime/work', 'runtime/replies', 'runtime/handoff/worker']) delete old.overrides![part]
  old.scope = 'Custom workspace scope'
  old.skills = { example: 'Custom skill' }
  const saved = h.runtime.prompts.save(old, h.runtime.prompts.current().revision, 'tool')
  updateLocalPrompts(h.runtime)
  const next = h.runtime.prompts.current()
  expect(next.revision).toBe(saved.revision + 1)
  expect(next.config.communication).not.toContain('用中文')
  expect(next.config.delivery).toContain('final: the complete deliverable')
  expect(next.config.scope).toBe(old.scope)
  expect(next.config.skills).toEqual(old.skills)
  expect(h.runtime.prompts.version(saved.revision).config.communication).toBe(old.communication)
  const custom = structuredClone(next.config)
  custom.communication = 'Reply in the language requested by the user.'
  custom.delivery = 'Custom delivery policy'
  custom.overrides!['runtime/work'] = { text: 'Custom work policy' }
  expect(upgradeLocalPrompts(custom)).toEqual(custom)
  updateLocalPrompts(h.runtime)
  expect(h.runtime.prompts.current().revision).toBe(next.revision)
})

it('describes short reports without truncating or rejecting existing long reports', async () => {
  h = await startRuntime(undefined, true)
  h.duet!.receive({ protocol: 'duet_agent_v1', request_id: 'report', message: { text: 'List useful museums' } })
  await h.runtime.idle()
  const result = await h.route({ kind: 'accept', trigger_id: key('duet', 'report'), title: 'Museums', worktree_name: 'museums', acknowledgement: 'Checking.' })
  await h.runtime.idle()
  const id = (result.ticket as { ticket_id: string }).ticket_id
  type Schema = { parameters: { properties: { summary: { description: string; maxLength?: number } } } }
  const tool = h.tools.get(`worker-${id}`)!.get('orchestrator_report') as unknown as Schema
  expect(tool.parameters.properties.summary.description).toContain('complete user-facing deliverable')
  expect(tool.parameters.properties.summary.maxLength).toBeUndefined()
  const text = 'A'.repeat(1071)
  const response = await h.runTool(`worker-${id}`, 'orchestrator_report', { state: 'ready', summary: text })
  expect(response).toMatchObject({ reported: true })
})
