import {randomUUID} from 'node:crypto';
import mysql,{type Pool,type PoolConnection} from 'mysql2/promise';
import schema from './schema.json';
import type {Config} from './config';
import {assertSafeDatabaseTarget} from './env';
import {awaiting,note,withTimeout} from './diagnostics';
export type Row=Record<string,any>;
export interface Database {query(sql:string,values?:unknown[]):Promise<Row[]>;execute(sql:string,values?:unknown[]):Promise<void>;transaction<T>(work:(db:Database)=>Promise<T>):Promise<T>;close():Promise<void>;readonly locking:boolean}
// Hard limits, so a request can never wait on the database indefinitely:
// - at most POOL_SIZE connections; at most QUEUE_LIMIT callers waiting for one, each for at most ACQUIRE_TIMEOUT_MS;
// - every statement is cut off after QUERY_TIMEOUT_MS (the connection is then destroyed, never reused);
// - InnoDB row-lock waits give up after LOCK_WAIT_SECONDS instead of the server default of 50 s.
export const DB_LIMITS={POOL_SIZE:5,QUEUE_LIMIT:50,ACQUIRE_TIMEOUT_MS:10000,QUERY_TIMEOUT_MS:15000,LOCK_WAIT_SECONDS:10};
const poolState={active:0,waiting:0};
/** Connections currently checked out, callers waiting for one, and the pool size (for diagnostics). */
export const poolStats=()=>({active:poolState.active,waiting:poolState.waiting,limit:DB_LIMITS.POOL_SIZE});
type Lease={connection:PoolConnection;broken:boolean};
export class MySQLDatabase implements Database {
 readonly locking=true;
 constructor(private pool:Pool,private lease?:Lease){}
 static create(config:Config){
  assertSafeDatabaseTarget(config);
  const pool=mysql.createPool({...config.db,connectionLimit:DB_LIMITS.POOL_SIZE,maxIdle:DB_LIMITS.POOL_SIZE,idleTimeout:60000,waitForConnections:true,queueLimit:DB_LIMITS.QUEUE_LIMIT,timezone:'Z',dateStrings:true,multipleStatements:false,connectTimeout:10000,enableKeepAlive:true,keepAliveInitialDelay:10000});
  // Runs before the new connection is handed out (commands on one connection run in order).
  pool.on('connection',(c:any)=>c.query(`SET SESSION innodb_lock_wait_timeout=${DB_LIMITS.LOCK_WAIT_SECONDS}`,()=>{}));
  return new MySQLDatabase(pool);
 }
 /** Checks a connection out of the pool, waiting at most ACQUIRE_TIMEOUT_MS. A connection that arrives later is released at once. */
 private async acquire():Promise<Lease>{
  const started=performance.now();poolState.waiting++;
  try{
   const connection=await awaiting('db:acquire',()=>withTimeout(this.pool.getConnection(),DB_LIMITS.ACQUIRE_TIMEOUT_MS,'DB_ACQUIRE_TIMEOUT',undefined,late=>late.release()));
   poolState.active++;return {connection,broken:false};
  }finally{poolState.waiting--;note('db_wait',performance.now()-started)}
 }
 /** Returns the connection to the pool exactly once; a connection that timed out or failed is destroyed instead of reused. */
 private static release(lease:Lease){poolState.active--;if(lease.broken)lease.connection.destroy();lease.connection.release()}
 private static async run(lease:Lease,sql:string,values:unknown[],plain=false){
  const started=performance.now();
  try{return await awaiting('db:query',()=>withTimeout(plain?lease.connection.query(sql):lease.connection.execute(sql,values as any[]),DB_LIMITS.QUERY_TIMEOUT_MS,'DB_QUERY_TIMEOUT',()=>{lease.broken=true}))}
  catch(error:any){if(error?.fatal)lease.broken=true;throw error}
  finally{note('db_query',performance.now()-started)}
 }
 private async withConnection<T>(work:(lease:Lease)=>Promise<T>):Promise<T>{
  if(this.lease)return work(this.lease);
  const lease=await this.acquire();try{return await work(lease)}finally{MySQLDatabase.release(lease)}
 }
 async query(sql:string,values:unknown[]=[]){return this.withConnection(async lease=>(await MySQLDatabase.run(lease,sql,values))[0] as Row[])}
 async execute(sql:string,values:unknown[]=[]){await this.withConnection(lease=>MySQLDatabase.run(lease,sql,values))}
 async transaction<T>(work:(db:Database)=>Promise<T>):Promise<T>{
  if(this.lease)return work(this);
  return this.withConnection(async lease=>{
   await MySQLDatabase.run(lease,'START TRANSACTION',[],true);
   try{const result=await work(new MySQLDatabase(this.pool,lease));await MySQLDatabase.run(lease,'COMMIT',[],true);return result}
   catch(error){
    // If the rollback itself fails or times out, the connection is destroyed (never returned with an open transaction).
    if(!lease.broken)await MySQLDatabase.run(lease,'ROLLBACK',[],true).catch(()=>{lease.broken=true});
    throw error;
   }
  });
 }
 async close(){if(!this.lease)await this.pool.end()}
}
export const tables=schema as Record<string,{columns:{name:string;type:string;nullable:boolean}[];primary:string[]}>;
export function table(name:string){if(!tables[name])throw Error('Unknown internal table');return '`'+name+'`'}
export function decode(name:string,row:Row):Row{
 const result={...row};for(const c of tables[name].columns){let value=result[c.name];if(value==null)continue;if(c.type==='JSON'&&typeof value==='string')value=JSON.parse(value);if(c.type==='BOOLEAN')value=!!Number(value);if(c.type==='DATETIME')value=String(value).replace(' ','T');result[c.name]=value;}return result;
}
export async function rows(db:Database,name:string,where='',values:unknown[]=[],suffix=''){return(await db.query(`SELECT * FROM ${table(name)}${where?' WHERE '+where:''}${suffix?' '+suffix:''}`,values)).map(row=>decode(name,row))}
export async function one(db:Database,name:string,where:string,values:unknown[]=[],lock=false){return(await rows(db,name,where,values,'LIMIT 1'+(lock&&db.locking?' FOR UPDATE':'')))[0]}
export const now=()=>new Date().toISOString().replace('T',' ').replace('Z','');
const defaults:Record<string,Row>={admin_users:{role:'admin',active:true},programmes:{},activities:{},clients:{},gallery_albums:{},packages:{programme_id:null},bookings:{preferred_time:'',organisation:'',message:'',status:'Pending',internal_notes:'',details:{}},enquiries:{status:'New',internal_notes:'',details:{}},booking_status_history:{actor_id:null},availability:{enabled:true},blocked_dates:{reason:''},media_assets:{category:'general',album_id:null},testimonials:{approved:false},visitor_feedback:{organisation:'',publish_consent:false,status:'Pending',display_name:'',admin_notes:'',approved_at:null},faqs:{published:false,page:'/faqs',display_order:0}};
const contentTables=new Set(['programmes','activities','clients','gallery_albums','packages']);
function bind(name:string,key:string,value:any){const c=tables[name].columns.find(x=>x.name===key);if(!c)throw Error('Unknown internal column');return c.type==='JSON'?JSON.stringify(value):typeof value==='boolean'?Number(value):value}
export async function insert(db:Database,name:string,input:Row){const stamp=now();const row:Row={...(contentTables.has(name)?{description:'',image:'',published:false,display_order:0,details:{}}:{}),...(defaults[name]||{}),...(tables[name].columns.some(c=>c.name==='id')?{id:randomUUID(),created_at:stamp,updated_at:stamp}:{}),...input};const keys=Object.keys(row);await db.execute(`INSERT INTO ${table(name)} (${keys.map(k=>'`'+k+'`').join(',')}) VALUES (${keys.map(()=>'?').join(',')})`,keys.map(k=>bind(name,k,row[k])));return decode(name,row)}
export async function update(db:Database,name:string,id:string,values:Row){const row:Row={...values,updated_at:now()};const keys=Object.keys(row);await db.execute(`UPDATE ${table(name)} SET ${keys.map(k=>'`'+k+'`=?').join(',')} WHERE id=?`,[...keys.map(k=>bind(name,k,row[k])),id]);return one(db,name,'id=?',[id])}
export async function remove(db:Database,name:string,id:string){await db.execute(`DELETE FROM ${table(name)} WHERE id=?`,[id])}
export async function audit(db:Database,user:Row,action:string){await insert(db,'audit_logs',{actor_id:user.id,action})}
