import re, glob, collections
files = glob.glob('examples/**/*.cazz', recursive=True)+glob.glob('lib/*.cazz')
src={}
for f in files:
    s=open(f,errors='ignore').read()
    s=re.sub(r';[^\n]*','',s)
    src[f]=s
all_s="\n".join(src.values())
print(len(files),"file")
pats={
 'while':r'\bwhile\b','foreach':r'\bforeach\b','loop':r'\bloop\b',
 'div /':r'\s/\s','mod %':r'\s%\s','/10':r'/\s*10\b','%10':r'%\s*10\b',
 '/40':r'/\s*40\b','%40':r'%\s*40\b','*40':r'\*\s*40\b','*320':r'\*\s*320\b',
 '*10':r'\*\s*10\b','%256':r'%\s*256\b','/256':r'/\s*256\b','%4':r'%\s*4\b',
 'campo ->':r'->','peek':r'\bpeek\b','poke':r'\bpoke\b','at':r'\bat\b',
 'change':r'\bchange\b','inc':r'\binc\b','dec':r'\bdec\b',
 'mul *':r'\s\*\s','band':r'\bband\b','shl':r'\bshl\b','shr':r'\bshr\b',
}
for k,p in pats.items(): print(k, len(re.findall(p,all_s)))
# per-area div/mod/struct
for area in ['lib','examples/c64','examples/core','examples/x86']:
    s="\n".join(v for f,v in src.items() if f.startswith(area))
    print(area, 'div',len(re.findall(r'\s/\s',s)),'mod',len(re.findall(r'\s%\s',s)),'->',s.count('->'),'while',len(re.findall(r'\bwhile\b',s)),'foreach',len(re.findall(r'\bforeach\b',s)))
# repeated subexpression crude: same [..] bracket twice on a line
rep=0; lines=0
for s in src.values():
    for line in s.splitlines():
        br=re.findall(r'\[[^\[\]]{3,40}\]',line)
        if len(br)!=len(set(br)): rep+=1
print('righe con [subexpr] ripetuta identica:',rep)
# invariant-looking: while bodies are hard; count mul inside lib graphics
for f in sorted(src):
    if 'graphics' in f or 'lores' in f:
        print(f,'*40',len(re.findall(r'\*\s*40\b',src[f])),'div',len(re.findall(r'\s/\s',src[f])),'mod',len(re.findall(r'\s%\s',src[f])),'->',src[f].count('->'))
