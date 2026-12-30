import { randomBytes, timingSafeEqual } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const fresh=()=>randomBytes(32).toString('base64url');
const lifetime=12*60*60*1000;
export const controlFile=(port:number)=>join(homedir(),'.pot-control',port+'.token');

function checkPath(path:string,folder=false) {
  const stat=lstatSync(path);
  if (!(folder ? stat.isDirectory() : stat.isFile() && stat.size<128) ||
      (process.platform!=='win32' && (stat.uid!==process.getuid!() || (stat.mode&0o077)!==0)))
    throw Error('管理凭据路径或权限异常。');
}

export function controlToken(port:number) {
  const file=controlFile(port);
  checkPath(join(homedir(),'.pot-control'),true);
  checkPath(file);
  const token=readFileSync(file,'utf8').trim();
  if (!/^[\w-]{43}$/.test(token)) throw Error('无效的管理凭据。');
  return token;
}

// Create the file only after binding the port. A duplicate launcher must
// never replace a running instance's key. Don't print or pass it in argv.
function publish(port:number,token:string) {
  const dir=join(homedir(),'.pot-control');
  mkdirSync(dir,{recursive:true,mode:0o700});
  checkPath(dir,true);
  const file=controlFile(port),tmp=file+'.'+fresh();
  try {
    writeFileSync(tmp,'',{flag:'wx',mode:0o600});
    if (process.platform==='win32') {
      const system=join(process.env.SystemRoot??'C:\\Windows','System32');
      const sid=execFileSync(join(system,'whoami.exe'),['/user','/fo','csv','/nh'],
        {encoding:'utf8',windowsHide:true}).match(/S-1-\d+(?:-\d+)+/)?.[0];
      if (!sid) throw Error('无法识别 Windows 用户。');
      execFileSync(join(system,'icacls.exe'),[tmp,'/inheritance:r','/grant:r','*'+sid+':F'],
        {stdio:'ignore',windowsHide:true});
    }
    writeFileSync(tmp,token+'\n');
    renameSync(tmp,file);
  } finally { rmSync(tmp,{force:true}); }
}

export function startControlAuth(port:number) {
  const master=fresh();
  publish(port,master);
  const sessions=new Map<string,number>();
  const owner=(token:string)=>/^[\w-]{43}$/.test(token) && timingSafeEqual(Buffer.from(token),Buffer.from(master));
  return {
    authorize(header?:string) {
      const token=/^Bearer ([\w-]{43})$/.exec(header??'')?.[1];
      if (!token) return;
      if (owner(token)) return 'owner';
      if ((sessions.get(token)??0)>Date.now()) return 'session';
      sessions.delete(token);
    },
    revoke(header:string) {
      sessions.delete(header.slice('Bearer '.length));
    },
    issue() {
      if (sessions.size>=32) sessions.delete(sessions.keys().next().value!);
      const session=fresh();
      sessions.set(session,Date.now()+lifetime);
      return session;
    },
    close() {
      sessions.clear();
      try { if (controlToken(port)===master) rmSync(controlFile(port)); }
      catch { /* A new control may already own this port. */ }
    },
  };
}
