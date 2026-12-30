// Keep the owner token out of URLs, storage, cookies and child frames.
// Session storage is scoped to the console origin (including the port).
const key='pot.control.session';
let session;
try { session=window.sessionStorage.getItem(key); } catch { /* tab memory only */ }

function remember(value) {
  session=value;
  try {
    if (value) window.sessionStorage.setItem(key,value);
    else window.sessionStorage.removeItem(key);
  } catch { /* storage may be disabled */ }
}

export function loginPanel(refresh) {
  const form=document.getElementById('controlLogin');
  const input=document.getElementById('controlToken');
  const status=document.getElementById('controlError');
  document.getElementById('controlFile').textContent='~/.pot-control/'+(location.port||80)+'.token';
  document.getElementById('controlLogout').onclick=async()=>{
    try {
      await adminFetch('/api/logout',{method:'POST',signal:AbortSignal.timeout(3000),
        headers:{'Content-Type':'application/json'},body:'{}'});
    } catch { /* Clear the local session even when Control is offline. */ }
    finally {
      remember(null);
      location.reload();
    }
  };
  form.onsubmit=async event=>{
    event.preventDefault();
    const token=input.value.trim();
    input.value='';
    status.textContent='';
    const button=form.querySelector('button');
    if (button.disabled) return;
    button.disabled=true;
    try {
      const res=await fetch('/api/session',{method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),
        headers:{'X-Pot':'admin','Content-Type':'application/json',Authorization:'Bearer '+token},body:'{}'});
      if (!res.ok) throw Error();
      const data=await res.json();
      if (!/^[\w-]{43}$/.test(data.session)) throw Error();
      remember(data.session);
      document.body.classList.remove('control-locked');
      form.hidden=true;
      await refresh();
    } catch {
      status.textContent='登录失败，请确认管理服务在线并使用当前令牌。';
      input.focus();
    } finally { button.disabled=false; }
  };
}

export async function adminFetch(path,options={}) {
  if (!path.startsWith('/api/')) throw Error('无效的管理请求。');
  const token=session;
  const headers={...options.headers,'X-Pot':'admin',...(token && {Authorization:'Bearer '+token})};
  const response=await fetch(path,{...options,headers,redirect:'error'});
  if (response.status===401 && token===session) {
    remember(null);
    const form=document.getElementById('controlLogin');
    if (form?.hidden) {
      for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
      document.body.classList.add('control-locked');
      form.hidden=false;
      document.getElementById('controlToken').focus();
    }
  }
  return response;
}
