// Every request ends: database calls are time-limited, connections always return to the pool, and the request deadline answers
// 503 instead of leaving a request open. Uses a fake mysql2 pool (no network) and the in-memory fixture database.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import type {AddressInfo} from 'node:net';
import {createServer} from 'node:http';
import express from 'express';
import {MySQLDatabase,DB_LIMITS,poolStats} from '../src/database';
import {requestGuard,activeRequests} from '../src/diagnostics';
import {visitorLimits} from '../src/rate-limit';
import {setup,HEADERS} from './helpers';

/** A stand-in for a mysql2 promise pool: `size` connections, a FIFO queue, and per-statement behaviour. */
function fakePool(size:number,behave:(sql:string)=>'ok'|'hang'|'fail'){
 let free=size;const queue:((c:any)=>void)[]=[];const log={released:0,destroyed:0,statements:[] as string[]};
 const connection=()=>{
  let destroyed=false;
  const run=(sql:string)=>{log.statements.push(sql);const mode=destroyed?'fail':behave(sql);return mode==='ok'?Promise.resolve([[{c:1}],[]]):mode==='fail'?Promise.reject(Object.assign(new Error('x'),{code:'ER_TEST'})):new Promise(()=>{})};
  return {execute:run,query:run,destroy(){destroyed=true;log.destroyed++},release(){log.released++;const next=queue.shift();if(next)next(connection());else free++}};
 };
 const pool={getConnection:()=>new Promise(resolve=>{if(free>0){free--;resolve(connection())}else queue.push(resolve)}),end:async()=>{}};
 return {pool:pool as any,log};
}

test('queries borrow and return a connection; failures still return it',async()=>{
 const {pool,log}=fakePool(2,sql=>sql.includes('bad')?'fail':'ok');const db=new MySQLDatabase(pool);
 assert.deepEqual(await db.query('SELECT 1'),[{c:1}]);
 await assert.rejects(db.query('SELECT bad'));
 await assert.rejects(db.transaction(async tx=>{await tx.query('SELECT 1');await tx.query('SELECT bad')}));
 assert.ok(log.statements.includes('ROLLBACK'));
 assert.equal(log.released,3);assert.equal(log.destroyed,0);assert.equal(poolStats().active,0);
});

test('a statement that never returns is cut off and its connection destroyed, not reused',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const {pool,log}=fakePool(1,sql=>sql.includes('SLEEP')?'hang':'ok');const db=new MySQLDatabase(pool);
 const pending=assert.rejects(db.query('SELECT SLEEP(999)'),{code:'DB_QUERY_TIMEOUT'});
 await new Promise(r=>setImmediate(r));t.mock.timers.tick(DB_LIMITS.QUERY_TIMEOUT_MS);await pending;
 assert.equal(log.destroyed,1);assert.equal(log.released,1);assert.equal(poolStats().active,0);
});

test('a transaction whose rollback hangs is destroyed rather than returned with an open transaction',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const {pool,log}=fakePool(1,sql=>sql==='ROLLBACK'?'hang':sql.includes('bad')?'fail':'ok');const db=new MySQLDatabase(pool);
 const pending=assert.rejects(db.transaction(tx=>tx.query('SELECT bad')),{code:'ER_TEST'});
 for(let i=0;i<5;i++)await new Promise(r=>setImmediate(r));
 t.mock.timers.tick(DB_LIMITS.QUERY_TIMEOUT_MS);await pending;
 assert.equal(log.destroyed,1);assert.equal(log.released,1);assert.equal(poolStats().active,0);
});

test('waiting for a connection is time-limited; one that arrives late goes straight back to the pool',async t=>{
 t.mock.timers.enable({apis:['setTimeout']});
 const {pool,log}=fakePool(1,sql=>sql.includes('SLEEP')?'hang':'ok');const db=new MySQLDatabase(pool);
 const holder=db.query('SELECT SLEEP(999)').catch(e=>e);await new Promise(r=>setImmediate(r));
 const waiter=assert.rejects(db.query('SELECT 1'),{code:'DB_ACQUIRE_TIMEOUT'});await new Promise(r=>setImmediate(r));
 assert.equal(poolStats().waiting,1);
 t.mock.timers.tick(DB_LIMITS.ACQUIRE_TIMEOUT_MS);await waiter;
 t.mock.timers.tick(DB_LIMITS.QUERY_TIMEOUT_MS);assert.equal((await holder).code,'DB_QUERY_TIMEOUT');
 for(let i=0;i<5;i++)await new Promise(r=>setImmediate(r));
 // holder destroyed + released; the late connection handed to the timed-out waiter is released too.
 assert.equal(log.released,2);assert.equal(poolStats().active,0);assert.equal(poolStats().waiting,0);
});

test('the request deadline answers 503 with a request id and never sends a second response',async()=>{
 const app=express();app.use(requestGuard({deadlineMs:150,longDeadlineMs:1000,longPaths:[]}));
 app.get('/stuck',async(_req,res)=>{await new Promise(r=>setTimeout(r,400));if(!res.headersSent)res.json({late:true})});
 app.get('/fast',(_req,res)=>{res.json({ok:true})});
 const server=createServer(app).listen(0);const base=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;
 try{
  const started=Date.now();const stuck=await fetch(base+'/stuck');
  assert.equal(stuck.status,503);assert.ok(Date.now()-started<400);assert.ok(stuck.headers.get('x-request-id'));
  const fast=await fetch(base+'/fast',{headers:{'X-Request-Id':'trace-123'}});
  assert.equal(fast.status,200);assert.equal(fast.headers.get('x-request-id'),'trace-123');
  await new Promise(r=>setTimeout(r,400));assert.equal(activeRequests(),0);
 }finally{server.closeAllConnections();server.close()}
});

test('load: 300 admin and public requests, 30 at a time, all complete, none left open',async()=>{
 const env=await setup();
 const app=express();app.use(requestGuard({deadlineMs:30000,longDeadlineMs:150000,longPaths:[]}));app.use(env.app);
 const server=createServer(app).listen(0);const base=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;
 try{
  const login=await fetch(base+'/admin/login',{method:'POST',headers:{...HEADERS,'Content-Type':'application/json'},body:JSON.stringify({email:'admin@example.com',password:(await import('./fixtures.json')).default.password})});
  assert.equal(login.status,200);const cookie=(login.headers.get('set-cookie')||'').split(';')[0];
  const paths=['/admin/me','/admin/overview','/admin/records/bookings','/admin/records/programmes','/admin/content','/admin/settings','/admin/media','/admin/seo','/admin/faqs','/admin/feedback','/public/home','/public/settings','/public/programmes','/admin/me'];
  const started=Date.now();
  // 30 workers, like a reverse proxy's connection pool: 30 requests always in flight, 300 in total.
  const results:(number|string)[]=[];let next=0;
  await Promise.all(Array.from({length:30},async()=>{while(next<300){const i=next++;results.push(await fetch(base+paths[i%paths.length],{headers:{Cookie:cookie}}).then(async r=>{await r.arrayBuffer();return r.status},e=>String(e?.cause?.code||e)))}}));
  const elapsed=Date.now()-started;
  assert.deepEqual([...new Set(results)],[200],'every request succeeds');
  assert.ok(elapsed<15000,`completed in ${elapsed} ms`);
  // Wrong password under load: every attempt is answered (401, then 429 from the rate limiter), none hangs.
  const bad=await Promise.all(Array.from({length:20},()=>fetch(base+'/admin/login',{method:'POST',headers:{...HEADERS,'Content-Type':'application/json'},body:JSON.stringify({email:'admin@example.com',password:'wrong'})}).then(r=>r.status)));
  assert.ok(bad.every(s=>s===401||s===429));
  await new Promise(r=>setTimeout(r,50));assert.equal(activeRequests(),0,'no request left open');
  console.info(JSON.stringify({event:'load_test',requests:300,elapsed_ms:elapsed,login_attempts:bad.length}));
 }finally{server.closeAllConnections();server.close();await env.close()}
});

test('load shedding: past maxActive in-flight requests, new ones get an immediate 503 instead of queueing',async()=>{
 const app=express();app.use(requestGuard({deadlineMs:5000,longDeadlineMs:5000,longPaths:[],maxActive:2}));
 let release!:()=>void;const gate=new Promise<void>(r=>{release=r});
 app.get('/slow',async(_req,res)=>{await gate;res.json({ok:true})});
 const server=createServer(app).listen(0);const base=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;
 try{
  const held=[fetch(base+'/slow'),fetch(base+'/slow')];
  while(activeRequests()<2)await new Promise(r=>setTimeout(r,5));
  const started=Date.now();const extra=await fetch(base+'/slow');
  assert.equal(extra.status,503);assert.equal(extra.headers.get('retry-after'),'5');assert.ok(Date.now()-started<1000);
  release();assert.deepEqual((await Promise.all(held)).map(r=>r.status),[200,200]);
  await new Promise(r=>setTimeout(r,50));assert.equal(activeRequests(),0);
 }finally{server.closeAllConnections();server.close()}
});

test('password hashes use one thread; older multi-thread hashes are flagged for upgrade at sign-in',async()=>{
 const argon2=await import('argon2');const {passwordHash,passwordNeedsRehash,passwordVerify}=await import('../src/crypto');
 const current=await passwordHash('correct horse');assert.match(current,/,p=1\$/);assert.equal(passwordNeedsRehash(current),false);
 const older=await argon2.hash('correct horse',{type:argon2.argon2id,memoryCost:65536,timeCost:3,parallelism:4});
 assert.equal(passwordNeedsRehash(older),true);assert.equal(await passwordVerify(older,'correct horse'),true);
});

test('server-side public reads share one database read for a few seconds, and any saved change clears it',async()=>{
 const env=await setup();
 try{
  const {one,update}=await import('../src/database');
  const first=await env.readPublic('/public/settings') as Record<string,unknown>;
  first.phone='changed by a page';  // a caller changing its copy must not affect the next caller
  assert.notEqual((await env.readPublic('/public/settings') as Record<string,unknown>).phone,'changed by a page');
  const row=(await one(env.db,'site_settings','`key`=?',['contact']))!;
  await update(env.db,'site_settings',row.id,{value:{...row.value,phone:'+91 00000 00000'}});
  assert.notEqual((await env.readPublic('/public/settings') as Record<string,unknown>).phone,'+91 00000 00000','still the cached answer');
  const login=await fetch(env.base+'/admin/login',{method:'POST',headers:{...HEADERS,'Content-Type':'application/json'},body:JSON.stringify({email:'admin@example.com',password:(await import('./fixtures.json')).default.password})});
  assert.equal(login.status,200);
  assert.equal((await env.readPublic('/public/settings') as Record<string,unknown>).phone,'+91 00000 00000','a successful change clears the cache');
 }finally{await env.close()}
});

test('per-visitor limits: too many requests a minute or at once get 429; static files are never counted',async()=>{
 const app=express();app.use(visitorLimits({perMinute:5,inFlight:2}));
 let release!:()=>void;const gate=new Promise<void>(r=>{release=r});
 app.get('/slow',async(_req,res)=>{await gate;res.json({ok:true})});
 app.get('/page',(_req,res)=>{res.json({ok:true})});
 app.get('/_next/static/app.js',(_req,res)=>{res.type('js').send('')});
 const server=createServer(app).listen(0);const base=`http://127.0.0.1:${(server.address() as AddressInfo).port}`;
 try{
  const held=[fetch(base+'/slow'),fetch(base+'/slow')];await new Promise(r=>setTimeout(r,100));
  const third=await fetch(base+'/slow');assert.equal(third.status,429,'a third request at once is refused');assert.ok(third.headers.get('retry-after'));
  release();assert.deepEqual((await Promise.all(held)).map(r=>r.status),[200,200]);
  // 2 counted so far this minute (the refused one is not): 3 more pass, the next is refused
  const statuses=[];for(let i=0;i<4;i++)statuses.push((await fetch(base+'/page')).status);
  assert.deepEqual(statuses,[200,200,200,429]);
  for(let i=0;i<20;i++)assert.equal((await fetch(base+'/_next/static/app.js')).status,200,'static files are not limited');
 }finally{server.closeAllConnections();server.close()}
});
