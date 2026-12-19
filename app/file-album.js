import {mountPdf} from "./pdf-reader.js";
// Standalone so new shells can load this without restarting running chats.
const download = path => '/app/api/download?path=' + encodeURIComponent(path);
const url = row => download('~/work/' + row[0]) + '&v=' + row[1];
const nameOf = row => row[0].split('/').pop();
const size = n => n<1048576 ? Math.ceil(n/1024)+' KB' : (n/1048576).toFixed(1)+' MB';
const date = row => new Date(row[1]*1000).toLocaleDateString(undefined,{month:'short',day:'numeric',year:'numeric'});
const types = ['All','Images','PDFs','Videos','Audio','Documents','Other'];
const colors = ['','#126156','#a83730','#5945ac','#954178','#265eaa','#715323'];
function element(tag,text,cls){
  const node=document.createElement(tag);
  if(text!=null) node.textContent=text;
  if(cls) node.className=cls;
  return node;
}
function album(query=''){
  if(document.querySelector('[data-file-album]'))return;
  const host=element('div');
  host.dataset.fileAlbum='';document.body.append(host);
  const root=host.attachShadow({mode:'open'});
  root.innerHTML=`
  <style>
  *{box-sizing:border-box}
  dialog{width:min(1120px,96vw);height:92dvh;max-width:none;max-height:none;padding:0;border:1px solid #ffffff50;border-radius:16px;background:#f6f5f0;color:#1b3032;font:14px/1.4 system-ui,sans-serif;box-shadow:0 24px 80px #00131455}
  dialog[open]{display:flex;flex-direction:column}
  dialog::backdrop{background:#071d26ac}
  button,input,select,a{font:inherit;color:inherit;background:white;border:1px solid #d6dcda;border-radius:9px;padding:8px 12px;min-width:0}
  button,select,a{cursor:pointer;text-decoration:none}
  button:hover,a:hover{border-color:#087164;background:#e4f3ef}
  :focus-visible{outline:3px solid #009b84}
  header,nav,footer{display:flex;align-items:center;gap:8px}
  header{padding:16px 20px 10px}
  strong{font-size:21px;letter-spacing:-.7px;margin-right:auto}
  nav{padding:4px 20px;flex-wrap:wrap}
  input{flex:1;min-width:130px}
  #tabs{flex-wrap:nowrap;overflow-x:auto;padding-block:10px;flex:none}
  #tabs button{border-radius:24px;padding:6px 13px;background:transparent;border-color:transparent}
  #tabs [aria-pressed=true]{background:#125d55;color:white}
  main{flex:1;overflow:auto;overscroll-behavior:contain;padding:0 20px 18px}
  section{display:grid;grid-template-columns:repeat(auto-fill,minmax(182px,1fr));gap:14px}
  section button{overflow:hidden;padding:0;text-align:left;border-radius:12px}
  section b,small{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  section b{padding:10px 11px 3px;font-size:13px}
  small{padding:0 11px 11px;color:#516569;font-size:12px}
  .tile{display:grid;place-items:center;position:relative;aspect-ratio:1.55;background:color-mix(in srgb,var(--ink) 10%,white);color:var(--ink);font-weight:750;font-size:17px}
  .tile canvas,.tile img,.tile video{position:absolute;width:100%;height:100%;object-fit:contain;background:#eaece9}
  .tile span{position:absolute;left:8px;bottom:7px;background:#13272ad9;color:white;font-size:11px;padding:3px 6px;border-radius:5px}
  footer{padding:10px 20px;border-top:1px solid #d6dcda}
  #count{margin-right:auto;font-size:13px}
  #preview{background:#10232b;color:white}
  #preview button,#preview a{background:#203840;border-color:#587174}
  #preview header{overflow-wrap:anywhere}
  #preview b{margin-right:auto;overflow:auto;max-height:4em}
  #media{flex:1;min-height:0;display:grid;place-items:center;grid-template:100% / 100%;background:#08191f}
  #media img,#media video,#media iframe{width:100%;height:100%;object-fit:contain;border:0}
  #media audio{max-width:95%}
  #preview footer{flex-wrap:wrap;border:0}
  #path{width:100%;overflow-wrap:anywhere;color:#b9d1d2;max-height:4em;overflow:auto}
  @media(max-width:600px){
    dialog{width:100%;height:100dvh;border:0;border-radius:0;padding:env(safe-area-inset-top) 0 env(safe-area-inset-bottom)}
    header,nav,main,footer{padding-inline:12px}
    section{gap:9px;grid-template-columns:repeat(2,minmax(0,1fr))}
    nav input{flex-basis:100%;font-size:16px}
    select{flex:1}
    button,a{padding:8px 10px}
  }
  </style>
  <dialog id="list" aria-label="File Album">
    <header><strong>File Album</strong><button id="refresh">Refresh</button><button id="close" aria-label="Close album">✕</button></header>
    <nav><input type="search" aria-label="Search files" placeholder="Search files or folders…" autofocus>
    <select id="scope" aria-label="Collection"><option>Highlights</option><option>All files</option><option>Chat links</option><option>Claude</option><option>Codex</option></select>
    <select id="sort" aria-label="Sort"><option>Newest first</option><option>Oldest first</option><option>Name</option><option>Largest first</option></select></nav>
    <nav id="tabs"></nav><main><section></section><p role="status"></p></main>
    <footer><span id="count"></span><button id="back">Previous</button><button id="next">Next</button></footer>
  </dialog>
  <dialog id="preview" aria-label="File preview">
    <header><b></b><button id="done">Close</button></header><div id="media"></div>
    <footer><div id="path"></div><button id="prevFile" aria-label="Previous file">←</button><button id="nextFile" aria-label="Next file">→</button>
    <a target="_blank" rel="noopener noreferrer">Open</a><a download>Download</a></footer>
  </dialog>`;
  const $=s=>root.querySelector(s);
  let rows=[],filtered=[],type='All',page=0,index=0;
  const per=24,preview=$('#preview'),list=$('#list');
  let stopReader;
  function show(i){
    const row=filtered[i];
    if(!row)return;
    index=i;
    const src=url(row),kind=row[3];
    $('#preview b').textContent=nameOf(row);
    $('#path').textContent=[row[0],row[4],date(row),size(row[2])].filter(Boolean).join(' · ');
    $('#prevFile').disabled=!i;
    $('#nextFile').disabled=i===filtered.length-1;
    const open=$('#preview a'),save=$('[download]');
    open.href=save.href=src;
    save.download=nameOf(row);
    open.hidden=/\.svg$/i.test(row[0])||!['Images','PDFs'].includes(kind);
    const tag={Images:'img',Videos:'video',Audio:'audio',PDFs:'iframe'}[kind];
    const media=$('#media');
    stopReader?.();stopReader=null;
    media.replaceChildren();
    if(kind==='PDFs'){
      const reader=element('div');
      media.append(reader);
      stopReader=mountPdf(reader,src);
    }else if(tag){
      const el=element(tag);
      el.controls=true;
      el.title=el.alt=nameOf(row);
      el.onerror=()=>el.replaceWith(element('p','Preview unavailable. Try Download.'));
      el.src=src;
      media.append(el);
    }else media.append(element('p','Download this file to view it.'));
    if(!preview.open)preview.showModal();
  }
  $('#prevFile').onclick=()=>show(index-1);
  $('#nextFile').onclick=()=>show(index+1);
  $('#done').onclick=()=>preview.close();
  preview.onclose=()=>{stopReader?.();stopReader=null;$('#media').replaceChildren()};
  preview.onkeydown=e=>{
    if(e.target.matches('video,audio'))return;
    if(e.key==='ArrowLeft')show(index-1);
    if(e.key==='ArrowRight')show(index+1);
  };
  function render(){
    const grid=$('section');
    observer.disconnect();grid.replaceChildren();
    $('main').scrollTop=0;
    const start=page*per;
    $('#count').textContent=filtered.length ? (start+1)+'–'+Math.min(start+per,filtered.length)+' of '+filtered.length : '0 files';
    $('#back').disabled=!page;
    $('#next').disabled=start+per>=filtered.length;
    $('p').textContent=filtered.length?'':'No matches. Try All files or a different search.';
    for(const [j,row] of filtered.slice(start,start+per).entries()){
      const card=element('button'),kind=row[3],ext=row[0].split('.').pop().toUpperCase();
      card.title=row[0];
      const tile=element('div',kind==='Videos'?'▶  '+ext:ext,'tile');
      tile.style.setProperty('--ink',colors[types.indexOf(kind)]);
      if(kind==='Images'&&row[2]<16000000){
        const img=element('img');
        img.alt='';img.loading='lazy';img.decoding='async';
        img.onerror=()=>img.remove();img.src=url(row);tile.append(img);
      }
      if(kind==='PDFs'&&row[2]<6000000){
        const canvas=element('canvas');
        canvas.dataset.src=url(row);
        tile.append(canvas,element('span','PDF'));
        observer.observe(canvas);
      }
      if(kind==='Videos'&&row[2]<25000000){
        const video=element('video');
        video.muted=true;video.playsInline=true;video.preload='metadata';
        video.onerror=()=>video.remove();
        observer.observe(video);video.dataset.src=url(row)+'#t=0.1';
        tile.append(video,element('span','▶ '+ext));
      }
      card.append(tile,element('b',nameOf(row)),element('small',[row[4],date(row),size(row[2])].filter(Boolean).join(' · ')));
      card.onclick=()=>show(start+j);
      grid.append(card);
    }
  }
  // Render only visible first pages, serially, on the viewing device.
  let pending=Promise.resolve();
  async function thumbnail(canvas){
    if(!canvas.isConnected)return;
    if(canvas.getBoundingClientRect().bottom<0||canvas.getBoundingClientRect().top>innerHeight){
      observer.observe(canvas);return;
    }
    const pdfPath='/app/assets/album-pdf-5.4.624/pdf.js';
    const pdf=await import(pdfPath);
    pdf.GlobalWorkerOptions.workerSrc='/app/assets/album-pdf-5.4.624/worker.js';
    const task=pdf.getDocument({url:canvas.dataset.src,isEvalSupported:false,maxImageSize:8000000,disableAutoFetch:true,disableStream:true});
    try{
      const doc=await task.promise;
      const page=await doc.getPage(1),v=page.getViewport({scale:1});
      const viewport=page.getViewport({scale:Math.min(460/v.width,300/v.height)});
      canvas.width=viewport.width;canvas.height=viewport.height;
      await page.render({canvas,canvasContext:canvas.getContext('2d'),viewport,background:'white'}).promise;
    }finally{await task.destroy()}
  }
  const observer=new IntersectionObserver(entries=>{
    for(const e of entries)if(e.isIntersecting){
      const target=e.target;
      observer.unobserve(target);
      if(target.tagName==='CANVAS')pending=pending.then(()=>thumbnail(target)).catch(()=>target.remove());
      else target.src=target.dataset.src;
    }
  });
  function filter(){
    const q=$('input').value.toLowerCase().trim(),scope=$('#scope').value;
    filtered=rows.filter(r=>(type==='All'||r[3]===type)&&r[0].toLowerCase().includes(q)&&
      (scope==='All files'||(scope==='Highlights'?r[5]:scope==='Chat links'?r[4]:r[4]===scope)));
    filtered.sort([(a,b)=>b[1]-a[1],(a,b)=>a[1]-b[1],(a,b)=>nameOf(a).localeCompare(nameOf(b)),(a,b)=>b[2]-a[2]][$('#sort').selectedIndex]);
    page=0;render();
  }
  for(const t of types){
    const btn=element('button',t);
    btn.setAttribute('aria-pressed',String(t===type));
    btn.onclick=()=>{type=t;for(const b of $('#tabs').children)b.setAttribute('aria-pressed',String(b===btn));filter()};
    $('#tabs').append(btn);
  }
  $('input').oninput=$('#scope').onchange=$('#sort').onchange=filter;
  $('#back').onclick=()=>{if(page){page--;render()}};
  $('#next').onclick=()=>{if((page+1)*per<filtered.length){page++;render()}};
  $('#close').onclick=()=>list.close();
  list.onclose=()=>{
    observer.disconnect();host.remove();
    const u=new URL(location.href);
    if(u.searchParams.has('album')){u.searchParams.delete('album');history.replaceState(null,'',u)}
  };
  async function load(){
    $('#refresh').disabled=true;
    $('p').textContent='Loading files…';
    try{
      const res=await fetch(download('~/.local/state/file-album/files.json'),{cache:'no-store'});
      if(!res.ok)throw Error();
      rows=await res.json();filter();
      if(typeof query==='string' && query && filtered.length===1 && filtered[0][0]===query){
        query='';show(0);
      }
    }catch{$('p').textContent='Could not load the album. Try Refresh.'}
    finally{$('#refresh').disabled=false}
  }
  $('#refresh').onclick=load;
  list.addEventListener('keydown',e=>e.stopPropagation());
  preview.addEventListener('keydown',e=>e.stopPropagation());
  if(typeof query==='string'&&query){$('input').value=query;$('#scope').value='All files'}
  list.showModal();load();
}
function mount(){
  const desk=document.querySelector('.dk-icons'),chat=document.querySelector('.new-chat:not(.album-launch)');
  if(desk&&!desk.querySelector('.album-launch')){
    const icon=element('button',null,'dk-icon album-launch');
    icon.append(element('span','🏞️','dk-icon-glyph'),element('span','File Album','dk-icon-label'));
    icon.onclick=()=>{if(!document.querySelector('[data-file-album]'))album()};
    desk.firstElementChild?.after(icon);
  }
  const menu=document.querySelector('.dk-startmenu .dk-menu-embed');
  if(menu&&!menu.querySelector('.album-launch')){
    const btn=element('button',null,'dk-mi album-launch');
    btn.append(element('span','🏞️','dk-mi-ic'),element('span','File Album'));
    btn.onpointerdown=e=>e.stopPropagation();
    btn.onclick=()=>{document.querySelector('.dk-start')?.click();album()};
    menu.firstElementChild?.after(btn);
  }
  if(chat&&!chat.parentNode.querySelector('.album-launch')){
    const btn=element('button','🏞️  File Album','new-chat album-launch');
    btn.onclick=album;chat.after(btn);
  }
}
async function start(){
  const direct=new URLSearchParams(location.search).has('album');
  const r=await fetch('/app/api/models',{cache:'no-store'});
  if(!r.ok||(await r.json()).guest!==false)return;
  window.addEventListener('ct-find-file', e=>album(e.detail));
  mount();
  const watcher=new MutationObserver(changes=>{
    if(changes.some(c=>Array.from(c.addedNodes).some(n=>n.nodeType===1&&(n.matches('.dk-icons,.new-chat,.dk-startmenu')||n.querySelector('.dk-icons,.new-chat,.dk-startmenu')))))mount();
  });
  watcher.observe(document.getElementById('root'),{childList:true,subtree:true});
  if(direct)album();
}
start().catch(e=>console.warn('File Album unavailable',e));
