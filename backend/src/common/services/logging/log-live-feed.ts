import type { LiveBatch } from './log-admin-query';
export interface LiveFeed { initial:LiveBatch; read(after:number|null):Promise<LiveBatch> }
/** A minimal structural response interface also permits deterministic backpressure tests. */
export interface LiveOutput {
  write(chunk:string):boolean; end():unknown; destroy():unknown; destroyed:boolean; writableEnded:boolean;
  once(event:'close',callback:()=>void):unknown; removeListener(event:'close',callback:()=>void):unknown;
}
export async function serveLiveFeed(out:LiveOutput,feed:LiveFeed,options={intervalMs:1000,maxDurationMs:300000}):Promise<void>{
 let closed=false, timer:ReturnType<typeof setTimeout>|undefined, wake:(()=>void)|undefined;
 const close=()=>{closed=true;if(timer)clearTimeout(timer);wake?.();};
 out.once('close',close);
 const send=(kind:string,data:unknown)=>{
   if(closed||out.destroyed||out.writableEnded)return false;
   // Never buffer further writes when the client is slow.
   if(!out.write(`event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`)){close();out.destroy();return false;}
   return true;
 };
 const deadline=Date.now()+options.maxDurationMs;
 try{
   let cursor=feed.initial.cursor;
   if(!send('ready',{mode:'indexed-best-effort',resume:false}))return;
   while(!closed&&Date.now()<deadline){
     await new Promise<void>(resolve=>{wake=resolve;timer=setTimeout(resolve,options.intervalMs);});wake=undefined;
     if(closed||out.destroyed||out.writableEnded)break;
     const batch=await feed.read(cursor);if(closed)break;
     if(batch.gap){send('gap',{reason:'index_cursor_gap',action:'refresh_search'});return;}
     for(const event of batch.events)if(!send('log',event))return;
     cursor=batch.cursor;
     if(!batch.events.length&&!send('heartbeat',{at:new Date().toISOString()}))return;
   }
   if(!closed)send('end',{reason:'stream_window_ended',action:'refresh_search'});
 }catch{if(!closed)send('gap',{reason:'index_unavailable',action:'refresh_search'});}
 finally{close();out.removeListener('close',close);if(!out.destroyed&&!out.writableEnded)out.end();}
}
