// Per-request diagnostics: a correlation ID, the route, duration, status, time spent waiting for the database and for external
// services, and what the request is waiting on right now. Kept in AsyncLocalStorage so database and storage code can report
// into the request that called them without passing anything around. Nothing here starts timers, workers or processes beyond
// one timeout per request, which is cleared when the response closes.
//
// REQUEST_LOG controls the log volume: "off", "slow" (default: only requests over 2 s, timeouts, aborts and 5xx) or "all".
import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';
import type {Request,Response,NextFunction} from 'express';

export type RequestStats={id:string;dbWaitMs:number;dbQueryMs:number;dbQueries:number;externalMs:number;awaiting:string};
const store=new AsyncLocalStorage<RequestStats>();
let active=0;
export const activeRequests=()=>active;

/** Records time spent in `kind` ("db_wait", "db_query" or "external") against the current request, if any. */
export function note(kind:'db_wait'|'db_query'|'external',ms:number){
 const stats=store.getStore();if(!stats)return;
 if(kind==='db_wait')stats.dbWaitMs+=ms;else if(kind==='db_query'){stats.dbQueryMs+=ms;stats.dbQueries++}else stats.externalMs+=ms;
}
/** Runs `work`, labelling the current request as waiting on `label` until it settles. */
export async function awaiting<T>(label:string,work:()=>Promise<T>):Promise<T>{
 const stats=store.getStore();const previous=stats?.awaiting;if(stats)stats.awaiting=label;
 try{return await work()}finally{if(stats)stats.awaiting=previous||''}
}

/**
 * Rejects with `code` after `ms` if `promise` has not settled. `onTimeout` runs when the limit is hit (for example to destroy a
 * stuck database connection); `onLate` receives a value that arrives after the limit, so it can still be released.
 */
export function withTimeout<T>(promise:Promise<T>,ms:number,code:string,onTimeout?:()=>void,onLate?:(value:T)=>void):Promise<T>{
 let timedOut=false;let timer:NodeJS.Timeout;
 const limit=new Promise<never>((_,reject)=>{timer=setTimeout(()=>{timedOut=true;onTimeout?.();reject(Object.assign(new Error(code),{code}))},ms)});
 promise.then(value=>{if(timedOut)onLate?.(value)},()=>{});
 return Promise.race([promise,limit]).finally(()=>clearTimeout(timer));
}

const level=()=>{const value=(process.env.REQUEST_LOG||'slow').trim().toLowerCase();return value==='all'||value==='off'?value:'slow'};
const SLOW_MS=2000;
const safeId=(value:string|undefined)=>value&&/^[A-Za-z0-9._-]{1,64}$/.test(value)?value:randomUUID();
// Paths only, never query strings (they can hold search terms or emails). Static assets are never logged unless slow.
const routeOf=(req:Request)=>req.originalUrl.split('?')[0].slice(0,120);

/**
 * Express middleware for every request (API and pages). If no response has started within `deadlineMs`, it answers 503 so no
 * request can stay open for minutes waiting on something internal. A response that is already streaming is left to the socket
 * inactivity timeout (server.timeout), so slow downloads of large media files are not cut off.
 */
export function requestGuard(options:{deadlineMs:number;longDeadlineMs:number;longPaths:string[];maxActive?:number;pool?:()=>Record<string,number>}){
 let shed=0,shedLogged=0;
 return (req:Request,res:Response,next:NextFunction)=>{
  // Load shedding: with too many requests already in progress, answer 503 at once instead of queueing more work behind them.
  // Queued requests are what made the host start extra app instances; a fast 503 keeps the app at one process.
  if(options.maxActive&&active>=options.maxActive){
   shed++;const now=Date.now();
   if(now-shedLogged>10000){console.error(JSON.stringify({event:'request_shed',count:shed,active,pool:options.pool?.()}));shed=0;shedLogged=now}
   res.status(503).set({'Retry-After':'5','Cache-Control':'no-store'}).json({detail:'The server is busy. Please try again in a few seconds.'});return;
  }
  const stats:RequestStats={id:safeId(req.get('x-request-id')),dbWaitMs:0,dbQueryMs:0,dbQueries:0,externalMs:0,awaiting:''};
  res.setHeader('X-Request-Id',stats.id);
  const started=performance.now();active++;
  const route=routeOf(req);let timedOut=false;
  const limit=options.longPaths.includes(req.path)?options.longDeadlineMs:options.deadlineMs;
  const timer=setTimeout(()=>{
   timedOut=true;
   console.error(JSON.stringify({event:'request_deadline',id:stats.id,method:req.method,route,ms:limit,awaiting:stats.awaiting||'handler',headers_sent:res.headersSent,active,pool:options.pool?.()}));
   if(!res.headersSent)res.status(503).set({'Retry-After':'5','Cache-Control':'no-store'}).json({detail:'The server took too long to respond. Please try again.',request_id:stats.id});
  },limit);
  res.on('close',()=>{
   clearTimeout(timer);active--;
   const ms=Math.round(performance.now()-started);const aborted=!res.writableFinished;const mode=level();
   if(mode==='off')return;
   if(mode==='slow'&&ms<SLOW_MS&&!timedOut&&!aborted&&res.statusCode<500)return;
   console.info(JSON.stringify({event:'request',id:stats.id,method:req.method,route,rsc:req.get('rsc')==='1'||undefined,prefetch:req.get('next-router-prefetch')==='1'||undefined,status:res.statusCode,ms,aborted:aborted||undefined,timed_out:timedOut||undefined,db_wait_ms:Math.round(stats.dbWaitMs),db_query_ms:Math.round(stats.dbQueryMs),db_queries:stats.dbQueries,external_ms:Math.round(stats.externalMs),awaiting:aborted||timedOut?stats.awaiting||'handler':undefined,active,pool:options.pool?.()}));
  });
  store.run(stats,next);
 };
}
