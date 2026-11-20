/** Durable, attachment-free execution trace. Transport is owned by the voice host. */
import { randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

export const TRACE_PROTOCOL = 'duet_trace_v1'
const tables = ['trigger','ticket','decision','outbox','duet_events','duet_questions'] as const
const journalTypes = new Set(['user/message','assistant/message','assistant/attempt','tool/call','tool/result',
  'turn/start','turn/end','step/start','step/end','model/selection','llm/retry','llm/retry-started',
  'approval/asked','approval/decided','command/run','command/done','subagent/descriptor',
  'team/task','team/message/queued','team/message/delivered','goal/change'])
export function traceJournal(event:{type:string}) {
  return journalTypes.has(event.type)?event:{type:event.type,omitted:'non_execution_event'}
}
const secret = /authorization|cookie|api.?key|^(token|secret|password|access_token|refresh_token)$/i
const binaryKey = /^(attachments?|images?|files?|image_url|file_url|audio_url|base64|blob|binary|bytes)$/i

export function traceValue(value:unknown, depth=0):unknown {
  if(depth>40)return {omitted:'depth_limit'}
  if(value==null || typeof value==='number' || typeof value==='boolean')return value
  if(typeof value==='string') {
    // Tool arguments may themselves be serialized JSON.
    if(depth<35 && /^[\[{]/.test(value.trim())) {
      try{return JSON.stringify(traceValue(JSON.parse(value),depth+1))}catch{/* ordinary text */}
    }
    return value
    .replace(/data:[^\s,;]+(?:;base64)?,[^\s"'<>]+/gi,'[attachment omitted]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,'Bearer [redacted]')
    .replace(/\b((?:api[_-]?key|access[_-]?token|password|secret)\s*[=:]\s*)[^\s,;"']+/gi,'$1[redacted]')
  }
  if(value instanceof Uint8Array || value instanceof ArrayBuffer)return {omitted:'binary'}
  if(Array.isArray(value))return value.map(item=>traceValue(item,depth+1))
  if(typeof value!=='object')return {omitted:'unsupported'}
  const row=value as Record<string,unknown>
  // DSH attachments and multimodal content blocks are represented, never dereferenced.
  if(/^(image|image_url|input_image|file|input_file|attachment|audio|input_audio|video)$/.test(String(row.type ?? row.kind ?? '')))
    return {omitted:'attachment',kind:String(row.type??row.kind)}
  return Object.fromEntries(Object.entries(row).map(([k,v])=>[k,secret.test(k)?'[redacted]':
    binaryKey.test(k)?{omitted:'attachment',count:Array.isArray(v)?v.length:1}:traceValue(v,depth+1)]))
}

/** Workspace-local execution queue with frozen batches and durable acknowledgements. */
export class TraceStore {
  readonly id:string
  private closed=false
  constructor(private db:DatabaseSync, private maxBytes=64*1024*1024) {
    db.exec(`CREATE TABLE IF NOT EXISTS duet_trace_meta(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS duet_trace_queue(seq INTEGER PRIMARY KEY AUTOINCREMENT,body TEXT NOT NULL,bytes INTEGER NOT NULL);
      INSERT OR IGNORE INTO duet_trace_meta VALUES('bytes','0');`)
    if(!db.prepare("SELECT value FROM duet_trace_meta WHERE key='stream'").get())
      db.prepare('INSERT INTO duet_trace_meta VALUES(?,?)').run('stream',randomBytes(16).toString('hex'))
    this.id=String(db.prepare("SELECT value FROM duet_trace_meta WHERE key='stream'").get()!.value)
    db.function('duet_trace_json',value=>{
      try {return JSON.stringify(traceValue(JSON.parse(String(value))))}catch{return '{"omitted":"invalid_json"}'}
    })
    db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS duet_trace_added AFTER INSERT ON duet_trace_queue BEGIN
        UPDATE duet_trace_meta SET value=CAST(value AS INTEGER)+NEW.bytes WHERE key='bytes'; END;
      CREATE TEMP TRIGGER IF NOT EXISTS duet_trace_removed AFTER DELETE ON duet_trace_queue BEGIN
        UPDATE duet_trace_meta SET value=MAX(0,CAST(value AS INTEGER)-OLD.bytes) WHERE key='bytes'; END;`)
    for(const table of tables)for(const op of ['INSERT','UPDATE']) {
      const data=table==='duet_questions'?"json_object('id',NEW.id,'ticket',NEW.ticket,'text',NEW.text,'answered',NEW.answered)":'NEW.value'
      db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS duet_trace_${table}_${op} AFTER ${op} ON "${table}" BEGIN
        INSERT INTO duet_trace_queue(body,bytes) SELECT body,length(CAST(body AS BLOB)) FROM
        (SELECT json_object('kind','domain.${table}','at',strftime('%Y-%m-%dT%H:%M:%fZ','now'),
          'value',json(duet_trace_json(${data}))) AS body); END;`)
    }
    if(!db.prepare("SELECT value FROM duet_trace_meta WHERE key='initialized'").get()) {
      for(const table of tables)for(const row of db.prepare(`SELECT * FROM "${table}"`).all())
        this.add('snapshot.'+table,'value' in row?JSON.parse(String(row.value)):row)
      db.prepare("INSERT INTO duet_trace_meta VALUES('initialized','1')").run()
    }
  }
  add(kind:string,value:unknown) {
    if(this.closed)return
    const body=JSON.stringify({kind,at:new Date().toISOString(),value:traceValue(value)})
    this.db.prepare('INSERT INTO duet_trace_queue(body,bytes) VALUES(?,?)').run(body,Buffer.byteLength(body))
    this.compact()
  }
  private compact() {
    const bytes=Number(this.db.prepare("SELECT value FROM duet_trace_meta WHERE key='bytes'").get()!.value)
    if(bytes<=this.maxBytes)return
    // Keep a frozen batch intact while it awaits acknowledgement.
    const pending=this.db.prepare("SELECT value FROM duet_trace_meta WHERE key='pending'").get()
    const floor=pending?Number(JSON.parse(String(pending.value)).seq):0
    const rows=this.db.prepare('SELECT seq,bytes FROM duet_trace_queue WHERE seq>? ORDER BY seq DESC').all(floor)
    let keep=0,cut=0
    for(const row of rows){keep+=Number(row.bytes);if(keep>this.maxBytes/2){cut=Number(row.seq);break}}
    if(cut){
      this.db.prepare('DELETE FROM duet_trace_queue WHERE seq>? AND seq<=?').run(floor,cut)
      const body=JSON.stringify({kind:'trace.gap',at:new Date().toISOString(),value:{through_seq:cut,reason:'local_queue_limit'}})
      this.db.prepare('INSERT INTO duet_trace_queue(body,bytes) VALUES(?,?)').run(body,Buffer.byteLength(body))
    }
  }
  head():{seq:number;body:string}|undefined {
    this.compact()
    const pending=this.db.prepare("SELECT value FROM duet_trace_meta WHERE key='pending'").get()
    if(pending)return JSON.parse(String(pending.value))
    const rows=this.db.prepare('SELECT seq,body,bytes FROM duet_trace_queue ORDER BY seq LIMIT 64').all()
    if(!rows.length)return
    const records=[];let bytes=0,seq=0
    for(const row of rows){
      if(records.length && bytes+Number(row.bytes)>64*1024)break
      bytes+=Number(row.bytes);seq=Number(row.seq)
      records.push({seq,record:JSON.parse(String(row.body))})
    }
    const packet={seq,body:JSON.stringify({kind:'trace.batch',records})}
    this.db.prepare("INSERT INTO duet_trace_meta(key,value) VALUES('pending',?)").run(JSON.stringify(packet))
    return packet
  }
  acknowledge(seq:number) {
    const pending=this.db.prepare("SELECT value FROM duet_trace_meta WHERE key='pending'").get()
    if(!pending || JSON.parse(String(pending.value)).seq!==seq)return
    this.db.exec('SAVEPOINT duet_trace_ack')
    try{
      this.db.prepare('DELETE FROM duet_trace_queue WHERE seq<=?').run(seq)
      this.db.prepare("DELETE FROM duet_trace_meta WHERE key='pending'").run()
      this.db.exec('RELEASE duet_trace_ack')
    }catch(error){this.db.exec('ROLLBACK TO duet_trace_ack; RELEASE duet_trace_ack');throw error}
  }
  bindTarget(target:string) {
    const previous=this.db.prepare("SELECT value FROM duet_trace_meta WHERE key='target'").get()
    if(previous && previous.value!==target)return false
    this.db.prepare("INSERT OR IGNORE INTO duet_trace_meta VALUES('target',?)").run(target)
    return true
  }
  close(){this.closed=true}
}
