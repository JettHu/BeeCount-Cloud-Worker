import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
const dir=mkdtempSync(tmpdir()+'/bee-check-')
const port=String(22000+Math.floor(Math.random()*10000))
const base='http://127.0.0.1:'+port+'/api/v1'
const env={...process.env,DATA_DIR:dir,JWT_SECRET:crypto.randomUUID()+crypto.randomUUID(),TEST_LOOPBACK:'1',PORT:port}
function launch(){return Bun.spawn([process.execPath,'native/server.ts'],{env,stdout:'inherit',stderr:'inherit'})}
let p=launch()
async function ready(){
 for(let i=0;i<100;i++){
  if(p.exitCode!==null)throw Error('server exited')
  if(await fetch(base+'/version').then(r=>r.ok).catch(()=>false))return
  await Bun.sleep(50)
 }
 throw Error('server timeout')
}
try{
await ready()
async function call(url,auth?,data?){
 const h={'content-type':'application/json'}
 if(auth)Object.assign(h,{authorization:'Bearer '+auth.access_token,'x-device-id':auth.device_id})
 const res=await fetch(base+url,{method:data?'POST':'GET',headers:h,body:data?JSON.stringify(data):undefined})
 if(!res.ok)throw new Error(url+res.status+await res.text());return res.json()
}
const register=(email,client_type)=>call('/auth/register',null,{email,password:'FakeTest-123456',client_type,platform:client_type,device_name:client_type})
const a=await register('a@example.com','web'),b=await register('b@example.com','app')
await call('/write/ledgers',a,{ledger_id:'family',ledger_name:'Family',currency:'CNY'})
const invite=await call('/ledgers/family/invites',a,{expires_in_hours:24})
await call('/invites/'+invite.code+'/accept',b,{})
const phone=await call('/auth/login',null,{email:'a@example.com',password:'FakeTest-123456',client_type:'app',platform:'ios',device_name:'A'})
function push(who,n){return call('/sync/push',who,{device_id:who.device_id,changes:[{ledger_id:'family',entity_type:'transaction',entity_sync_id:'tx_'+n,action:'upsert',payload:{type:'expense',amount:n,happenedAt:'2026-12-08T12:00:00Z'},updated_at:'2026-12-08T12:00:01Z'}]})}

const ws=new WebSocket('ws://127.0.0.1:'+port+'/ws?token='+b.access_token)
const messages:any[]=[]
ws.onmessage=e=>messages.push(JSON.parse(e.data))
await new Promise((ok,fail)=>{ws.onopen=ok;ws.onerror=fail})
ws.send('ping')
await push(phone,80)
await Bun.sleep(120)
assert(messages.some(m=>m.type==='pong'))
assert(messages.some(m=>m.type==='sync_change'&&m.ledgerId==='family'))
await Promise.all([push(b,120),push(b,120)])
ws.close()
const form=new FormData()
form.append('ledger_id','family')
form.append('file',new File(['receipt'],'test.txt'))
const headers={authorization:'Bearer '+phone.access_token}
const upload=await fetch(base+'/attachments/upload',{method:'POST',headers,body:form})
assert.equal(upload.status,200)
const {file_id}=await upload.json()
p.kill();await p.exited
p=launch()
await ready()
assert.equal(await (await fetch(base+'/attachments/'+file_id,{headers})).text(),'receipt')
const outsider=await register('other@example.com','app')
assert([403,404].includes((await fetch(base+'/attachments/'+file_id,{headers:{authorization:'Bearer '+outsider.access_token}})).status))
for(const u of [phone,b]){
 const stats=await call('/ledgers/family/member-stats?scope=month&period=2026-12&tz_offset_minutes=480',u)
 assert.deepEqual(stats.items.map(x=>[x.expense_total,x.tx_count]).sort((a,b)=>a[0]-b[0]),[[80,1],[120,1]])
 const snap=await call('/sync/full?ledger_id=family',u)
 assert.equal(JSON.parse(snap.snapshot.payload.content).items.length,2)
}
console.log('PASS: two accounts, WS, duplicate push, reboot, attachment authorization and monthly totals')
}finally{p.kill();await p.exited;if(!process.env.KEEP_TEST_DIR)rmSync(dir,{recursive:true,force:true})}
