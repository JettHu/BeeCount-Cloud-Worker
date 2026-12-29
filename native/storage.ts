import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const hash = (data: Uint8Array | string) => createHash('sha256').update(data).digest('hex');

export function storage(root: string) {
  const dir = join(root, 'objects');
  mkdirSync(dir, {recursive:true, mode:0o700});
  const sql = new Database(join(root,'ledger.sqlite'), {create:true});
  sql.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS local_migrations(name TEXT PRIMARY KEY, digest TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS local_objects(key TEXT PRIMARY KEY, digest TEXT NOT NULL, metadata TEXT NOT NULL, uploaded TEXT NOT NULL);`);
  const migrations = join(import.meta.dir,'../migrations');
  for (const file of readdirSync(migrations).filter(f=>f.endsWith('.sql')).sort()) {
    const source = readFileSync(join(migrations,file),'utf8');
    sql.transaction(()=>{
      const row = sql.query('SELECT digest FROM local_migrations WHERE name=?').get(file) as {digest:string}|null;
      if (row && row.digest !== hash(source)) throw Error('Changed migration: '+file);
      if (row) return;
      sql.exec(source);
      sql.run('INSERT INTO local_migrations VALUES(?,?)',[file,hash(source)]);
    }).immediate();
  }

  class Statement {
    constructor(readonly query:string, readonly args:any[]=[]){}
    bind(...args:any[]){ return new Statement(this.query,args.map(x=>typeof x==='boolean'?Number(x):x??null)); }
    first(key?:string){
      const row:any=sql.query(this.query).get(...this.args);
      return key ? row?.[key]??null : row;
    }
    all(){ return {success:true,results:sql.query(this.query).all(...this.args),meta:{}}; }
    run(){
      if (/^\s*SELECT\b/i.test(this.query)) return this.all();
      const r=sql.query(this.query).run(...this.args);
      return {success:true,results:[],meta:{changes:r.changes,last_row_id:r.lastInsertRowid}};
    }
  }
  const DB = {
    prepare:(q:string)=>new Statement(q),
    batch:sql.transaction((list:Statement[])=>list.map(s=>s.run())),
    exec:(q:string)=>sql.exec(q),
  };

  // Immutable content keeps snapshots consistent even when the original key changes.
  function object(row:any){
    const file=Bun.file(join(dir,row.digest));
    const meta=JSON.parse(row.metadata);
    return {...meta,key:row.key,uploaded:new Date(row.uploaded),size:file.size,httpEtag:'"'+row.digest+'"',
      writeHttpMetadata(h:Headers){ h.set('content-type',meta.httpMetadata?.contentType||'application/octet-stream'); },
      get body(){return file.stream()},text:()=>file.text()};
  }
  const BUCKET = {
    async put(key:string,value:any,metadata={}){
      const bytes=new Uint8Array(await new Response(value).arrayBuffer());
      const digest=hash(bytes),target=join(dir,digest);
      if(!existsSync(target)){
        const tmp=join(dir,crypto.randomUUID()+'.tmp');
        await Bun.write(tmp,bytes);
        renameSync(tmp,target);
      }
      sql.run('INSERT OR REPLACE INTO local_objects VALUES(?,?,?,?)',[key,digest,JSON.stringify(metadata),new Date().toISOString()]);
    },
    async get(key:string){
      const row=sql.query('SELECT * FROM local_objects WHERE key=?').get(key);
      return row?object(row):null;
    },
    async list({prefix='',limit=1000}={}){
      return {objects:sql.query('SELECT * FROM local_objects WHERE instr(key,?)=1 ORDER BY uploaded DESC LIMIT ?').all(prefix,limit).map(object)};
    },
    async delete(key:string){sql.run('DELETE FROM local_objects WHERE key=?',[key]);},
  };
  return {DB,BUCKET,sql};
}
