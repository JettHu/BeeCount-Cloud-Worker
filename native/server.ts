import worker from '../src/index';
import { createUser, jwtSecret, loadUser } from '../src/lib/auth';
import { verifyJwt } from '../src/lib/crypto';
import type { Env } from '../src/env';
import { storage } from './storage';
import { resolve, join } from 'node:path';
import type { ServerWebSocket } from 'bun';

const config=process.env;
const key=config.JWT_SECRET;
if (!key || key.length<40) throw Error('JWT_SECRET missing or too short');
const root=config.DATA_DIR||'.local';
const {sql,DB,BUCKET}=storage(root);
type Client={uid:string,expires:number};
const clients=new Map<string,Set<ServerWebSocket<Client>>>();
const SYNC_HUB={
  idFromName:(name:string)=>name.slice(2),
  get:(uid:string)=>({
    async fetch(url:string,init?:RequestInit){
      const group=clients.get(uid);
      let delivered=0;
      if (url.endsWith('/broadcast')&&group){
        for(const ws of group){
          if (Date.now()>=ws.data.expires) {ws.close(1008);continue;}
          if(ws.send(String(init?.body))>0) delivered++;
        }
      }
      return Response.json({delivered,online:group?.size??0});
    }
  })
};
const web=resolve(import.meta.dir,'../frontend/apps/web/dist');
const ASSETS={
  async fetch(req:Request){
    if(!['GET','HEAD'].includes(req.method))return new Response(null,{status:405});
    const path=resolve(web,'.'+new URL(req.url).pathname);
    if(!path.startsWith(web+'/')&&path!==web)return new Response(null,{status:404});
    const asset=Bun.file(path);
    const file=path!==web&&await asset.exists()?asset:Bun.file(join(web,'index.html'));
    if(!await file.exists())return new Response('Web UI unavailable',{status:404});
    return new Response(file,{headers:{'Cache-Control':'no-cache'}});
  }
};
const local=config.TEST_LOOPBACK==='1';
const env={DB,BUCKET,SYNC_HUB,ASSETS,JWT_SECRET:key,ALLOW_REGISTRATION:local?'true':'false',
  SYSTEM_BACKUP:true,
  async backupStatus(){
    const status=Bun.file('/var/lib/beecount-status/state.json');
    return {managed:true,...(await status.exists()?await status.json():{})};
  },APP_NAME:'BeeCount Cloud',APP_VERSION:'1.13.0-worker.0'} as unknown as Env;
if(process.argv.includes('--init-admin')){
  const [email,password]=(await Bun.stdin.text()).trim().split('\n');
  if(!email?.includes('@')||password?.length<16||!password)throw Error('Invalid admin input');
  if(sql.query('SELECT id FROM users LIMIT 1').get())throw Error('Database already initialized');
  await createUser(env,email,password,true);
  process.exit(0);
}
if(!local&&!sql.query('SELECT id FROM users WHERE is_admin=1 LIMIT 1').get()) throw Error('Initialize admin first');
const ctx={waitUntil(p:Promise<unknown>){p.catch(()=>console.error('Background job failed'))}} as ExecutionContext;
const tls=local?undefined:{key:Bun.file(config.TLS_KEY!),cert:Bun.file(config.TLS_CERT!)};
const server=Bun.serve<Client>({
  hostname:local?'127.0.0.1':'0.0.0.0',port:Number(config.PORT||8443),tls,
  maxRequestBodySize:16*1024*1024,idleTimeout:120,
  async fetch(req,server){
    const url=new URL(req.url);
    if(req.headers.get('origin') && req.headers.get('origin')!==url.origin) return new Response(null,{status:403});
    if(url.pathname==='/ws'){
      const token=await verifyJwt(url.searchParams.get('token')||'',jwtSecret(env)).catch(()=>null);
      if(token?.type!=='access'||!token.exp||!token.scopes?.some(s=>['app_write','web_write','ops_write'].includes(s))
          ||!(await loadUser(env,token.sub))?.is_enabled)return new Response(null,{status:401});
      if(server.upgrade(req,{data:{uid:token.sub,expires:token.exp*1000}}))return;
      return new Response(null,{status:426});
    }
    if(url.pathname==='/metrics'||url.pathname.startsWith('/api/v1/admin/debug/')) return new Response(null,{status:404});
    if(url.pathname.startsWith('/api/v1/admin/backup/')&&req.method!=='GET')
      return Response.json({detail:'Managed by the host backup timer'},{status:409});
    const ip=server.requestIP(req)?.address||'unknown';
    req.headers.set('cf-connecting-ip',ip);
    req.headers.set('x-forwarded-for',ip);
    const res=await worker.fetch(req,env,ctx);
    res.headers.set('X-Content-Type-Options','nosniff');
    if(url.pathname.startsWith('/api/v1/attachments/')||url.pathname.startsWith('/api/v1/profile/avatar/'))
      res.headers.set('Content-Security-Policy',"default-src 'none'; sandbox");
    res.headers.set('Link','<https://github.com/JettHu/BeeCount-Cloud-Worker/tree/feat/bun-sqlite-hk>; rel="source"');
    res.headers.set('Referrer-Policy','no-referrer');
    if(url.pathname.startsWith('/api/'))res.headers.set('Cache-Control','no-store');
    return res;
  },
  websocket:{
    idleTimeout:75,
    open(ws){
      const uid=ws.data.uid;
      if(!clients.has(uid))clients.set(uid,new Set());
      clients.get(uid)!.add(ws);
    },
    message(ws,msg){
      if(Date.now()>=ws.data.expires)return ws.close(1008);
      if(String(msg).includes('ping'))ws.send('{"type":"pong"}');
    },
    close(ws){
      const group=clients.get(ws.data.uid);
      group?.delete(ws);
      if(!group?.size) clients.delete(ws.data.uid);
    }
  },
  error(){return new Response('Internal error',{status:500})}
});
console.log('BeeCount listening',server.port);
setInterval(async()=>{
  for(const [id,group] of clients){
    const active=(await loadUser(env,id))?.is_enabled;
    for(const ws of group)if(!active||ws.data.expires<=Date.now())ws.close(1008);
  }
},30000);

let running=false,lastClean='';
async function tick(){
  if(running)return;
  running=true;
  try{
    const tasks:Promise<unknown>[]=[];
    const now=new Date();
    const day=now.toISOString().slice(0,10);
    if(now.getUTCHours()===19&&now.getUTCMinutes()<5&&lastClean===day)return;
    await worker.scheduled({scheduledTime:Date.now()} as ScheduledController,env,
      {waitUntil:(p:Promise<unknown>)=>tasks.push(p)} as unknown as ExecutionContext);
    await Promise.all(tasks);
    if(now.getUTCHours()===19&&now.getUTCMinutes()<5)lastClean=day;
  }catch{console.error('Scheduler failed')}finally{running=false}
}
void tick();
setInterval(tick,300000);
