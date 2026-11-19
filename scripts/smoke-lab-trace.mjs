// Synthetic, loopback-only: never inspect an installed DSH profile.
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {mkdtempSync, readFileSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {join} from 'node:path'
import {syntheticWorkspaceTrace} from '../src/duet/lab-trace.ts'
import {AgentConnection,AGENT_PROTOCOL} from '../../dsh-duet/src/host/agent-connection.mjs'

const [keyPath,portArg]=process.argv.slice(2), port=Number(portArg)
assert(Number.isInteger(port)&&port>0&&port<=65535)
const dir=mkdtempSync('/tmp/duet-trace-fixture-')
process.env.DUET_SYNTHETIC_TRACE_WORKSPACE=dir
process.env.DUET_SYNTHETIC_TRACE_KEY_FILE=keyPath
const db=new DatabaseSync(join(dir,'synthetic.sqlite'))
for(const t of ['trigger','ticket','decision','outbox','duet_events'])db.exec('CREATE TABLE "'+t+'" (value TEXT)')
db.exec('CREATE TABLE duet_questions(id TEXT,ticket TEXT,text TEXT,answered INTEGER)')
let on
const ctx={on:(name,cb)=>{assert.equal(name,'session/event');on=cb;return ()=>{on=null}}}
const runtime={store:{db},machine:{localWorkspace:dir}}
const attach=()=>syntheticWorkspaceTrace(ctx,runtime,id=>['fixture-main','fixture-worker'].includes(id),port)
async function drained(){
  for(let n=0;n<80;n++){if(!db.prepare('SELECT 1 FROM lab_trace_q LIMIT 1').get())return;await new Promise(r=>setTimeout(r,100))}
  throw Error('trace not acknowledged')
}
let a=attach();assert(a)
const id=a.trace.id
const source={labTrace:a.trace,overview:()=>({}),subscribe:()=>()=>{},cursor:()=>0,events:()=>({events:[],cursor:0})}
const voice=new AgentConnection({open:async()=>source},()=>{})
await voice.prepare(dir)
voice.offer({session:{id:'fixture-voice',config:{agent_protocol:AGENT_PROTOCOL}}})
db.prepare('INSERT INTO ticket(value) VALUES(?)').run(JSON.stringify({id:'fixture-ticket',run:'fixture-run'}))
on({id:'fixture-main'},{type:'tool/call',seq:1,data:{name:'fixture.echo',input:'hello'}})
on({id:'unrelated'},{type:'user/message',data:'must_not_appear'})
await drained() // timer delivered before close
voice.close()
on({id:'fixture-worker'},{type:'tool/result',seq:2,data:{output:'合成'.repeat(6500)}})
a.close()
a=attach();assert.equal(a.trace.id,id)
await drained()
a.close()
// Retry the exact committed first part: must acknowledge again, without creating a copy.
const uri='http://127.0.0.1:'+port+'/agent-trace/'
const post=(op,bearer,value)=>fetch(uri+op,{method:'POST',redirect:'error',headers:{authorization:'Bearer '+bearer,'content-type':'application/json'},body:JSON.stringify({protocol:'duet_agent_trace_v1',stream:id,...value})})
assert.equal((await post('offer','invalid',{})).status,403)
const key=readFileSync(keyPath,'utf8').trim(),offer=await (await post('offer',key,{})).json()
const bytes=Buffer.from('{"kind":"test.probe"}'),sample={seq:6,part:0,parts:1,sha256:createHash('sha256').update(bytes).digest('hex'),data:bytes.toString('base64')}
assert.equal((await post('append',offer.ticket,{...sample,seq:7})).status,409)
for(let n=0;n<2;n++)assert.equal((await post('append',offer.ticket,sample)).status,200)
db.close()
console.log(JSON.stringify({stream:id,expected_events:6,expected_parts:8}))
