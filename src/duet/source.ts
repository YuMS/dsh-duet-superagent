import { z } from 'zod'
import { key, latestAssignment, type OutboundMessage } from '../core/index.ts'
import type { Runtime } from '../app/runtime.ts'
import type { SourceKind } from '../sources/kind.ts'
import { RequestSchema, type AgentEvent } from './protocol.ts'
import { DuetIds } from './ids.ts'
import type { LabTrace } from './lab-trace.ts'
import type { TraceStore } from './trace-store.ts'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { followupNotice } from '../app/notices.ts'

/** The Engine owns tasks; this adapter only translates authenticated local messages. */
export class DuetSource {
  labTrace?:LabTrace
  trace?:TraceStore
  private readonly listeners=new Set<()=>void>()
  private scheduled=false
  stateChanged() {
    if(!this.listeners.size || this.scheduled)return
    this.scheduled=true
    // Domain events are emitted inside the engine's synchronous SQL transaction.
    queueMicrotask(()=>{this.scheduled=false;for(const fn of this.listeners){try{fn()}catch{/* May detach during delivery. */}}})
  }
  readonly ids:DuetIds
  constructor(readonly runtime:Runtime) {
    runtime.store.db.exec('CREATE TABLE IF NOT EXISTS duet_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, value TEXT NOT NULL)')
    runtime.store.db.exec("CREATE INDEX IF NOT EXISTS duet_events_by_task ON duet_events(json_extract(value,'$.task_id'),seq DESC)")
    runtime.store.db.exec('CREATE TABLE IF NOT EXISTS duet_questions (id TEXT PRIMARY KEY, ticket TEXT NOT NULL, text TEXT NOT NULL, answered INTEGER NOT NULL DEFAULT 0)')
    this.ids=new DuetIds(runtime.store)
  }
  kind():SourceKind {
    return {kind:'duet',title:{zh:'duet',en:'duet'},description:{zh:'本地语音任务',en:'Local voice tasks'},
      schema:z.object({}).strict(),fields:[],health:['duet'],scope:()=>({listened:true,observed:false}),
      channel:{allowed:()=>true,link:()=>({url:'',label:{zh:'duet',en:'duet'}}),send:async (_host,message)=>{this.publish(message);return 'sent'}},
    }
  }
  receive(value:unknown) {
    const request=RequestSchema.parse(value), {runtime}=this
    const id=key('duet',request.request_id)
    const previous=runtime.store.triggers.get(id)
    // Keep the empty legacy target slot so already persisted text-only retries match.
    const fingerprint=JSON.stringify([request.message.text,null,request.message.reply_to??null])
    if(previous) {
      if(previous.meta.fingerprint!==fingerprint) throw Error('request_id_conflict')
      return {protocol:'duet_agent_v1',request_id:request.request_id,received:true,duplicate:true}
    }
    const {text,reply_to}=request.message
    const questionId=reply_to?this.ids.raw('question',reply_to):undefined
    const question=questionId?runtime.store.db.prepare('SELECT * FROM duet_questions WHERE id=? AND answered=0').get(questionId):undefined
    if(reply_to&&!question) throw Error('question_not_pending')
    // Only a known question provides an explicit target. Ordinary text is routed by the Engine.
    const ticket=question?runtime.store.tickets.get(String(question.ticket)):undefined
    if(question&&!ticket) throw Error('question_task_missing')
    const source=ticket ? runtime.store.triggers.get(ticket.origin.triggerId) : undefined
    const thread=source?.threads.find(t=>t.source==='duet')?.id ?? request.request_id
    runtime.store.atomic(()=>{
    const result=runtime.receive({id,source:'duet',threads:[{source:'duet',id:thread}],actor:{source:'duet',id:'local-user'},
      human:true,addressed:'direct',at:new Date().toISOString(),text,
      channel:{source:'duet',thread:`duet:${thread}`,address:{request_id:request.request_id}},
      meta:{fingerprint,request_id:request.request_id,...(ticket?{task_id:ticket.id}:{}),...(questionId?{reply_to:questionId,question:question?.text}:{})}})
    if(result==='filtered') throw Error('agent_message_filtered')
    if(questionId)runtime.store.db.prepare('UPDATE duet_questions SET answered=1 WHERE id=?').run(questionId)
    })
    return {protocol:'duet_agent_v1',request_id:request.request_id,received:true,duplicate:false}
  }
  /** A person typing in a managed worker names that ticket explicitly, not by UI focus. */
  receiveSessionInput(sessionId: string, message: UserMessage): boolean {
    if (message.source.kind !== 'user' || !sessionId.startsWith('worker-')) return false
    const { runtime } = this
    const ticket = runtime.store.tickets.get(sessionId.slice('worker-'.length))
    if (!ticket) return false
    // Preserve native multimodal input rather than dropping attachments in a text relay.
    if (!message.content.length || message.content.some(block => block.type !== 'text')) return false
    const text = message.content.map(block => block.type === 'text' ? block.text : '').join('\n')
    if (!text.trim()) return false
    const requestId = key('duet-session', sessionId, message.id)
    const id = key('duet', requestId)
    runtime.store.atomic(() => {
      const previous = runtime.store.triggers.get(id)
      if (previous) {
        if (previous.text !== text) throw Error('request_id_conflict')
        return
      }
      // A separate thread avoids broadcasting typed input to other subscribed tasks.
      // Persist intake and attach together: a retry must not deliver the text twice.
      const result = runtime.receive({ id, source: 'duet', threads: [{ source: 'duet', id: requestId }],
        actor: { source: 'duet', id: 'local-user' }, human: true, addressed: 'direct',
        at: new Date().toISOString(), text,
        channel: { source: 'duet', thread: `duet:${requestId}`, address: { request_id: requestId } },
        meta: { request_id: requestId, duet_session: { session_id: sessionId, ticket_id: ticket.id,
          input: 'typed', stopped: ticket.ended?.by === 'human' }, message_id: message.id } })
      if (result === 'filtered') throw Error('agent_message_filtered')
      // Human-stopped work needs a new routing decision. Engine.attach itself checks
      // the mandate/policy and resumes completed work through the normal slot queue.
      if (ticket.ended?.by !== 'human') {
        runtime.engine.attach(ticket.id, id)
        const notice = followupNotice(runtime.store, runtime.sources, id)
        if (notice) runtime.sessions.relay(notice.id, notice.text)
      }
    })
    return true
  }
  publish(message:OutboundMessage) {
    if(!message.purpose) throw Error('agent_message_purpose_missing')
    const trigger=message.triggerId ? this.runtime.store.triggers.get(message.triggerId) : undefined
    const event:AgentEvent={type:'external_message',source:'router',message_id:message.id,purpose:message.purpose,text:message.text,
      request_id:String(trigger?.meta.request_id ?? message.channel.address.request_id ?? ''),
      ...(message.ticketId?{task_id:message.ticketId}:{}),...(message.runId?{run_id:message.runId}:{}),
      ...(message.sessionName?{session_name:message.sessionName}:{}),...(message.resultStatus?{status:message.resultStatus}:{}),
      ...(message.questionId?{question_id:message.questionId}:{})}
    if(event.purpose==='result'&&(!event.task_id||!event.run_id||!['completed','failed','cancelled'].includes(event.status??''))) throw Error('invalid_agent_result')
    if(event.purpose==='attention'&&(!event.task_id||!event.question_id)) throw Error('invalid_agent_attention')
    this.runtime.store.atomic(()=>{
      if(event.purpose==='attention')this.runtime.store.db.prepare('INSERT OR IGNORE INTO duet_questions(id,ticket,text) VALUES (?,?,?)').run(event.question_id!,event.task_id!,event.text)
      const visible={...event}
      for(const [field,kind] of [['task_id','task'],['run_id','run'],['message_id','message'],['request_id','request'],['question_id','question']] as const) {
        const raw=event[field]
        if(raw)visible[field]=this.ids.short(kind,raw)
      }
      this.runtime.store.db.prepare('INSERT OR IGNORE INTO duet_events(id,value) VALUES (?,?)').run(event.message_id,JSON.stringify(visible))
    })
    for(const listener of this.listeners) {try{listener()}catch{/* Durable events remain available for replay. */}}
  }
  events(after=0,limit=50) {
    if(!Number.isSafeInteger(after)||after<0) throw Error('invalid_agent_cursor')
    if(!Number.isSafeInteger(limit)||limit<1||limit>100) throw Error('invalid_agent_limit')
    const rows=this.runtime.store.db.prepare('SELECT seq,value FROM duet_events WHERE seq>? ORDER BY seq LIMIT ?').all(after,Math.min(100,Math.max(1,limit)))
    return {events:rows.map(row=>({sequence:Number(row.seq),...JSON.parse(String(row.value))})),cursor:rows.length?Number(rows.at(-1)!.seq):after}
  }
  overview() {
    const sessions=this.runtime.store.tickets.list().sort((a,b)=>Number(!!a.ended)-Number(!!b.ended)||b.updatedAt.localeCompare(a.updatedAt))
    const details:Record<string,unknown>={}, other:Record<string,unknown>={}, order:string[]=[]
    const pending=this.runtime.store.db.prepare('SELECT id,ticket,text FROM duet_questions WHERE answered=0 ORDER BY rowid').all().map(q=>({
      question_id:this.ids.short('question',String(q.id)),task_id:this.ids.short('task',String(q.ticket)),
      session_id:this.ids.short('session','worker-'+q.ticket),question:String(q.text)}))
    const view={version:'harness_overview_v1',workspace:null,focused_session_id:null,sessions:details,
      other_sessions:other,omitted_sessions:0,...(pending.length?{pending_questions:pending}:{}),session_order:order}
    const latestReport=this.runtime.store.db.prepare("SELECT value FROM duet_events WHERE json_extract(value,'$.task_id')=? ORDER BY seq DESC LIMIT 1")
    const excerpt=(text:string,limit:number)=>{const chars=Array.from(text);return {text:chars.slice(0,limit).join(''),truncated:chars.length>limit}}
    const fits=()=>Array.from(JSON.stringify(view)).length<=6000
    if(!fits())throw Error('pending_questions_exceed_overview_budget')
    for(const ticket of sessions) {
      const run=latestAssignment(ticket)
      const origin=this.runtime.store.triggers.get(ticket.origin.triggerId)
      const input=[...ticket.inputs].reverse().find(i=>i.kind==='trigger'&&i.human&&!i.context&&!this.runtime.store.triggers.get(i.triggerId)?.meta.reply_to)
      const latest=input?.kind==='trigger'?this.runtime.store.triggers.get(input.triggerId)??origin:origin
      const sid=this.ids.short('session',`worker-${ticket.id}`)
      const taskId=this.ids.short('task',ticket.id)
      const slim={session_id:sid,name:ticket.title}
      if(order.length<10){
        const row=latestReport.get(taskId)
        const report:AgentEvent|undefined=row?JSON.parse(String(row.value)):undefined
        const outcome=ticket.ended?.outcome
        const state=outcome?(outcome==='completed'||outcome==='merged'?'completed':outcome==='dropped'?'failed':'cancelled'):
          pending.some(q=>q.session_id===sid)?'waiting_user':report?.purpose==='result'&&report.run_id===(run&&this.ids.short('run',run.id))?report.status:
          run?.state==='pending'||!run?'queued':'running'
        details[sid]={...slim,state,...(latest?{latest_task_excerpt:excerpt(latest.text,280),latest_task_id:taskId}:{}),
          ...(report?{latest_report:{task_id:taskId,status:report.status??null,body_excerpt:excerpt(report.text,360)}}:{}),
          run_count:ticket.assignments.length}
        order.push(sid)
        if(fits())continue
        order.pop();delete details[sid]
      }
      other[sid]=slim
      if(!fits()){delete other[sid];view.omitted_sessions++}
    }
    return view
  }
  owns(sessionId:string) {
    return sessionId===this.runtime.masterId || this.runtime.store.tickets.list().some(t=>`worker-${t.id}`===sessionId)
  }
  // Local DSH page only. Native session IDs do not belong in the model prompt.
  mainRow() {
    return {session_id:this.runtime.masterId,name:'dsh-duet 主会话',model_info:this.runtime.sessions.modelInfo(this.runtime.masterId)}
  }
  taskRows() {
    return this.runtime.store.tickets.list().map(ticket=>{
      const run=latestAssignment(ticket)
      const report=run?.report && (!run.deliveredAt || run.deliveredAt<run.report.at) ? run.report : null
      const at=(!ticket.attention && report && ['ready','dropped'].includes(report.state) && report.at) || ticket.ended?.at
      return {ticket,run,report,finished_at:at ? Date.parse(at) : null}
    })
      .sort((a,b)=>Number(!!a.finished_at)-Number(!!b.finished_at)||b.ticket.updatedAt.localeCompare(a.ticket.updatedAt))
      .map(({ticket,run,report,finished_at})=>{
        return {session_id:`worker-${ticket.id}`,task_id:this.ids.short('task',ticket.id),
          model_info:this.runtime.sessions.modelInfo(`worker-${ticket.id}`),
          finished_at,
          run_id:run?this.ids.short('run',run.id):null,name:ticket.title.slice(0,200),
          state:ticket.ended?.outcome??(ticket.attention?'waiting_user':report?.state??run?.state??'queued')}
      })
  }
  subscribe(listener:()=>void) {this.listeners.add(listener);return ()=>{this.listeners.delete(listener)}}
  cursor() {return Number(this.runtime.store.get('duet:delivery-cursor')??0)}
  latestSequence() {return Number(this.runtime.store.db.prepare('SELECT COALESCE(MAX(seq),0) AS seq FROM duet_events').get()!.seq)}
  acknowledge(cursor:number) {
    if(!Number.isSafeInteger(cursor)||cursor<0)throw Error('invalid_agent_cursor')
    const maximum=this.latestSequence()
    if(cursor>maximum)throw Error('invalid_agent_cursor')
    this.runtime.store.set('duet:delivery-cursor',String(Math.max(this.cursor(),cursor)))
  }
}
