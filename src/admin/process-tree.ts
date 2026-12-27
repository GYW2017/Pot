import { spawn, type ChildProcess } from 'node:child_process';

type Target=Pick<ChildProcess,'pid'|'kill'>;
type Killer=Pick<ChildProcess,'once'|'unref'>;
type Launch=(command:string,args:string[],options:{
  windowsHide:true;stdio:'ignore';
})=>Killer;

// Node's Windows kill targets one PID. taskkill /T is the only operation
// here that also reaches bridge and codec workers below a stuck child.
export function forceKill(target:Target,platform=process.platform,launch:Launch=spawn as Launch) {
  if (platform!=='win32' || !target.pid) {
    target.kill('SIGKILL');
    return;
  }
  let fallen=false;
  const fallback=()=>{
    if (fallen) return;
    fallen=true;
    target.kill('SIGKILL');
  };
  try {
    const killer=launch('taskkill',['/pid',String(target.pid),'/t','/f'],{
      windowsHide:true,stdio:'ignore',
    });
    killer.once('error',fallback);
    killer.once('close',code=>{if(code)fallback();});
    killer.unref();
  } catch {fallback();}
}
