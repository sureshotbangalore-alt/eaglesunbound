import express from 'express';
import type {Database} from './database';
import type {Config} from './config';
import {createRouter,errors} from './core';
import {registerContent} from './content';
import {registerRequests} from './requests';
import {registerMFA} from './mfa';
import {registerFeedback} from './feedback';
import {registerMedia,type Storage} from './media';
import {readOnlyDatabase} from './write-guard';
import {readPublic} from './public-data';
export async function createAPI(db:Database,config:Config,storage?:Storage){
 const app=express();app.disable('x-powered-by');app.set('trust proxy',config.trustProxy);
 // Defence in depth: unless ALLOW_DB_WRITES=true the database itself refuses anything that is not a read.
 const data=config.writesAllowed?db:readOnlyDatabase(db);const api=createRouter(data,config);
 // Server-side page reads share one answer for a few seconds: a burst of page views (or the several reads one page makes)
 // costs one database read per path instead of one each. Any successful change through the API clears it at once.
 const cache=new Map<string,{at:number;value:Promise<unknown>}>();const CACHE_MS=5000;
 app.use((req,res,next)=>{if(!['GET','HEAD','OPTIONS'].includes(req.method))res.on('finish',()=>{if(res.statusCode<400)cache.clear()});next()});
 const cachedPublic=(path:string)=>{
  const hit=cache.get(path);if(hit&&Date.now()-hit.at<CACHE_MS)return hit.value;
  const value=readPublic(data,path);cache.set(path,{at:Date.now(),value});value.catch(()=>{if(cache.get(path)?.value===value)cache.delete(path)});return value;
 };
 // Each caller gets its own copy, so a page that sorts or changes what it received cannot change what the next page sees.
 const sharedPublic=async(path:string)=>structuredClone(await cachedPublic(path));registerContent(api);await registerRequests(api);registerFeedback(api);registerMFA(api);registerMedia(api,storage);app.use(api.router);app.use((_req,res)=>res.status(404).json({detail:'Not Found'}));app.use(errors);return {app,limiter:api.limiter,readPublic:sharedPublic};
}
