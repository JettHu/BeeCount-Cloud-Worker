import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {storage} from './storage';
import worker from '../src/index';
const dir=mkdtempSync(tmpdir()+'/bc-');
const {sql,DB,BUCKET}=storage(dir);
process.on('exit',()=>{sql.close();rmSync(dir,{recursive:true,force:true})});
export const env={DB,BUCKET,APP_VERSION:'test',ALLOW_REGISTRATION:'true',JWT_SECRET:crypto.randomUUID()} as any;
export const SELF={fetch:(u:string,i?:RequestInit)=>worker.fetch(new Request(u,i),env,{waitUntil(p:any){void p}} as any)};
