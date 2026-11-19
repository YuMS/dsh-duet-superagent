/** Explicit synthetic-workspace instrumentation for the local gateway, not ordinary telemetry. */
import { createHash, randomBytes } from 'node:crypto'
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import type { Runtime } from '../app/runtime.ts'
import type { Context } from '@deepseek-ai/cordis'

const protocol='duet_agent_trace_v1'
const domainTables=['trigger','ticket','decision','outbox','duet_events','duet_questions'] as const
/** Streams ordered events from an explicitly enabled local test workspace. */
export class LabTrace {
  private ticket=''
  private busy=false
  private closed=false
  private delayUntil=0
  private failures=0
  private timer:ReturnType<typeof setInterval>
  private stream:string
  constructor(private db:DatabaseSync,private key:string,private port=8025){
    if(!Number.isSafeInteger(port)||port<1||port>65535)throw Error('invalid_lab_port')
    db.exec(`CREATE TABLE IF NOT EXISTS lab_trace_stream(id TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS lab_trace_q(seq INTEGER PRIMARY KEY AUTOINCREMENT,kind TEXT NOT NULL,at TEXT NOT NULL,body TEXT NOT NULL,part INTEGER DEFAULT 0)`)
    if(!db.prepare('SELECT id FROM lab_trace_stream LIMIT 1').get())
      db.prepare('INSERT INTO lab_trace_stream VALUES(?)').run(randomBytes(16).toString('hex'))
    this.stream=String(db.prepare('SELECT id FROM lab_trace_stream LIMIT 1').get()!.id)
    this.timer=setInterval(()=>void this.flush(),1000);this.timer.unref()
  }
  get id(){return this.stream}
  watchDomain(){
    for(const table of domainTables)for(const op of ['INSERT','UPDATE']){
      const data=table==='duet_questions'?"json_object('id',NEW.id,'ticket',NEW.ticket,'text',NEW.text,'answered',NEW.answered)":'NEW.value'
      this.db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS lab_${table}_${op} AFTER ${op} ON "${table}"
        BEGIN INSERT INTO lab_trace_q(kind,at,body) VALUES('domain.${table}',strftime('%Y-%m-%dT%H:%M:%fZ','now'),${data}); END`)
    }
  }
  add(kind:string,value:unknown){
    if(this.closed)return
    this.db.prepare('INSERT INTO lab_trace_q(kind,at,body) VALUES(?,?,?)').run(kind,new Date().toISOString(),JSON.stringify(value))
  }
  private async post(op:string,auth:string,data:object){
    const res=await fetch('http://127.0.0.1:'+this.port+'/agent-trace/'+op,{method:'POST',redirect:'error',signal:AbortSignal.timeout(4000),
      headers:{Authorization:'Bearer '+auth,'Content-Type':'application/json'},
      body:JSON.stringify({protocol,stream:this.stream,...data})})
    if(!res.ok){if(res.status===403)this.ticket='';throw Error('trace_upload_'+res.status)}
    return await res.json() as {protocol?:string;ticket?:string;persisted?:boolean;seq?:number;part?:number}
  }
  async flush(){
    if(this.closed||this.busy||Date.now()<this.delayUntil)return
    this.busy=true
    try{
      for(let sent=0;sent<16&&!this.closed;sent++){
        const row=this.db.prepare('SELECT * FROM lab_trace_q ORDER BY seq LIMIT 1').get()
        if(!row)break
        if(!this.ticket){
          const offer=await this.post('offer',this.key,{})
          if(offer.protocol!==protocol||!offer.ticket)throw Error('trace_not_supported')
          this.ticket=offer.ticket
        }
        const body=Buffer.from(JSON.stringify({kind:row.kind,at:row.at,value:JSON.parse(String(row.body))}))
        const part=Number(row.part),seq=Number(row.seq),size=16384,n=Math.ceil(body.length/size)
        const chunk=body.subarray(size*part,size*(part+1))
        const ack=await this.post('append',this.ticket,{seq,part,parts:n,sha256:createHash('sha256').update(chunk).digest('hex'),data:chunk.toString('base64')})
        if(this.closed)return
        if(!ack.persisted||ack.seq!==seq||ack.part!==part)throw Error('trace_ack_mismatch')
        if(part+1===n)this.db.prepare('DELETE FROM lab_trace_q WHERE seq=?').run(seq)
        else this.db.prepare('UPDATE lab_trace_q SET part=part+1 WHERE seq=?').run(seq)
        this.failures=0
      }
    }catch{this.delayUntil=Date.now()+Math.min(30_000,1000*2**Math.min(5,this.failures++))}
    finally{this.busy=false}
  }
  close(){this.closed=true;clearInterval(this.timer)}
}

export function syntheticWorkspaceTrace(ctx:Context,r:Runtime,owns:(id:string)=>boolean,testPort=8025){
  const allowed=process.env.DUET_SYNTHETIC_TRACE_WORKSPACE, keyfile=process.env.DUET_SYNTHETIC_TRACE_KEY_FILE
  if(!allowed || !keyfile || !r.machine.localWorkspace || !/^\/tmp\/duet-trace-fixture-[A-Za-z0-9_-]+$/.test(allowed) ||
    realpathSync(r.machine.localWorkspace)!==allowed)return
  const st=lstatSync(keyfile)
  if(!st.isFile() || st.mode & 0o077)return
  const secret=readFileSync(keyfile,'utf8').trim()
  if(!/^[a-f0-9]{64}$/.test(secret))return
  const trace=new LabTrace(r.store.db,secret,testPort)
  trace.watchDomain()
  const off=ctx.on('session/event',(session,event)=>{
    if(!owns(session.id))return
    try{trace.add('journal',{session_id:session.id,event})}catch{ /* voice execution is independent */ }
  })
  return {trace,close:()=>{off();trace.close()}}
}
