// One PDF.js reader for the Album and chat. Only nearby pages own canvas memory.
export function mountPdf(host, url, fragment = '') {
  const root = host.shadowRoot || host.attachShadow({mode:'open'});
  root.innerHTML = `<style>
    :host{display:flex;flex-direction:column;min-width:0;min-height:0;width:100%;height:100%;background:#272625;color:#fff;font:14px system-ui}
    nav{display:flex;align-items:center;gap:5px;justify-content:center;flex-wrap:wrap;padding:6px;background:#1f1e1d}
    button,input{color:inherit;background:#393735;border:1px solid #625e5a;border-radius:8px;min-height:36px;font:inherit;padding:0 10px;touch-action:manipulation}
    input{width:3.3em;padding:0 3px;text-align:center;font-size:16px}button{cursor:pointer}button:disabled{opacity:.45}
    main{flex:1;min-height:0;overflow:auto;overscroll-behavior:contain;overflow-anchor:none}
    article{margin:auto;padding:1px 0}section{margin:8px auto;background:#fff;color:#555;display:grid;place-items:center;position:relative}
    canvas{position:absolute;width:100%;height:100%;inset:0}p{text-align:center;padding:16px}
  </style><nav hidden><button aria-label="Previous page">‹</button><input inputmode="numeric" aria-label="Page"><span></span><button aria-label="Next page">›</button>
    <button aria-label="Zoom out">−</button><button aria-label="Fit width">Fit</button><button aria-label="Zoom in">+</button></nav>
    <main tabindex="0"><p>Opening PDF…</p></main>`;
  const view=root.querySelector('main'),nav=root.querySelector('nav'),field=root.querySelector('input');
  nav.style.display='none';
  const [prev,next,minus,fit,plus]=root.querySelectorAll('button');
  let task,doc,observer,resize,frame,closed=false,zoom=1,current=1,rendering=false,run;
  let pages=[], nearby=new Set();
  const go=n=>{current=Math.max(1,Math.min(doc.numPages,Math.round(Number(n))||1));view.scrollTop=pages[current-1].offsetTop-pages[0].offsetTop;sync()};
  function sync(){
    if(!pages.length)return;
    const y=view.getBoundingClientRect().top+view.clientHeight*.35;
    let lo=0, hi=pages.length-1;
    while(lo<hi){const mid=(lo+hi)>>1;if(pages[mid].getBoundingClientRect().bottom<y)lo=mid+1;else hi=mid}
    current=lo+1;
    if(root.activeElement!==field)field.value=String(current);
    prev.disabled=current===1;next.disabled=current===pages.length;
    minus.disabled=zoom<=.6;plus.disabled=zoom>=3;
  }
  async function pump(){
    if(rendering||closed)return;
    rendering=true;
    try{
      while(!closed){
        const el=[...nearby].filter(p=>!p.querySelector('canvas,button')).sort((a,b)=>Math.abs(+a.dataset.n-current)-Math.abs(+b.dataset.n-current))[0];
        if(!el)break;
        let page,canvas;
        try{
          page=await doc.getPage(+el.dataset.n);
          if(closed||!nearby.has(el))continue;
          const base=page.getViewport({scale:1});
          el.style.aspectRatio=base.width+'/'+base.height;
          const scale=Math.min(el.clientWidth*Math.min(devicePixelRatio||1,2)/base.width,Math.sqrt(2400000/(base.width*base.height)));
          const viewport=page.getViewport({scale});
          canvas=document.createElement('canvas');
          canvas.width=Math.ceil(viewport.width);canvas.height=Math.ceil(viewport.height);
          canvas.setAttribute('aria-label','Page '+el.dataset.n);
          el.append(canvas);
          run=page.render({canvasContext:canvas.getContext('2d'),viewport});
          await run.promise;
        }catch(e){
          canvas?.remove();
          if(!closed&&nearby.has(el)&&e.name!=='RenderingCancelledException'){
            const retry=document.createElement('button');retry.style.color='white';retry.textContent='Retry page '+el.dataset.n;
            retry.onclick=()=>{retry.remove();pump()};el.append(retry);
          }
        }finally{run=null;page?.cleanup()}
      }
    }finally{rendering=false}
  }
  function drop(el){const c=el.querySelector('canvas');if(c){c.remove();c.width=c.height=0}}
  async function start(){
    const path='/app/assets/album-pdf-5.4.624/pdf.js';
    const pdf=await import(path);
    if(closed)return;
    pdf.GlobalWorkerOptions.workerSrc='/app/assets/album-pdf-5.4.624/worker.js';
    // Read chat blobs as bytes. Safari's PDF loader can mishandle blob URLs.
    const source=url instanceof Blob ? {data:new Uint8Array(await url.arrayBuffer())} : {url};
    if(closed)return;
    task=pdf.getDocument({...source,isEvalSupported:false,maxImageSize:16000000});
    doc=await task.promise;
    const first=await doc.getPage(1);
    if(closed)return;
    const size=first.getViewport({scale:1});
    const book=document.createElement('article');
    for(let n=1;n<=doc.numPages;n++){
      const el=document.createElement('section');el.dataset.n=String(n);el.textContent='Page '+n;
      el.style.aspectRatio=size.width+'/'+size.height;book.append(el);pages.push(el);
    }
    view.replaceChildren(book);nav.style.display='flex';
    root.querySelector('span').textContent='/ '+doc.numPages;
    prev.onclick=()=>go(current-1);next.onclick=()=>go(current+1);
    field.onfocus=()=>field.select();field.onchange=()=>go(field.value);
    field.onkeydown=e=>{if(e.key==='Enter'){go(field.value);field.blur()}e.stopPropagation()};
    function layout(z){
      const n=current;
      zoom=Math.min(3,Math.max(.6,z));
      book.style.width=Math.max(1,(view.clientWidth-16)*zoom)+'px';
      nearby.forEach(drop);go(n);pump();
    }
    minus.onclick=()=>layout(zoom-.25);fit.onclick=()=>layout(1);plus.onclick=()=>layout(zoom+.25);
    current=Number(/(?:^|&)page=(\d+)/i.exec(fragment)?.[1])||1;
    layout(1);
    observer=new IntersectionObserver(entries=>{
      for(const {target,isIntersecting} of entries){
        if(isIntersecting)nearby.add(target);else{nearby.delete(target);drop(target)}
      }
      pump();
    },{root:view,rootMargin:'320px 0px'});
    pages.forEach(p=>observer.observe(p));
    view.onscroll=()=>{cancelAnimationFrame(frame);frame=requestAnimationFrame(sync)};
    let width=view.clientWidth;
    resize=new ResizeObserver(()=>{if(width!==view.clientWidth){width=view.clientWidth;layout(zoom)}});
    resize.observe(view);
  }
  start().catch(e=>{
    if(closed)return;
    console.warn("PDF preview failed",e.name);
    view.querySelector('p').textContent=e.name==='PasswordException'?'This PDF needs a password. Use Download to open it.':'Unable to display this PDF. Check the file or try again.';
    host.dispatchEvent(new CustomEvent('pdf-error'));
  });
  return ()=>{closed=true;cancelAnimationFrame(frame);observer?.disconnect();resize?.disconnect();run?.cancel();nearby.forEach(drop);task?.destroy().catch(()=>{});root.replaceChildren()};
}
