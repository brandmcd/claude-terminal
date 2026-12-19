// The visible page and service worker share one queue. Acquire the lock before
// taking a snapshot, since another client may already be sending its first row.
export function withSendQueue<T>(run:()=>Promise<T>):Promise<T> {
  const locks=typeof navigator!=="undefined" && navigator.locks;
  return locks ? locks.request("ct-send-queue",run) : run();
}
export async function replaySend(body:object, tz?:string){
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),30000);
  try{
    const r=await fetch("/app/api/start",{
      method:"POST",headers:{"content-type":"application/json"},
      body:JSON.stringify({tz,...body,human:true}),signal:controller.signal,
    });
    if(r.status===408||r.status===429||r.status>=500)throw Error("Temporary send failure");
    const result=await r.json();
    if(r.ok && result?.id)return result;
    if(!r.ok && result?.error)return {error:result.error};
    throw Error("No send acknowledgement");
  }finally{clearTimeout(timer)}
}
