/** Resolves and seeds per-role default models on newly created sessions without mutating the global DSH default. */
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { RoleModel } from '../policy.ts'

export type ModelDisplay = { provider:string; model:string; source:'response'|'request'|'selection'|'configured' }
/** A small display projection, never the request envelope or provider credentials. */
export function modelDisplay(value:unknown, source:ModelDisplay['source']):ModelDisplay|null {
  if(!value || typeof value!=='object')return null
  const {provider,model}=value as Record<string,unknown>
  return typeof provider==='string' && provider.length>0 && typeof model==='string' && model.length>0
    ? {provider,model,source}:null
}
export function eventModelDisplay(event:{type:string;data:unknown}):ModelDisplay|null {
  const data=event.data as {header?:{config?:unknown};message?:{source?:{kind?:string}}}|undefined
  if(event.type==='request/header')return modelDisplay(data?.header?.config,'request')
  if(event.type==='assistant/message' && data?.message?.source?.kind==='model')return modelDisplay(data.message.source,'response')
  return null
}

/** Resolve a configured route through the live provider; catalog membership is not a restriction. */
export async function resolveRoleModel(ctx: Context, model: RoleModel): Promise<ModelSelection> {
  const effort = model.reasoningEffort === undefined ? {} : { reasoningEffort: ReasoningEffortId(model.reasoningEffort) }
  const value = await ctx.llm.resolveCallConfig({ provider: model.provider, model: model.model, ...effort })
  // resolveCallConfig validates the choice, but its *effective* effort can be
  // an adapter default. Only an explicitly selected effort belongs to AgentModel.
  return { provider: value.provider, model: value.model, ...effort }
}

// DSH hosts with step-bound selection own both prompt assembly and request routing.
// Older supported SDKs expose neither agent.model nor its selection type.
function nativeModel(agent:Agent) {
  const model=(agent as Agent & {model?:{select:(route:ModelSelection)=>void}}).model
  return typeof model?.select==='function'?model:undefined
}

/** Prepare a managed agent before waking its inbox. Older hosts bind at prompt assembly instead. */
export function bindManagedRoleModel(ctx:Context, agent:Agent, model:()=>RoleModel|null, lifetime?:AbortSignal):()=>Promise<void> {
  const native=nativeModel(agent)
  if(native)return async()=>{
    if(lifetime?.aborted || agent.status!=='idle')return
    const route=await resolveRoleModel(ctx,model()??(await ctx.sessionController.modelCatalog()).default)
    if(!lifetime?.aborted && agent.status==='idle')native.select(route)
  }
  let selected:ModelSelection|undefined
  let hostPrepared=false
  installLegacySelection(agent,lifetime,()=>{
    const dispose=[
      agent.ctx.on('system-prompt/assemble',async(_assembly,context,next)=>{
        if ('modelSelection' in context) hostPrepared=true
        if (hostPrepared) return next()
        const choice=selected??await resolveRoleModel(ctx,model()??(await ctx.sessionController.modelCatalog()).default)
        const result=await next()
        selected={provider:choice.provider,model:choice.model,...(choice.reasoningEffort?{reasoningEffort:choice.reasoningEffort}:{})}
        return {...result,variables:{...result.variables,provider:selected.provider,model:selected.model}}
      },{prepend:true}),
      agent.ctx.on('agent/request',async(_payload,next)=>{
        const result=await next()
        if(hostPrepared || lifetime?.aborted || !selected)return result
        const {reasoningEffort:_old,...rest}=result
        return {...rest,...selected}
      },{prepend:true}),
      ctx.on('agent/status',({agent:current,status})=>{
        if(current===agent&&status==='idle')selected=undefined
      }),
    ]
    return ()=>dispose.forEach(d=>d())
  })
  return async()=>{}
}

// A managed Agent can outlive its plugin runtime during a DSH profile reload.
function installLegacySelection(agent:Agent,lifetime:AbortSignal|undefined,install:()=>()=>void) {
  if(lifetime?.aborted)return
  agent.ctx.effect(()=>{
    const release=install()
    let active=true
    const stop=()=>{
      if(!active)return
      active=false
      lifetime?.removeEventListener('abort',stop)
      release()
    }
    lifetime?.addEventListener('abort',stop,{once:true})
    return stop
  })
}

/** Seed a role's configured model onto a brand-new session before its first request, leaving later manual or durable selections intact. */
export async function initializeRoleModel(ctx: Context, agent: Agent, model: RoleModel | null, lifetime?:AbortSignal): Promise<void> {
  if (!model) return
  if (agent.session.requestHeader() || agent.session.snapshotEvents().some(event => event.type === 'model/selection')) return
  const selected = await resolveRoleModel(ctx, model)
  if(lifetime?.aborted)return
  const native=nativeModel(agent)
  if(native){native.select(selected);await ctx.sessionPersistence.flush();return}
  // Avoid selectModel because it mutates the global DSH default; inject the selection for the initial request only.
  agent.session.append('model/selection', selected)
  let initial = true
  let assembled: ModelSelection | undefined
  let hostPrepared=false
  installLegacySelection(agent,lifetime,() => {
    const disposers = [
      agent.ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
        if ('modelSelection' in context) hostPrepared=true
        if (hostPrepared) return next()
        const selection = initial ? selected : undefined
        const result = await next()
        assembled = selection
        return selection ? { ...result, variables: { ...result.variables, provider: selection.provider, model: selection.model } } : result
      }, { prepend: true }),
      agent.ctx.on('agent/request', async (_payload, next) => {
        const result = await next()
        if (hostPrepared || lifetime?.aborted || !assembled) return result
        const { reasoningEffort: _inherited, ...rest } = result
        return { ...rest, ...assembled }
      }, { prepend: true }),
      ctx.on('session/event', (session, event) => {
        if (session === agent.session && (event.type === 'request/header' || event.type === 'model/selection')) initial = false
      }),
    ]
    return () => disposers.forEach(dispose => dispose())
  })
  await ctx.sessionPersistence.flush()
}
