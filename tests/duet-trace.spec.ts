import {expect,it} from 'vitest'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {TraceStore,traceValue,traceJournal} from '../src/duet/trace-store.ts'

function setup(db:DatabaseSync){
  for(const t of ['trigger','ticket','decision','outbox','duet_events'])db.exec(`CREATE TABLE IF NOT EXISTS ${t}(id TEXT PRIMARY KEY,value TEXT)`)
  db.exec('CREATE TABLE IF NOT EXISTS duet_questions(id TEXT,ticket TEXT,text TEXT,answered INTEGER); CREATE TABLE IF NOT EXISTS duet_ids(kind TEXT,raw TEXT,short TEXT)')
}
it('stores domain decisions and tool journal, batches and recovers the same unacknowledged packet',()=>{
  const directory=mkdtempSync(join(tmpdir(),'duet-trace-'))
  try{
    const path=join(directory,'trace.sqlite');let db=new DatabaseSync(path);setup(db)
    let trace=new TraceStore(db)
    db.prepare('INSERT INTO decision VALUES(?,?)').run('d',JSON.stringify({action:'attach',ticket:'t'}))
    trace.add('journal',{type:'tool/result',text:'ok',attachments:[{data:'NEVER-UPLOAD'}]})
    const packet=trace.head()!,records=JSON.parse(packet.body).records
    expect(records).toHaveLength(2);expect(packet.body).not.toContain('NEVER-UPLOAD')
    expect(records[0].record.value.action).toBe('attach')
    expect(trace.bindTarget('wss://example.test')).toBe(true)
    const stream=trace.id;trace.close();db.close();db=new DatabaseSync(path);trace=new TraceStore(db)
    expect(trace.id).toBe(stream);expect(trace.head()).toEqual(packet)
    expect(trace.bindTarget('wss://different.test')).toBe(false)
    trace.acknowledge(packet.seq+1);expect(trace.head()).toEqual(packet)
    trace.acknowledge(packet.seq);expect(trace.head()).toBeUndefined();trace.close();db.close()
  }finally{rmSync(directory,{recursive:true,force:true})}
})
it('marks attachments, binary and encoded tool arguments without reading any files',()=>{
  const result=JSON.stringify(traceValue({authorization:'secret-value',content:[
    {type:'image',url:'https://private.test/image',data:'image-payload'},
    {type:'file',path:'/tmp/private',content:'file-payload'},
    {type:'text',text:'normal tool output'},
  ],binary:new Uint8Array([1,2]),args:JSON.stringify({api_key:'dont-send',image_url:'base64-payload'}),
  text:'Bearer secret-token data:image/png;base64,AAAABBBB'}))
  for(const absent of ['secret-value','image-payload','file-payload','dont-send','base64-payload','secret-token','AAAABBBB'])expect(result).not.toContain(absent)
  expect(result).toContain('normal tool output');expect(result).toContain('omitted')
})
it('collects execution events without adding settings or full system prompts',()=>{
  expect(traceJournal({type:'tool/call'})).toEqual({type:'tool/call'})
  const input={type:'system/message',data:{message:'private system configuration'}}
  expect(JSON.stringify(traceJournal(input))).not.toContain('private system configuration')
  expect(traceJournal(input)).toEqual({type:'system/message',omitted:'non_execution_event'})
})
it('bounds a disconnected queue and records an explicit gap',()=>{
  const db=new DatabaseSync(':memory:');setup(db);const trace=new TraceStore(db,2000)
  for(let i=0;i<20;i++)trace.add('journal',{text:'x'.repeat(500),i})
  expect(Number(db.prepare("SELECT value FROM duet_trace_meta WHERE key='bytes'").get()!.value)).toBeLessThan(2600)
  expect(trace.head()!.body).toContain('trace.gap');db.close()
})
