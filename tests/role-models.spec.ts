import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { agentEvents, installModelSelection, type Agent, type ModelSelection, type ModelSelectionRef } from '@deepseek-ai/dsh-agent'
import { Session, SessionId } from '@deepseek-ai/dsh-session'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import { initializeRoleModel, bindManagedRoleModel, eventModelDisplay, modelDisplay } from '../src/app/role-models.ts'
const contexts: Context[] = []
it('projects only model identity and distinguishes configured, requested and returned models',()=>{
  expect(modelDisplay({provider:'local',model:'small',apiKey:'secret'},'configured')).toEqual({provider:'local',model:'small',source:'configured'})
  expect(eventModelDisplay({type:'request/header',data:{header:{config:{provider:'remote',model:'large',token:'secret'}}}})).toEqual({provider:'remote',model:'large',source:'request'})
  expect(eventModelDisplay({type:'assistant/message',data:{message:{source:{kind:'model',provider:'remote',model:'fallback'}}}})).toEqual({provider:'remote',model:'fallback',source:'response'})
  expect(eventModelDisplay({type:'assistant/message',data:{message:{source:{kind:'plugin',provider:'fake',model:'fake'}}}})).toBeNull()
  expect(eventModelDisplay({type:'model/selection',data:{provider:'new',model:'unexecuted'}})).toBeNull()
  expect(modelDisplay({provider:'local'},'request')).toBeNull()
})
afterEach(async () => { await Promise.all(contexts.splice(0).map(ctx => ctx.fiber.dispose())); vi.restoreAllMocks() })
async function fixture() {
  const ctx = new Context(); contexts.push(ctx); await ctx.plugin(SystemPrompt)
  const resolve = vi.fn(async value => value)
  const flush = vi.fn(async () => {})
  ctx.reflect.provide('llm', { resolveCallConfig: resolve })
  ctx.reflect.provide('sessionPersistence', { flush })
  const session = Session.create(SessionId('role-model'))
  const agent = { ctx, session } as Agent
  const host: ModelSelectionRef = { get current() { return session.requestHeader()?.config ?? { provider: 'host', model: 'default', reasoningEffort: ReasoningEffortId('high') } }, assembled: undefined }
  installModelSelection(ctx, host)
  const request = () => agentEvents(ctx, agent).waterfall('agent/request', { turn: 1, step: 1, signal: new AbortController().signal }, async () => ({ provider: 'seed', model: 'seed' }))
  const record = (selection: ModelSelection) => { const event = session.append('request/header', { header: { config: selection }, reason: 'initial' }); ctx.emit('session/event', session, event) }
  return { ctx, agent, host, resolve, flush, request, record }
}
it('keeps prompt variables and initial routing on the role model without saving the host default', async () => {
  const { ctx, agent, request, record, flush } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker-provider', model: 'worker-model' })
  expect((await ctx.systemPrompt.assemble()).variables).toMatchObject({ provider: 'worker-provider', model: 'worker-model' })
  const selected = await request()
  expect(selected).toEqual({ provider: 'worker-provider', model: 'worker-model' })
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(true)
  expect(flush).toHaveBeenCalledOnce()
  record(selected)
  // A retry of the same assembled step keeps the same model even after the header is persisted.
  expect(await request()).toEqual(selected)
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(selected)
})
it('lets a later explicit selection win without changing the in-flight assembled step', async () => {
  const { ctx, agent, host, request } = await fixture()
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'one' })
  await ctx.systemPrompt.assemble()
  const manual = { provider: 'manual', model: 'two', reasoningEffort: ReasoningEffortId('low') }
  Object.defineProperty(host, 'current', { value: manual, configurable: true })
  const event = agent.session.append('model/selection', manual); ctx.emit('session/event', agent.session, event)
  expect(await request()).toEqual({ provider: 'worker', model: 'one' })
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(manual)
})
it.each(['header', 'selection'])('preserves a resumed Session with existing %s', async kind => {
  const { ctx, agent, resolve } = await fixture()
  const existing = { provider: 'existing', model: 'keep' }
  if (kind === 'header') agent.session.append('request/header', { header: { config: existing }, reason: 'initial' })
  else agent.session.append('model/selection', existing)
  await initializeRoleModel(ctx, agent, { provider: 'worker', model: 'new' })
  expect(resolve).not.toHaveBeenCalled()
})
it('inherits the host when unset and fails unavailable routes before recording a selection', async () => {
  const { ctx, agent, resolve, request } = await fixture()
  await initializeRoleModel(ctx, agent, null)
  await ctx.systemPrompt.assemble()
  expect(await request()).toMatchObject({ provider: 'host', model: 'default' })
  resolve.mockRejectedValueOnce(new Error('unknown provider'))
  await expect(initializeRoleModel(ctx, agent, { provider: 'unknown', model: 'x' })).rejects.toThrow('unknown provider')
  expect(agent.session.snapshotEvents().some(event => event.type === 'model/selection')).toBe(false)
})

it('managed model changes wait for idle and never mutate DSH defaults',async()=>{
  const {ctx,agent,request,resolve}=await fixture()
  let model={provider:'local',model:'one'}
  bindManagedRoleModel(ctx,agent,()=>model)
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(model)
  model={provider:'local',model:'two'}
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual({provider:'local',model:'one'})
  ctx.emit('agent/status',{agent,status:'idle'} as never)
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(model)
  expect(resolve).toHaveBeenCalledTimes(2)
  expect(agent.session.snapshotEvents().filter(e=>e.type==='model/selection')).toHaveLength(0)
})

it('selects a changed profile default on a restored native agent before step preparation, never during a request',async()=>{
  const {ctx,agent,host,request}=await fixture()
  const old={provider:'deepseek-official',model:'deepseek-flash'}
  const newer={provider:'cpa',model:'gemini-4-neon'}
  const catalog=vi.fn(async()=>({default:newer}))
  ctx.reflect.provide('sessionController',{modelCatalog:catalog})
  let route:ModelSelection=old
  let status='idle'
  Object.defineProperties(agent,{model:{value:{select:(value:ModelSelection)=>{route=value}}},status:{get:()=>status}})
  Object.defineProperty(host,'current',{get:()=>route})
  let explicit:ModelSelection|null=null
  const prepare=bindManagedRoleModel(ctx,agent,()=>explicit)
  await prepare()
  expect(route).toEqual(newer)
  status='running'
  const fixed=route
  explicit={...old,reasoningEffort:ReasoningEffortId('low')}
  await prepare()
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(fixed)
  status='idle';await prepare()
  expect(route).toEqual(explicit)
  expect(catalog).toHaveBeenCalledTimes(1)
})

it('keeps an adapter-default low implicit across native selections, including after explicit low is cleared',async()=>{
  const {ctx,agent,resolve}=await fixture()
  const base={provider:'deepseek-account',model:'deepseek-flash'}
  const low=ReasoningEffortId('low')
  resolve.mockImplementation(async config=>({reasoningEffort:low,...config}))
  ctx.reflect.provide('sessionController',{modelCatalog:async()=>({default:base})})
  const select=vi.fn()
  Object.defineProperties(agent,{model:{value:{select}},status:{value:'idle'}})
  let choice:ModelSelection|null=null
  const prepare=bindManagedRoleModel(ctx,agent,()=>choice)
  await prepare()
  choice={...base,reasoningEffort:low};await prepare()
  choice=base;await prepare()
  expect(select.mock.calls.map(([route])=>route)).toEqual([base,{...base,reasoningEffort:low},base])
})

it.each(['managed','initial'] as const)('%s legacy hook respects a host-prepared step and is removed when its runtime stops',async kind=>{
  const {ctx,agent,host,request,resolve}=await fixture()
  const lifetime=new AbortController()
  const base={provider:'deepseek-account',model:'deepseek-flash'}
  resolve.mockImplementation(async config=>({reasoningEffort:ReasoningEffortId('low'),...config}))
  if(kind==='initial')await initializeRoleModel(ctx,agent,base,lifetime.signal)
  else bindManagedRoleModel(ctx,agent,()=>base,lifetime.signal)
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(base)
  const manual={...base,reasoningEffort:ReasoningEffortId('high')}
  Object.defineProperty(host,'current',{value:manual,configurable:true})
  await ctx.systemPrompt.assemble({modelSelection:manual} as Parameters<typeof ctx.systemPrompt.assemble>[0])
  expect(await request()).toEqual(manual)
  // An unscoped prompt preview must not reactivate the old request override.
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(manual)
  lifetime.abort()
  await ctx.systemPrompt.assemble()
  expect(await request()).toEqual(manual)
})
