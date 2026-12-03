// Per-visitor limits for pages and API calls, so one visitor, bot or runaway browser tab cannot fill the app with work.
// Two checks per visitor address: how many of their requests are in progress at once, and how many they started this minute.
// Over either one, the answer is an immediate 429 with Retry-After. Static files (scripts, styles, images, video) are not
// counted: they are cheap, and one page view loads many of them. Login, booking and other forms keep their own stricter
// limits (core.ts Limiter). Memory stays bounded: entries are dropped when idle, and the table is swept when it grows.
import type {Request,Response,NextFunction} from 'express';

const STATIC=/^\/(?:_next\/static|_next\/image|assets|media|photos)\/|\.(?:js|css|map|png|jpe?g|webp|avif|gif|svg|ico|mp4|webm|woff2?|txt|xml)$/i;

export function visitorLimits(options:{perMinute:number;inFlight:number}){
 const minute=new Map<string,{start:number;count:number}>();const active=new Map<string,number>();
 let limited=0,lastLog=0;
 const refuse=(res:Response,seconds:number,reason:string)=>{
  limited++;const now=Date.now();
  // Counts only, at most every 10 s; never the visitor's address.
  if(now-lastLog>10000){console.warn(JSON.stringify({event:'rate_limited',count:limited,reason,visitors:minute.size}));limited=0;lastLog=now}
  res.status(429).set({'Retry-After':String(seconds),'Cache-Control':'no-store'}).json({detail:'Too many requests. Please wait a moment and try again.'});
 };
 return (req:Request,res:Response,next:NextFunction)=>{
  if(req.method==='OPTIONS'||STATIC.test(req.path)||req.path.startsWith('/health'))return next();
  const key=req.ip||req.socket.remoteAddress||'unknown';const now=Date.now();
  let window=minute.get(key);
  if(!window||now-window.start>=60000){
   if(minute.size>10000)for(const [k,v]of minute)if(now-v.start>=60000)minute.delete(k);
   window={start:now,count:0};minute.set(key,window);
  }
  if(window.count>=options.perMinute)return refuse(res,Math.max(1,Math.ceil((window.start+60000-now)/1000)),'per_minute');
  const running=active.get(key)||0;
  if(running>=options.inFlight)return refuse(res,2,'in_flight');
  window.count++;active.set(key,running+1);
  res.on('close',()=>{const left=(active.get(key)||1)-1;if(left>0)active.set(key,left);else active.delete(key)});
  next();
 };
}
