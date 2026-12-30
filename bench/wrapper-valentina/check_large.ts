const root=new URL("../..",import.meta.url).pathname;
const tmp=await Deno.makeTempDir({prefix:"cazz-large-"});
async function run(cmd:string[]){const p=new Deno.Command(cmd[0],{args:cmd.slice(1),cwd:root,stdout:"piped",stderr:"piped"});const o=await p.output();const t=new TextDecoder().decode(o.stdout)+new TextDecoder().decode(o.stderr);if(!o.success)throw new Error(t);return t;}
for(const src of ["bench/wrapper-valentina/probe_ad_24x12.cazz","bench/wrapper-valentina/demo215_24x12.cazz"]){
 console.log((await run(["deno","run","--allow-all","cazz.ts","c64","compile",src,"--allow-selfmod"])).trim().split("\n").pop());}
const sym=await Deno.readTextFile(`${root}bench/wrapper-valentina/probe_ad_24x12.sym`);
const end=sym.match(/^END_PRG\s+([0-9a-fA-F]+)/m)!;
const dump=`${tmp}/mem.bin`;
const vice=new Deno.Command("xvfb-run",{args:["-a","x64sc","-console","-nativemonitor","-warp","-pal","-model","c64","-sounddev","dummy","-autostartprgmode","1","-autostart",`${root}bench/wrapper-valentina/probe_ad_24x12.prg`,"-initbreak",`0x${parseInt(end[1],16).toString(16)}`,"-limitcycles","400000000","-directory",Deno.env.get("CAZZ_VICE_DIRECTORY")??""],stdin:"piped",stdout:"piped",stderr:"piped"});
const child=vice.spawn();const w=child.stdin.getWriter();
await w.write(new TextEncoder().encode(["bank ram",`bsave "${dump}" 0 $0000 $ffff`,"bank io",`bsave "${tmp}/col.bin" 0 $d800 $dbff`,"quit",""].join("\n")));await w.close();await child.output();
const mem=await Deno.readFile(dump);const col=await Deno.readFile(`${tmp}/col.bin`);
const longAt=(a:number)=>mem[a]+mem[a+1]*256+mem[a+2]*65536+mem[a+3]*16777216;
for(let i=0;i<2;i++)console.log(`A/D 24x12 ${i?"odd":"even"}-X: ${Math.round(longAt(51200+i*4)/100)} cycles = ${(longAt(51200+i*4)/100/19656).toFixed(2)} PAL frames builds ${mem[51472+i]}`);
const QUAD=[32,126,124,226,123,97,255,236,108,127,225,251,98,252,254,160];let scr=0,cc=0;
for(let i=0;i<1000;i++){if(mem[0x400+i]===QUAD[i&15])scr++;if((col[i]&15)===(i%13)+1)cc++;}
console.log(`oracle large probe_ad: screen ${scr}/1000 colour ${cc}/1000`);
if(scr!==1000||cc!==1000)throw new Error("oracle mismatch");
