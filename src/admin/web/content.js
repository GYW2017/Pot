import { $,element,notice } from './dom.js';

const names={image:'图片摘要',detail:'原图补查',audio:'语音转写',document:'文档提取',card:'分享卡片'};
const labels={'pi-vision':'Pi 视觉模型','pi-stt':'Pi 语音模型','local-document':'本机文档解析','share-card':'公开分享链接','http-vision':'HTTP 图像服务','standard-media':'标准媒体','compatible-image':'兼容图片编码'};
const defaults={image:168,detail:168,audio:24};
const roles={image:'vision',detail:'detail',audio:'stt'};

function button(text,handler,style='outline') {
  const node=element('button',text,style);
  node.type='button';
  node.onclick=handler;
  return node;
}

function cacheField(kind) {
  const row=element('div','','cacheRow'),label=element('label',names[kind]);
  const controls=element('div','','cacheAdjust');
  const input=element('input',''),range=element('input','');
  const stats=element('small','');
  row.setAttribute('data-task',kind);
  label.htmlFor=input.id=kind+'Idle';
  input.type='number';
  input.required=true;
  input.min='1';
  input.max='8760';
  range.type='range';
  range.min='0';
  range.max='1000';
  range.setAttribute('aria-label',names[kind]+'闲置时间（小时）');
  const set=value=>{
    input.value=String(value);
    range.value=String(Math.round(1000*Math.log(value)/Math.log(8760)));
  };
  input.oninput=()=>{if (Number(input.value)>0) range.value=String(1000*Math.log(input.value)/Math.log(8760));};
  range.oninput=()=>{input.value=String(Math.round(8760**(Number(range.value)/1000)));};
  controls.append(range,input,element('span','小时'));
  row.append(label,stats,controls);
  $('cacheFields').append(row);
  return {kind,input,set,stats};
}

function serviceEditor(commit) {
  const dialog=$('serviceEditor'),form=$('serviceForm'),save=$('serviceSave');
  const endpoint=$('serviceEndpoint'),name=$('serviceId'),error=$('serviceError');
  let current;
  $('serviceClose').onclick=$('serviceCancel').onclick=()=>dialog.close();
  form.onsubmit=async e=>{
    e.preventDefault();
    const tasks=['image','detail'].filter(k=>$(k==='image'?'serviceImage':'serviceDetail').checked);
    if (!tasks.length) {error.textContent='请至少选一个任务。';return;}
    error.textContent='';
    save.disabled=true;
    try {
      const ok=await commit({action:current?'edit':'add',id:name.value.trim(),endpoint:endpoint.value.trim(),
        tasks,timeoutSeconds:Number($('serviceTimeout').value)});
      if (ok) dialog.close();
      else error.textContent='未保存。请检查名称是否重复、服务地址和正在使用的任务。';
    } finally { save.disabled=false; }
  };
  return service=>{
    current=service;
    $('serviceTitle').textContent=service?'编辑 HTTP 服务':'添加 HTTP 服务';
    name.value=service?.id ?? '';
    name.readOnly=!!service;
    endpoint.required=!service;
    endpoint.value='';
    endpoint.placeholder=service?'留空保留当前地址':'http://127.0.0.1:8100/analyze';
    $('serviceTimeout').value=String(service?.timeoutSeconds ?? 30);
    $('serviceImage').checked=service?.tasks.includes('image') ?? true;
    $('serviceDetail').checked=service?.tasks.includes('detail') ?? false;
    error.textContent='';
    dialog.showModal();
    (service?endpoint:name).focus();
  };
}

export function contentPanel({act}) {
  const form=$('contentForm'),save=$('contentSave'),reload=$('contentReload'),note=$('contentNote');
  let latest,version,dirty=false,saving=false,state,visible=Object.keys(names);
  const timers=Object.keys(defaults).map(cacheField);
  // A stale save button may be disabled while its unsaved value is retained.
  const optionEdits=new Map();
  const fields=Object.entries(names).map(([kind,title])=>{
    const row=element('div','','pluginRoute'),copy=element('div','');
    const label=element('label',title),hint=element('small',''),select=element('select','');
    row.setAttribute('data-task',kind);
    label.htmlFor=select.id='resolver-'+kind;
    copy.append(label,hint);
    row.append(copy,select);
    $('contentResolvers').append(row);
    return {kind,select,hint};
  });
  const sender=$('senderChoice'),sendSave=$('senderSave');
  let sendingKind,sendDirty=false;
  function senderOptions() {
    const kind=visible.find(k=>latest.senderChoices?.[k]);
    $('senderForm').hidden=!kind;
    if (!kind) { sendingKind=undefined;return; }
    sendingKind=kind;
    $('senderType').textContent={image:'图片发送',audio:'语音发送',document:'文件发送'}[kind];
    $('senderNote').textContent={
      image:'标准模式保留原图。兼容模式在发送时重新编码，不改变图库原件。',
      audio:'标准模式将合成结果编码为 QQ SILK。关闭后仍可接收并转写语音。',
      document:'只允许发送本会话生成的文件。关闭后仍可读取收到的附件。',
    }[kind];
    sender.replaceChildren(...['',...latest.senderChoices[kind]].map(id=>{
      const plugin=latest.services?.find(s=>s.id===id)?.plugin;
      const option=element('option',id?(labels[plugin]??id)+' · '+id:'关闭发送');
      option.value=id;
      return option;
    }));
    sender.value=latest.senders[kind]??'';
    sendDirty=false;
    sendSave.disabled=true;
  }
  sender.onchange=()=>{
    sendDirty=(sender.value||null)!==latest.senders[sendingKind];
    sendSave.disabled=!sendDirty || latest.version!==version;
  };
  $('senderForm').onsubmit=async e=>{
    e.preventDefault();
    if (sendSave.disabled || !sendingKind || saving) return;
    sendSave.disabled=true;
    const senders={...latest.senders,[sendingKind]:sender.value||null};
    if (!await update('content-senders',{version,senders})) sendSave.disabled=false;
  };
  const edit=serviceEditor(commit);
  $('serviceAdd').onclick=()=>edit();

  function pending() {
    if (!dirty && !sendDirty) return false;
    notice('请先保存解析设置，或重新载入以放弃修改。');
    return true;
  }
  async function commit(change) {
    if (pending()) return false;
    return update('content-service',{version,...change});
  }
  function services() {
    $('contentServices').replaceChildren(...(latest.services ?? []).map(s=>{
      const row=element('div','','pluginService');
      const copy=element('div','');
      const all=[...s.tasks,...(s.sends??[])];
      row.setAttribute('data-tasks',all.join(','));
      row.hidden=!visible.some(k=>all.includes(k));
      const active=s.tasks.filter(k=>latest.resolvers[k]===s.id);
      const sending=(s.sends??[]).filter(k=>latest.senders?.[k]===s.id);
      const timeout=s.timeoutSeconds?' · '+s.timeoutSeconds+' 秒超时':'';
      copy.append(element('b',s.id+' · '+(labels[s.plugin] ?? s.plugin)),
        element('small',[...s.tasks.map(k=>names[k]),...(s.sends??[]).map(k=>({audio:'发送语音',document:'发送文件',image:'发送图片'})[k])].join('、')+timeout));
      row.append(copy,element('span',active.length && sending.length?'收发使用中':sending.length?'用于发送':active.length?'用于解析':'未使用',active.length||sending.length?'chip':'muted'));
      if (s.controls?.length) {
        const form=element('form','','pluginOptions');
        const fields=s.controls.map(c=>{
          const label=element('label',c.label);
          const input=element('input','');
          input.type='number';input.value=optionEdits.get(s.id)?.[c.key] ?? String(c.value);input.required=true;
          input.min=String(c.min);input.max=String(c.max);
          input.id='option-'+s.id+'-'+c.key;
          label.append(input);form.append(label);
          return [c.key,input];
        });
        const saveOption=element('button','保存参数','outline');
        saveOption.type='submit';saveOption.disabled=!optionEdits.has(s.id);
        form.append(saveOption);
        form.oninput=()=>{
          optionEdits.set(s.id,Object.fromEntries(fields.map(([key,field])=>[key,field.value])));
          saveOption.disabled=latest.version!==version || saving;
        };
        form.onsubmit=async event=>{
          event.preventDefault();
          if (pending() || saveOption.disabled) return;
          saveOption.disabled=true;
          const values=Object.fromEntries(fields.map(([key,field])=>[key,Number(field.value)]));
          if (!await update('content-options',{version,id:s.id,values})) saveOption.disabled=version!==latest.version;
        };
        row.append(form);
      }
      if (s.plugin==='http-vision') {
        const actions=element('div','','actions');
        const remove=button('删除',()=>{
          if (confirm('确认移除服务 '+s.id+'？已缓存的解析结果会保留。')) void commit({id:s.id,action:'remove'});
        },'removeService');
        remove.disabled=!!active.length;
        if (remove.disabled) remove.title='请先切换或关闭使用该服务的解析器';
        actions.append(button('编辑',()=>{if(!pending()) edit(s);}),remove);
        row.append(actions);
      }
      return row;
    }));
  }
  function status() {
    const images=state.images;
    $('originalUsage').textContent=images?images.files+' 张 · '+(images.bytes/1048576).toFixed(1)+' MiB':'未启用图片缓存';
    $('originalAge').textContent='原图最多保留 '+(images?.hours??168)+' 小时，复用摘要不会延长原图寿命。';
    for (const {kind,stats} of timers) {
      const [count,hits]=kind==='audio'?[state.audio?.entries,state.audio?.hits]:
        kind==='image'?[images?.summaries,images?.reused]:[images?.details,images?.detailHits];
      stats.textContent=(count??0)+' 条缓存 · 本次运行复用 '+(hits??0)+' 次';
    }
    $('pluginsActive').textContent=visible.filter(k=>latest.resolvers[k]).length+' / '+visible.length+' 已开启';
    for (const {kind,select,hint} of fields) {
      const service=latest.services?.find(s=>s.id===select.value);
      const model=state.agentModels?.[roles[kind]];
      let message=kind==='card'?'B 站视频与 X 帖子':kind==='document'?'文本、PDF、DOCX':'';
      if (service?.plugin==='http-vision') message='HTTP · '+service.timeoutSeconds+' 秒超时';
      else if (model) message=model.model+' · '+model.reasoning;
      if (kind==='audio' && !message) message='gpt-6.3-astra · low';
      if (!select.value) message=kind==='audio'?'已关闭 · '+message:'已关闭';
      else if (select.value!==latest.resolvers[kind]) message='待保存 · '+message;
      else if (kind==='audio' && !latest.audioReady) message='未就绪 · '+message;
      else if ((kind==='image' || kind==='detail') && !images) message='未启用图片处理';
      else if (kind==='image' && !images.ready || kind==='detail' && !images.detailReady) message='未就绪 · '+message;
      else if (kind==='card' && !state.webSearch) message='需启用联网搜索';
      hint.textContent=message;
    }
  }
  function show() {
    version=latest.version;
    for (const {kind,select} of fields) {
      const ids=latest.choices[kind]??[];
      select.replaceChildren(...['',...ids].map(id=>{
        const plugin=latest.services?.find(s=>s.id===id)?.plugin;
        const opt=element('option',id? (labels[plugin] ? labels[plugin]+' · '+id : id) : '关闭');
        opt.value=id;
        return opt;
      }));
      select.value=latest.resolvers[kind] ?? '';
      select.disabled=!ids.length;
    }
    for (const field of timers) field.set(latest.cacheHours[field.kind]??defaults[field.kind]);
    note.textContent=latest.warning;
    dirty=false;
    save.disabled=true;
    services();
    senderOptions();
    status();
  }
  form.oninput=form.onchange=()=>{
    dirty=true;
    save.disabled=saving || !!latest.warning || latest.version!==version;
    if (!save.disabled) note.textContent='有未保存的设置';
    status();
  };
  $('cacheDefaults').onclick=()=>{
    for (const field of timers) if (visible.includes(field.kind)) field.set(defaults[field.kind]);
    form.onchange();
  };
  async function update(name,body) {
    if (saving) return false;
    // The two forms are independent. Refresh the saved side while preserving
    // an unsubmitted selection in the opposite direction.
    const keepSender=name==='content-settings' && sendDirty ? sender.value : undefined;
    const drafts=name==='content-senders' && dirty
      ? [...fields.map(f=>f.select),...timers.map(t=>t.input)].map(node=>[node,node.value]) : [];
    saving=true;
    save.disabled=reload.disabled=true;
    try {
      if (!await act(name,body,'插件与缓存设置已生效')) return false;
      if (name==='content-reload') optionEdits.clear();
      if (name==='content-options') optionEdits.delete(body.id);
      show();
      if (keepSender!==undefined) {sender.value=keepSender;sender.onchange();}
      if (drafts.length) {
        for (const [node,value] of drafts) {node.value=value;node.oninput?.();}
        form.onchange();
      }
      return true;
    } finally {
      saving=false;
      reload.disabled=false;
      save.disabled=!dirty || version!==latest.version || !!latest.warning;
    }
  }
  reload.onclick=()=>{if(!render.dirty() || confirm('重新载入将放弃未保存的修改。')) return update('content-reload',{});};
  form.onsubmit=e=>{
    e.preventDefault();
    if (save.disabled) return;
    const resolvers=Object.fromEntries(fields.map(({kind,select})=>[kind,select.value || null]));
    const cacheHours=Object.fromEntries(timers.map(({kind,input})=>[kind,Number(input.value)]));
    const external=fields.some(({kind,select})=>select.value!==latest.resolvers[kind] &&
      latest.services?.some(s=>s.id===select.value && s.plugin==='http-vision'));
    if (external && !confirm('将向选定的 HTTP 服务发送图片或补查问题。确认信任该服务？')) return;
    if (resolvers.audio && !latest.resolvers.audio && !confirm('允许将已授权回复的 QQ 会话中的语音发给所选转写服务？')) return;
    if (timers.some(f=>cacheHours[f.kind]<latest.cacheHours[f.kind]) && !confirm('缩短闲置时间会立即清除超期缓存，确认保存？')) return;
    return update('content-settings',{version,resolvers,cacheHours});
  };
  function render(data,kinds=Object.keys(names)) {
    const switched=visible.join(',')!==kinds.join(',');
    visible=kinds;
    if (!data.contentSettings) return;
    state=data;
    latest=data.contentSettings;
    $('contentPanel').hidden=false;
    if (saving) return;
    if (latest.version===version) {
      if (switched) senderOptions();
      return status();
    }
    if (!render.dirty() && !$('serviceEditor').open) return show();
    for (const button of $('contentServices').querySelectorAll('.pluginOptions button')) button.disabled=true;
    sendSave.disabled=true;
    save.disabled=true;
    note.textContent='解析设置已在其他页面更改，请重新载入。';
  }
  render.dirty=()=>dirty || sendDirty || optionEdits.size>0;
  render.reset=()=>{optionEdits.clear();show();};
  return render;
}
