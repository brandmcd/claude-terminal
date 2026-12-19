import {test, expect} from "bun:test";
import {rankChats} from "../app/sidebar-order";
import {localPath,localMarkdown} from "../app/file-links";
import {belongs} from "../app/projects";
test("background changes preserve order and unread timestamps",()=>{
  const rows=[{sessionId:"old",mtime:11},{sessionId:"new",mtime:10}];
  const ranks=new Map([["old",1],["new",10]]);
  const result=rankChats(rows,ranks);
  expect(result.map(r=>r.sessionId)).toEqual(["new","old"]);
  expect(result[1].mtime).toBe(11);
  ranks.set("old",12);
  expect(rankChats(rows,ranks)[0].sessionId).toBe("old");
});
test("assigned chats keep the real session folder",()=>{
  const row={sessionId:"test",cwd:"/original"};
  expect(belongs(row,"/original",{})).toBe(true);
  expect(belongs(row,"/other",{test:"/other"})).toBe(true);
  expect(belongs(row,"/original",{test:"/other"})).toBe(false);
  expect(belongs(row,"",{test:"/other"})).toBe(true);
  expect(row.cwd).toBe("/original");
});
test("paths preserve page links and literal percent signs",()=>{
  expect(localPath("file:///home/user/My%20Report.pdf#page=5")).toBe("/home/user/My Report.pdf#page=5");
  expect(localPath("sandbox:/mnt/data/My%20Report.pdf")).toBe("~/work/My Report.pdf");
  expect(localPath("a&amp;b.py:2:4")).toBe("a&b.py");
  expect(localPath("100%.pdf")).toBe("100%.pdf");
  expect(localMarkdown("[Open](~/work/Project Notes.pdf#page=3)")).toBe("[Open](<~/work/Project Notes.pdf#page=3>)");
  expect(localMarkdown("[Open](https://example.test/a)")).toBe("[Open](https://example.test/a)");
});

import {replaySend} from "../app/queue-replay";
test("temporary JSON failures leave the same message available for retry",async()=>{
  const saved=globalThis.fetch;
  const attempts:any[]=[];
  try{
    globalThis.fetch=(async (_url,opts)=>{
      attempts.push(JSON.parse(String(opts?.body)));
      return attempts.length===1 ? Response.json({error:"unavailable"},{status:503}) : Response.json({id:"accepted"});
    }) as typeof fetch;
    const body={text:"Retry",cid:"stable",tz:"America/New_York"};
    await expect(replaySend(body)).rejects.toThrow();
    expect((await replaySend(body)).id).toBe("accepted");
    expect(attempts[0]).toEqual(attempts[1]);
    expect(attempts[0].tz).toBe(body.tz);
  }finally{globalThis.fetch=saved}
});
