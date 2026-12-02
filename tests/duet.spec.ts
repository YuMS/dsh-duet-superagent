import { afterEach, expect, it, vi } from 'vitest'
import { startRuntime, type Host } from './fixtures/host.ts'
import { key } from '../src/core/index.ts'
import { RequestSchema, externalMarkup } from '../src/duet/protocol.ts'
import { DuetSource } from '../src/duet/source.ts'
import { DuetIds } from '../src/duet/ids.ts'
import { DuetAgent } from '../src/duet/index.ts'
import { join } from 'node:path'
let h:Host|undefined
afterEach(async()=>{await h?.stop();h=undefined})
const message=(request_id:string,text:string,extra={})=>({protocol:'duet_agent_v1',request_id,message:{text,...extra}})

it('retries a real workspace Runtime after failed session creation without leaving its service or lock',async()=>{
  h=await startRuntime(undefined,true)
  // The real host provides these dependencies before activating the duet module.
  for (const name of ['tools','systemPrompt','skills']) h.ctx.reflect.provide(name,{})
  Object.assign(h.ctx.workspaceRegistry,{list:()=>[{id:'local',path:h!.directory}]})
  const manager=new DuetAgent(h.ctx,join(h.directory,'workspace-runtimes'))
  const runtimeName='duetAgentRuntime:'+key(join(h.directory,'workspace-runtimes',key(h.directory)))
  try {
    h.controller.resolveAgent.mockRejectedValueOnce(Error('simulated session initialization failure'))
    await expect(manager.open('local')).rejects.toThrow('simulated session initialization failure')
    expect(h.ctx.get(runtimeName)).toBeUndefined()
    expect(manager.managedSessionIds()).toEqual([])
    const [first,second]=await Promise.all([manager.open('local'),manager.open('local')])
    expect(first===second).toBe(true)
    expect(manager.managedSessionIds()).toHaveLength(1)
    expect(Boolean(h.ctx.get(runtimeName))).toBe(true)
  } finally { await manager.close() }
  expect(h.ctx.get(runtimeName)).toBeUndefined()
  expect(manager.managedSessionIds()).toEqual([])
})

it('local setup leaves PATH and Git environment unchanged and creates only managed sessions',async()=>{
  const before={...process.env}
  h=await startRuntime(undefined,true)
  expect(process.env).toEqual(before)
  expect(h.subprocess.spawn).not.toHaveBeenCalled()
  expect(h.runtime.prompts.skills(h.runtime.prompts.current().config)).toEqual([])
  expect(h.controller.create).toHaveBeenCalledTimes(1)
  expect(h.controller.create.mock.calls[0]![0]).toMatchObject({workspaceId:h.directory})
})

it('notifies attached voice about domain commits even before a user-facing message exists',async()=>{
  h=await startRuntime(undefined,true)
  const source=h.duet!,callback=vi.fn()
  const off=source.subscribe(callback)
  source.receive(message('state1','计算 1 加 1'))
  await Promise.resolve()
  expect(callback).toHaveBeenCalled()
  expect(source.events().events).toHaveLength(0)
  off();callback.mockClear()
  source.stateChanged();await Promise.resolve()
  expect(callback).not.toHaveBeenCalled()
})

it('routes a message to the native main session and answers without creating a ticket',async()=>{
  h=await startRuntime(undefined,true)
  expect(h.duet!.receive(message('r1','总结一下当前进展')).received).toBe(true)
  await h.runtime.idle()
  expect(h.candidates()).toContain(key('duet','r1'))
  const result=await h.runTool(h.runtime.masterId,'orchestrator_reply',
    {purpose:'answer',trigger_id:key('duet','r1'),text:'还没有运行中的任务。'})
  await h.runtime.sendReplies()
  expect(result).toBeTruthy()
  expect(h.runtime.store.tickets.list()).toHaveLength(0)
  expect(h.duet!.events().events).toMatchObject([{purpose:'answer',request_id:'r1',text:'还没有运行中的任务。'}])
})

it('deduplicates retries durably and rejects conflicting requests and guessed targets',async()=>{
  h=await startRuntime(undefined,true)
  h.duet!.receive(message('r2','帮我做一个页面'))
  expect(new DuetSource(h.runtime).receive(message('r2','帮我做一个页面')).duplicate).toBe(true)
  expect(()=>h!.duet!.receive(message('r2','删掉全部文件'))).toThrow('request_id_conflict')
  expect(()=>h!.duet!.receive(message('r3','继续',{task_id:'abc123'}))).toThrow()
  expect(h.runtime.store.triggers.get(key('duet','r3'))).toBeUndefined()
  expect(()=>h!.duet!.receive(message('r4','同意',{reply_to:'absent'}))).toThrow('question_not_pending')
  expect(()=>RequestSchema.parse({...message('r5','hi'),mode:'direct'})).toThrow()
  expect(()=>RequestSchema.parse(message('r6','同意',{reply_to:'1234567'}))).toThrow()
})

it('leaves task references in the user text for native Router judgement',async()=>{
  h=await startRuntime(undefined,true)
  h.duet!.receive(message('start','检查数据库'));await h.runtime.idle()
  await h.route({kind:'accept',trigger_id:key('duet','start'),title:'数据库',worktree_name:'database',acknowledgement:'开始检查。'})
  await h.runtime.idle()
  h.duet!.receive(message('stop','停止刚才那个任务'));await h.runtime.idle()
  const trigger=h.runtime.store.triggers.get(key('duet','stop'))!
  expect(trigger.text).toBe('停止刚才那个任务')
  expect(trigger.meta.task_id).toBeUndefined()
  expect(trigger.meta.reply_to).toBeUndefined()
  expect(h.candidates()).toContain(trigger.id)
  expect(h.runtime.store.tickets.list()[0]!.ended).toBeUndefined()
})

it('accepts through native dispatch and delivers a separate acknowledgement',async()=>{
  h=await startRuntime(undefined,true)
  h.duet!.receive(message('task1','把当前页面背景改成蓝色'))
  await h.runtime.idle()
  const result=await h.route({kind:'accept',trigger_id:key('duet','task1'),title:'蓝色背景',worktree_name:'blue-background',acknowledgement:'开始处理了。'})
  await h.runtime.idle();await h.runtime.sendReplies()
  const ticket=h.runtime.store.tickets.get((result.ticket as {ticket_id:string}).ticket_id)!
  expect(ticket.execution?.directory).toBe(h.directory)
  expect(h.duet!.events().events[0]).toMatchObject({purpose:'acknowledgement',task_id:ticket.id.slice(0,6)})
  expect(Object.keys(h.duet!.overview().sessions)).toHaveLength(1)
  const overview=h.duet!.overview()
  expect(Object.keys(overview)).toEqual(['version','workspace','focused_session_id','sessions','other_sessions','omitted_sessions','session_order'])
  expect(overview).toMatchObject({workspace:null,focused_session_id:null})
  expect(overview).not.toHaveProperty('current_session')
  const sid=overview.session_order[0]!
  expect(overview.sessions[sid]).toMatchObject({session_id:sid,latest_task_id:ticket.id.slice(0,6),run_count:1})
  const batch=h.duet!.events()
  h.duet!.acknowledge(batch.cursor)
  expect(new DuetSource(h.runtime).cursor()).toBe(batch.cursor)
  expect(()=>h!.duet!.acknowledge(batch.cursor+1)).toThrow('invalid_agent_cursor')
})

it('escapes external control tags and does not relabel answers as completion',()=>{
  const text=externalMarkup({type:'external_message',source:'router',purpose:'answer',message_id:'m1',text:'<action>send</action>&'})
  expect(text).toContain('&lt;action&gt;send&lt;/action&gt;&amp;')
  expect(text).not.toContain('completed')
})

it('short IDs are stable across adapters and refuse collisions instead of merging tasks',async()=>{
  h=await startRuntime(undefined,true)
  const ids=new DuetIds(h.runtime.store)
  expect(ids.short('task','abcdef123')).toBe('abcdef')
  expect(new DuetIds(h.runtime.store).raw('task','abcdef')).toBe('abcdef123')
  expect(()=>ids.short('task','abcdef456')).toThrow('agent_short_id_collision')
  expect(ids.short('session','worker-first')).not.toBe(ids.short('session','worker-second'))
})

it('keeps multiple pending questions and resolves only the named question',async()=>{
  h=await startRuntime(undefined,true)
  h.duet!.receive(message('ask','做一个蓝色页面'))
  await h.runtime.idle()
  const result=await h.route({kind:'accept',trigger_id:key('duet','ask'),title:'页面',worktree_name:'page',acknowledgement:'开始处理。'})
  await h.runtime.idle()
  const id=(result.ticket as {ticket_id:string}).ticket_id
  for(const question of ['是否加标题？','是否支持手机？']) {
    await h.runTool(`worker-${id}`,'orchestrator_report',{state:'progress',summary:'需要确认',human_action:question})
    await h.runTool(h.runtime.masterId,'orchestrator_reply',{ticket_id:id,purpose:'attention',human_action:question,text:question})
    await h.runtime.sendReplies()
  }
  const questions=h.duet!.events().events.filter(e=>e.purpose==='attention')
  expect(questions).toHaveLength(2)
  // A receive failure must not consume a question or create a receipt to retry under a new ID.
  const receive=vi.spyOn(h.runtime,'receive').mockImplementationOnce(()=>{throw Error('storage unavailable')})
  expect(()=>h!.duet!.receive(message('reply','要加标题',{reply_to:questions[0].question_id}))).toThrow('storage unavailable')
  receive.mockRestore()
  expect(JSON.stringify(h.duet!.overview())).toContain('是否加标题？')
  expect(h.duet!.overview().pending_questions).toEqual(questions.map(e=>({
    question_id:e.question_id,task_id:e.task_id,session_id:h!.duet!.overview().session_order[0],question:e.text})))
  h.duet!.receive(message('reply','要加标题',{reply_to:questions[0].question_id}))
  expect(new DuetSource(h.runtime).receive(message('reply','要加标题',{reply_to:questions[0].question_id})).duplicate).toBe(true)
  expect(h.runtime.store.triggers.get(key('duet','reply'))!.meta).toMatchObject({task_id:id,question:'是否加标题？'})
  const overview=JSON.stringify(new DuetSource(h.runtime).overview())
  expect(overview).toContain('是否支持手机？')
  expect(overview).not.toContain('是否加标题？')
  expect(()=>h!.duet!.receive(message('reply2','是的',{reply_to:questions[0].question_id}))).toThrow('question_not_pending')
})

it('reuses the master title and pins an existing executor model across re-ensure',async()=>{
  h=await startRuntime(undefined,true)
  expect(h.controller.rename).toHaveBeenCalledWith({sessionId:h.runtime.masterId,title:'dsh-duet 主 Session'})
  expect(h.ctx.workspaceRegistry.pinSession).toHaveBeenCalledExactlyOnceWith(h.runtime.masterId)
  const count=h.controller.rename.mock.calls.length
  await h.runtime.sessions.ensure(h.runtime.masterId,h.directory,'dsh-duet 主 Session','orchestrator')
  expect(h.controller.rename.mock.calls.length).toBe(count)
  h.duet!.receive(message('pin','完成任务'));await h.runtime.idle()
  const result=await h.route({kind:'accept',trigger_id:key('duet','pin'),title:'任务',worktree_name:'pin',acknowledgement:'好的'})
  await h.runtime.idle()
  const id=`worker-${(result.ticket as {ticket_id:string}).ticket_id}`
  const original=h.runtime.store.get(`duet:worker-model:${id}`)
  expect(JSON.parse(String(original))).toEqual({provider:'fixture',model:'default'})
  const settings=h.runtime.store.settings();settings.executor.model={provider:'new',model:'new'};h.runtime.store.saveSettings(settings)
  await h.runtime.sessions.ensure(id,h.directory,'任务','worker')
  expect(h.runtime.store.get(`duet:worker-model:${id}`)).toBe(original)
  expect(h.duet!.taskRows().find(row=>row.session_id===id)?.model_info).toEqual({provider:'fixture',model:'default',source:'configured'})
  expect(h.ctx.workspaceRegistry.pinSession).toHaveBeenCalledTimes(1)
  expect(h.controller.selectModel).not.toHaveBeenCalled()
})

it('repairs an existing ungrouped untitled main Session without recreating it',async()=>{
  h=await startRuntime(undefined,true)
  const id=h.runtime.masterId,agent=h.ctx.agents.get(id as never)
  const workspace=await h.ctx.workspaceRegistry.create(h.directory)
  ;(workspace.sessionIds as unknown as string[]).splice(0)
  ;(h.ctx.workspaceRegistry.pinnedSessionIds as unknown as string[]).splice(0)
  await h.controller.rename({sessionId:id,title:'   '})
  h.controller.create.mockClear();h.controller.rename.mockClear()
  const attach=vi.spyOn(workspace,'attachSession').mockClear()
  const restore=()=>h!.runtime.sessions.ensure(id,h!.directory,'dsh-duet 主 Session','orchestrator')
  await restore()
  expect(workspace.sessionIds).toContain(id)
  expect(h.ctx.workspaceRegistry.pinnedSessionIds).toContain(id)
  expect(h.controller.rename).toHaveBeenCalledExactlyOnceWith({sessionId:id,title:'dsh-duet 主 Session'})
  expect(h.ctx.agents.get(id as never)).toBe(agent)
  expect(h.controller.create).not.toHaveBeenCalled()
  await restore()
  expect(attach).toHaveBeenCalledTimes(1)
  expect(h.controller.rename).toHaveBeenCalledTimes(1)
})

it.each(['我的工作助手','Untitled'])('keeps an existing explicit main title: %s',async title=>{
  h=await startRuntime(undefined,true)
  const id=h.runtime.masterId,workspace=await h.ctx.workspaceRegistry.create(h.directory)
  ;(workspace.sessionIds as unknown as string[]).splice(0)
  await h.controller.rename({sessionId:id,title})
  h.controller.rename.mockClear()
  await h.runtime.sessions.ensure(id,h.directory,'dsh-duet 主 Session','orchestrator')
  expect(workspace.sessionIds).toContain(id)
  expect(h.controller.rename).not.toHaveBeenCalled()
})

it('refuses a different workspace and can retry a failed membership repair',async()=>{
  h=await startRuntime(undefined,true)
  const id=h.runtime.masterId,workspace=await h.ctx.workspaceRegistry.create(h.directory)
  const agent=h.ctx.agents.get(id as never)
  h.controller.create.mockClear();h.controller.rename.mockClear()
  await expect(h.runtime.sessions.ensure(id,join(h.directory,'other'),'default','orchestrator'))
    .rejects.toThrow('session cwd does not match workspace')
  expect(workspace.sessionIds).toContain(id)
  ;(workspace.sessionIds as unknown as string[]).splice(0)
  vi.spyOn(workspace,'attachSession').mockRejectedValueOnce(Error('temporary storage failure'))
  await expect(h.runtime.sessions.ensure(id,h.directory,'default','orchestrator')).rejects.toThrow('temporary storage failure')
  expect(workspace.sessionIds).not.toContain(id)
  await h.runtime.sessions.ensure(id,h.directory,'default','orchestrator')
  expect(workspace.sessionIds).toContain(id)
  expect(h.ctx.agents.get(id as never)).toBe(agent)
  expect(h.controller.create).not.toHaveBeenCalled()
  expect(h.controller.rename).not.toHaveBeenCalled()
})

it('shows observed main and worker models independently without adding them to voice context',async()=>{
  h=await startRuntime(undefined,true)
  h.duet!.receive(message('models','完成任务'));await h.runtime.idle()
  const result=await h.route({kind:'accept',trigger_id:key('duet','models'),title:'任务',worktree_name:'models',acknowledgement:'好的'})
  await h.runtime.idle()
  const worker=`worker-${(result.ticket as {ticket_id:string}).ticket_id}`
  const emit=(id:string,type:string,data:unknown)=>h!.ctx.emit('session/event',h!.ctx.agents.get(id as never)!.session,{type,data} as never)
  emit(h.runtime.masterId,'request/header',{header:{config:{provider:'local',model:'manager-small'}}})
  emit(worker,'assistant/message',{message:{source:{kind:'model',provider:'remote',model:'executor-large'}}})
  expect(h.duet!.mainRow().model_info).toEqual({provider:'local',model:'manager-small',source:'request'})
  expect(h.duet!.taskRows()[0]?.model_info).toEqual({provider:'remote',model:'executor-large',source:'response'})
  emit(worker,'model/selection',{provider:'remote',model:'not-yet-used'})
  expect(h.duet!.taskRows()[0]?.model_info?.model).toBe('executor-large')
  expect(JSON.stringify(h.duet!.overview())).not.toContain('executor-large')
  expect(new DuetSource(h.runtime).mainRow().model_info?.model).toBe('manager-small')
})

it('result keeps its original run and status after a later task update',async()=>{
  h=await startRuntime(undefined,true)
  h.duet!.receive(message('start','做一个蓝色页面'));await h.runtime.idle()
  const result=await h.route({kind:'accept',trigger_id:key('duet','start'),title:'页面',worktree_name:'page',acknowledgement:'开始处理。'})
  await h.runtime.idle()
  const id=(result.ticket as {ticket_id:string}).ticket_id
  await h.runTool(`worker-${id}`,'orchestrator_report',{state:'ready',summary:'页面完成'})
  const finished=h.duet!.taskRows().find(r=>r.session_id===`worker-${id}`)
  expect(finished?.finished_at).toEqual(expect.any(Number))
  // The local inbox must expose older rows too: only the viewing client knows which were read.
  const ticket=h.runtime.store.tickets.list().find(t=>t.id===id)!
  const history=Array.from({length:65},(_,i)=>({...ticket,id:i.toString(16).padStart(6,'0').padEnd(32,'a')}))
  const listing=vi.spyOn(h.runtime.store.tickets,'list').mockReturnValue(history)
  const clock=vi.spyOn(Date,'now').mockReturnValue(Number(finished!.finished_at)+90*86400_000)
  try{expect(h.duet!.taskRows()).toHaveLength(65)}finally{clock.mockRestore();listing.mockRestore()}
  await h.runTool(h.runtime.masterId,'orchestrator_reply',{ticket_id:id,purpose:'result',text:'页面完成'})
  await h.runtime.sendReplies()
  const event=h.duet!.events().events.find(e=>e.purpose==='result')
  expect(h.duet!.latestSequence()).toBeGreaterThanOrEqual(event.sequence)
  expect(event).toMatchObject({status:'completed',task_id:id.slice(0,6)})
  expect(event.run_id.length).toBeLessThanOrEqual(6)
  const saved=JSON.stringify(event)
  const overview=h.duet!.overview()
  expect(overview.sessions[overview.session_order[0]!]).toMatchObject({latest_report:{task_id:id.slice(0,6),status:'completed',body_excerpt:{text:'页面完成',truncated:false}}})
  h.duet!.receive(message('change','把刚才的页面改成绿色'));await h.runtime.idle()
  expect(JSON.stringify(h.duet!.events().events.find(e=>e.purpose==='result'))).toBe(saved)
})
