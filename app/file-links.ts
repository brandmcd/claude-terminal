// Markdown destinations arrive in raw form on cards and URL-encoded in rendered HTML.
export function localPath(raw:string) {
  let s=raw.replace(/&amp;/g,"&").replace(/^sandbox:(?=\/)|^file:\/\/(?=\/)/i,"");
  try { s=decodeURIComponent(s); } catch {}
  return s.replace(/^\/mnt\/data\//,"~/work/").replace(/^(?:\.\/)?work\//,"~/work/")
    .replace(/:(\d+)(?::\d+)?$/,"").replace(/(\.\w+)\?(?:download|v|raw)=[^#]*($|#)/i,"$1$2");
}
export function localMarkdown(text:string) {
  // CommonMark requires angle brackets around destinations containing spaces.
  return text.replace(/(\]\()((?:~?\/|\.\.?\/|sandbox:\/|file:\/|[\w-]+\/)[^\n<>]*?\.[\w]{1,10}(?:#[^\s)]*)?)\)/g,
    (all,p,path)=>path.includes(" ")&&!path.includes("](")?p+"<"+path+">)":all);
}
