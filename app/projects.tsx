import React,{useEffect,useRef,useState} from "react";

type Project={name:string;path:string};
type Config={projects:Project[];assigned:Record<string,string>};
const path="~/.local/state/file-album/projects.txt";
const read=(file:string)=>fetch("/app/api/download?path="+encodeURIComponent(file),{cache:"no-cache"});
export function useProjects(enabled:boolean){
  const [config,set]=useState<Config>({projects:[],assigned:{}});
  const [selected,select]=useState("");
  const [error,warn]=useState("");
  const [saving,setSaving]=useState(false);
  const etag=useRef("");
  const load=async()=>{
    try{
      const r=await read(path);
      if(!r.ok||!r.headers.get("etag"))throw Error();
      const data=await r.json();
      if(!Array.isArray(data.projects)||!data.assigned)throw Error();
      etag.current=r.headers.get("etag")!;set(data);warn("");
    }catch{warn("Could not load projects. Reopen when connected.")}
  };
  useEffect(()=>{if(enabled)void load()},[enabled]);
  async function save(next:Config){
    if(!etag.current||saving)return false;
    setSaving(true);
    try{
      const r=await fetch("/app/api/save",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({path,etag:etag.current,content:JSON.stringify(next)})});
      if(r.status===409){await load();warn("Projects changed elsewhere. Check the list and retry.");return false}
      if(!r.ok)throw Error();
      etag.current=(await r.json()).etag;set(next);warn("");return true;
    }catch{warn("Could not save your change. Try again.");return false}
    finally{setSaving(false)}
  }
  const project=config.projects.find(p=>p.path===selected);
  return {config,project,select,save,load,error,saving};
}
export function belongs(c:{cwd:string|null;sessionId:string},path:string,assigned:Config["assigned"]){
  return !path||(assigned[c.sessionId]??c.cwd)===path;
}
export function ProjectMenu({state,active,choose}:{state:ReturnType<typeof useProjects>;active:string|null;choose:(path:string)=>void}){
  const dialog=useRef<HTMLDialogElement>(null);
  const {config,project,save,load,error,saving}=state;
  const [folders,setFolders]=useState<string[]>([]),[name,setName]=useState(""),[folder,setFolder]=useState("");
  const [filter,setFilter]=useState("");
  const show=async()=>{
    dialog.current?.showModal();setFilter("");setName("");setFolder("");
    await load();
    try{const r=await read("~/.local/state/file-album/folders.json");if(r.ok)setFolders(await r.json())}catch{}
  };
  function pick(p:string){dialog.current?.close();choose(p)}
  const available=folders.filter(f=>!config.projects.some(p=>p.path===f)&&f.toLowerCase().includes(filter.toLowerCase()));
  return <>
    <button className="ct-project-toggle" onClick={show}><span>Projects</span><strong>{project?.name||"All chats"}</strong>⌄</button>
    <dialog ref={dialog} className="ct-projects" onKeyDown={e=>e.stopPropagation()}>
      <header><b>Projects</b><button onClick={()=>dialog.current?.close()}>Close</button></header>
      {error&&<p role="alert">{error}</p>}
      <button className="project-choice" onClick={()=>pick("")}>All chats</button>
      {config.projects.map(p=><div key={p.path} className="project-row">
        <button className="project-choice" onClick={()=>pick(p.path)}>{p.name}<small>{p.path}</small></button>
        <button disabled={saving} aria-label={"Remove "+p.name} onClick={async()=>{
          if(!confirm("Remove "+p.name+" from Projects? Files and chats will stay in place."))return;
          if(await save({projects:config.projects.filter(q=>q!==p),assigned:Object.fromEntries(Object.entries(config.assigned).filter(([,v])=>v!==p.path))})&&project===p)pick("");
        }}>×</button></div>)}
      {active&&!/^(new|pending)-/.test(active)&&config.projects.length>0&&<label>Organize current chat
        <select disabled={saving} value={config.assigned[active]||""} onChange={e=>{
          const assigned={...config.assigned};if(e.target.value)assigned[active]=e.target.value;else delete assigned[active];
          void save({...config,assigned});
        }}><option value="">Use original folder</option>{config.projects.map(p=><option key={p.path} value={p.path}>{p.name}</option>)}</select>
        <small>Moving a chat here keeps its original working folder.</small></label>}
      <form onSubmit={async e=>{
        e.preventDefault();if(!folder||!name.trim()||!available.includes(folder))return;
        if(await save({...config,projects:[...config.projects,{name:name.trim(),path:folder}]}))pick(folder);
      }}>
        <b>Add a project</b>
        <small>New chats start in this folder for both Claude and Codex.</small>
        <input aria-label="Find a folder" placeholder="Find a folder in ~/work" value={filter} onChange={e=>{setFilter(e.target.value);setFolder("")}}/>
        <select aria-label="Project folder" required value={folder} onChange={e=>{setFolder(e.target.value);setName(e.target.value.split("/").pop()||"")}}>
          <option value="">{available.length?"Choose a folder":"No folders found"}</option>
          {available.map(f=><option key={f} value={f}>{f.split("/work/").slice(1).join("/work/")}</option>)}
        </select>
        <input aria-label="Project name" maxLength={70} placeholder="Project name" value={name} onChange={e=>setName(e.target.value)}/>
        <button disabled={saving||!folder||!name.trim()}>Add project</button>
      </form>
    </dialog>
  </>;
}
