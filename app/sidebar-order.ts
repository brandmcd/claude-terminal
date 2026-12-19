// Display order is independent of mtime, which also changes on model settings,
// transcript maintenance and completion. Leave mtime intact for unread dots.
export function rankChats<T extends {sessionId:string;mtime:number}>(rows:T[],ranks:Map<string,number>){
  return rows.map(row=>({...row,rank:ranks.get(row.sessionId)??row.mtime}))
    .sort((a,b)=>b.rank-a.rank||a.sessionId.localeCompare(b.sessionId));
}
export function readRanks():Map<string,number>{
  try{return new Map(JSON.parse(localStorage.getItem("ct-chat-order-v1")||"[]"))}catch{return new Map()}
}
export function saveRanks(ranks:Map<string,number>){
  try{localStorage.setItem("ct-chat-order-v1",JSON.stringify([...ranks].sort((a,b)=>b[1]-a[1]).slice(0,2500)))}catch{}
}
