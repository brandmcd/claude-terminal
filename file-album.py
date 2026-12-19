"""Small owner-only catalog. Keep files in place and serve via existing download checks."""
import json, os, re
from pathlib import Path
from urllib.parse import unquote
home = Path.home()
work = home/'work'
state = home/'.local/state/file-album'
os.umask(0o077)
state.mkdir(parents=True, exist_ok=True)
try:
    with (state/'projects.txt').open('x') as projects:
        json.dump({'projects': [], 'assigned': {}}, projects)
except FileExistsError:
    pass
def save(name, value):
    data = json.dumps(value, separators=(',',':'), ensure_ascii=False)
    target = state/name
    if not target.exists() or target.read_text()!=data:
        tmp = state/(name+'.tmp')
        tmp.write_text(data)
        tmp.replace(target)

groups = {
 'Images':'jpg jpeg png gif webp avif svg bmp heic tiff tif',
 'PDFs':'pdf', 'Videos':'mp4 webm mov m4v avi mkv mpg',
 'Audio':'wav mp3 m4a ogg flac aac opus',
 'Documents':'doc docx odt ppt pptx odp xls xlsx ods csv rtf html htm md txt epub',
 'Other':'zip tar gz 7z rar stl step stp dxf dwg 3mf obj glb blend ipynb tex psd ai eps ics'
}
types = {x:k for k,v in groups.items() for x in v.split()}
skip=set('uploads downloads node_modules __pycache__ venv vendor target dist build claude-vps-config ct-codex-staging thumbs tiles __MACOSX untrusted scratch site-packages'.split())
def safe(p):
    return not any(x.startswith('.') or x in skip for x in p.parts)
# Read only short tails of recently active chat logs. Keep paths, never chat text.
links = json.loads((state/'links.json').read_text()) if (state/'links.json').exists() else {}
def record(text, base, who):
    for ref in re.findall(r'\]\(([^)\n]{1,600})\)', text):
        ref = unquote(ref.split('#')[0].strip('<>'))
        if chr(0) in ref or ':' in ref or '..' in Path(ref).parts: continue
        p = Path(base)/Path(ref.replace('~/',str(home)+'/',1))
        if p.is_relative_to(work) and safe(p) and p.suffix.lower()[1:] in types:
            links[str(p)]=who
logs = list((home/'.claude/projects').glob('*/*.jsonl'))+list((home/'.codex/ct-app').glob('codex-*.jsonl'))
def modified(path):
    try: return path.stat().st_mtime
    except OSError: return 0
logs.sort(key=modified,reverse=True)
# Check active sessions plus a few older tails per tick, with a fixed I/O budget.
cursor=state/'cursor'
i=int(cursor.read_text()) if cursor.exists() else 16
older=logs[i:i+24]
if older: save('cursor',i+len(older))
for log in reversed(logs[:16]+older):
    try:
        codex=log.name.startswith('codex-')
        base=json.loads(log.with_suffix('.json').read_text())['cwd'] if codex else work
        blocks={}
        with log.open('rb') as f:
            f.seek(max(0,os.fstat(f.fileno()).st_size-131072))
            for line in f:
                try: e=json.loads(line)
                except ValueError: continue
                if codex and e.get('t') in ('text','text_delta'):
                    blocks.setdefault(e.get('bid'),[]).append(e['text'])
                elif not codex and e.get('type')=='assistant':
                    for c in e['message']['content']:
                        if c.get('type')=='text': record(c['text'],e.get('cwd') or work,'Claude')
        for chunks in blocks.values(): record(''.join(chunks),base,'Codex')
    except (OSError,ValueError,TypeError,KeyError,AttributeError): continue
rows={}
def add(p, featured=False):
    key=str(p)
    ext=p.suffix.lower()[1:]
    if key in rows or ext not in types or not safe(p): return
    if key not in links and not p.is_relative_to(work/'Album') and ext in ('txt','md','tex','html','htm','csv','ipynb'): return
    try:
        stat=p.stat()
        if not stat.st_size or not p.is_file(): return
        rows[key]=[str(p.relative_to(work)),int(stat.st_mtime),stat.st_size,types[ext],links.get(key,''),featured]
    except OSError: pass
for key in list(links):
    p=Path(key)
    try:
        if p.is_relative_to(work) and p.resolve().is_relative_to((work/'out').resolve() if p.is_relative_to(work/'out') else work):
            add(p,True)
    except (OSError,ValueError,RuntimeError): pass
    if key not in rows: del links[key]
save('links.json',links)
# No recursion into repositories, dependency trees, or arbitrary symlinks.
for name,depth in [('Album',8),('out',2),('output',3),('exports',3),('artifacts',2),('',1)]:
    root=work/name
    if root.is_symlink() and name!='out': continue
    queue=[(root,depth)]
    budget=12000
    for folder,d in queue:
        if budget<=0: break
        try:
            with os.scandir(folder) as entries:
                for e in entries:
                    budget-=1
                    if budget<0: break
                    if e.name.startswith('.') or e.is_symlink() or e.name in skip: continue
                    p=folder/e.name
                    if e.is_dir():
                        if d and not (p/'.git').exists() and not (p/'pyvenv.cfg').exists(): queue.append((p,d-1))
                    elif e.is_file():
                        featured = name=='Album' or folder==work or (bool(name) and d>=depth-1) or p.suffix.lower() in ('.pdf','.pptx','.xlsx','.docx','.mp4','.webm','.mov','.zip')
                        if re.match(r'(?:page|frame|slide|tile|shot|thumb|draft|img)[-_ ]?\d+|^\d+$',p.stem,re.I) and name!='Album': featured=False
                        add(p,featured)
        except OSError: continue
save('files.json',sorted(rows.values(),key=lambda x:-x[1]))

# Owner-only project picker. List directories without walking complete repositories.
folders=[]
def project_dirs(folder,depth):
    try:
        with os.scandir(folder) as entries:
            for e in entries:
                if len(folders)>=1600: return
                if e.name.startswith('.') or e.name in skip or not e.is_dir(follow_symlinks=False): continue
                path=Path(e.path)
                if (path/'pyvenv.cfg').exists(): continue
                folders.append(str(path))
                if depth and not (path/'.git').exists():
                    project_dirs(path,depth-1)
    except OSError: pass
project_dirs(work,1)
save('folders.json',sorted(folders,key=str.casefold))
