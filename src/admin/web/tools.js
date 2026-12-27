import { $, element } from './dom.js';

const titles = {
  schedule_create:'创建定时任务',schedule_list:'查询定时任务',schedule_update:'修改定时任务',
  schedule_cancel:'取消定时任务',schedule_result:'查询执行结果',reply_voice:'语音回复',
  parse_share_card:'分享卡片解析',
  history_exact:'群记录 · 时间和成员',history_fuzzy:'群记录 · 模糊检索',
  draw:'绘图',web_research:'联网检索',inspect_image:'原图补查',recall_memory:'查阅记忆',confirm_lookup:'低兴趣查询确认',
};
const defaults = {reply_voice:'本机语音配置',draw:'Pi 绘图',web_research:'Pi 搜索'};
function option(value,title) {
  const node=element('option',title);
  node.value=value;
  return node;
}

export function toolPanel({act},{scopeTitle}) {
  const form=$('toolForm'),scope=$('toolScope'),save=$('toolSave');
  let latest,version,signature,dirty=false,saving=false;
  const keyFor=data=>JSON.stringify([data.toolSettings.version,data.toolSettings.choices,data.toolSettings.models,data.dialogues.map(d=>[d.key,d.name])]);
  let switches=[],providers=[],visible,chat=true;
  const hints={
    inspect_image:'按需检查本轮图片中的细节',reply_voice:'将回复合成为 QQ 语音',reply_mention:'在当前群中提及发言人',
    reply_sticker:'收集并发送适合当前语境的表情',draw:'生成图片或编辑引用图',web_research:'搜索网页并整理来源',
    parse_share_card:'提取 B 站、X 分享链接的信息',document_read:'读取本人上传的附件',
    document_create:'生成文本、表格及 Markdown 文件',document_send:'重发本会话中本人生成的文件',
    history_exact:'按时间和发言人查找',history_fuzzy:'按话题和关键词检索',recall_memory:'让门控按需查阅画像',
    profile_read:'刷新指定成员的近期画像',profile_lookup:'查找本人的回复偏好',confirm_lookup:'执行门控建议的查询',
    schedule_create:'创建一次性或周期任务',schedule_list:'列出本会话的个人任务',
    schedule_update:'修改时间、频率或任务内容',schedule_cancel:'取消本人的待执行任务',schedule_result:'查看最近一次执行结果',
  };
  function filter(names=visible,review=chat) {
    visible=names;chat=review;
    const selected=switches.filter(c=>!names||names.includes(c.name));
    for (const c of switches) {
      c.label.hidden=!selected.includes(c);
      c.label.classList.toggle('toolOff',!c.input.checked);
    }
    for (const c of providers) c.label.hidden=!!names&&!names.includes(c.name);
    $('toolProviders').hidden=providers.every(c=>c.label.hidden);
    $('toolCount').textContent=selected.filter(c=>c.input.checked).length+' / '+selected.length+' 已允许';
    $('outboundSettings').hidden=!chat || !!scope.value;
  }
  const ruleFor=(s,key)=>key?.startsWith('model:')?s.models?.[key.slice(6)]?.rule:s.groups[key];
  function show() {
    const {toolSettings:s,dialogues}=latest;
    const selected=scope.value;
    scope.replaceChildren(option('','全局默认'),...Object.entries(s.models??{}).map(([key,m])=>
      option('model:'+key,(m.current?'当前模型 · ':'模型 · ')+m.name)),
      ...dialogues.map(room=>option(room.key,'会话 · '+(room.name || scopeTitle(room.scope)))));
    scope.value=ruleFor(s,selected) ? selected : '';
    lastScope=scope.value;
    const rule=ruleFor(s,scope.value);
    version=s.version;
    signature=keyFor(latest);
    dirty=false;
    save.disabled=true;
    switches=s.names.map(name=>{
      const label=element('label','');
      const input=element('input','');
      input.type='checkbox';
      input.value=name;
      const locked=!!rule && (s.disabled.includes(name) || (rule.allow && !rule.allow.includes(name)));
      input.disabled=!!locked;
      input.checked=!locked && !(rule ? rule.deny ?? [] : s.disabled).includes(name);
      const copy=element('span','');
      copy.append(element('b',s.titles?.[name] ?? titles[name] ?? name),
        element('small',locked?'受全局或白名单限制':hints[name]??name));
      label.append(input,copy);
      return {label,input,name};
    });
    $('toolChoices').replaceChildren(...switches.map(c=>c.label));
    providers=rule ? [] : Object.entries(s.choices).map(([name,ids])=>{
      const label=element('label',(s.titles?.[name] ?? titles[name] ?? name)+' ');
      const select=element('select','');
      select.append(option('',defaults[name] ?? '默认供应方'),...ids.map(id=>option(id,id)));
      if (s.providers[name] && !ids.includes(s.providers[name]))
        select.append(option(s.providers[name],s.providers[name]+'（未配置）'));
      select.value=s.providers[name];
      select.disabled=!ids.length && !s.providers[name];
      label.append(select,element('small',ids.length?'切换后对新请求生效':'暂无已配置的执行服务'));
      return {label,select,name};
    });
    $('outboundSettings').hidden=!!rule;
    $('outboundReview').checked=!!s.outboundReview;
    $('toolProviders').replaceChildren(...providers.map(c=>c.label));
    $('toolNote').textContent=rule ? '灰色项由全局或白名单限制。' : '仅在已授权的会话提供工具。';
    filter();
  }
  let lastScope='';
  scope.onchange=()=>{
    if (dirty && !confirm('切换范围会放弃尚未保存的工具设置。')) {scope.value=lastScope;return;}
    lastScope=scope.value;show();
  };
  $('toolReset').onclick=show;
  form.onchange=e=>{
    if (e.target===scope) return;
    dirty=true;
    filter();
    save.disabled=version!==latest.toolSettings.version;
  };
  form.onsubmit=async e=>{
    e.preventDefault();
    if (!dirty || saving) return;
    const rule=ruleFor(latest.toolSettings,scope.value);
    const disabled=switches.filter(c=>c.input.disabled ? rule?.deny?.includes(c.name) : !c.input.checked).map(c=>c.name);
    const body=scope.value.startsWith('model:') ? {model:scope.value.slice(6)} : scope.value ? {group:scope.value} :
      {providers:Object.fromEntries(providers.map(p=>[p.name,p.select.value]))};
    if (!rule && $('outboundReview').checked!==!!latest.toolSettings.outboundReview)
      body.outboundReview=$('outboundReview').checked;
    saving=true;
    save.disabled=true;
    try {
      if (await act('tool-settings',{version,disabled,...body},'工具设置已保存')) show();
      else save.disabled=false;
    } finally { saving=false; }
  };
  function render(data){
    latest=data;
    const s=data.toolSettings;
    $('toolPanel').hidden=!s?.editable;
    if (!s?.editable) return;
    if (saving) return;
    const key=keyFor(data);
    if (signature===key) return;
    if (dirty && (!scope.value || ruleFor(s,scope.value))) {
      if (s.version!==version) {
        $('toolNote').textContent='工具设置已在其他页面更改，请重新载入。';
        save.disabled=true;
      }
      return;
    }
    show();
  }
  render.filter=filter;
  render.dirty=()=>dirty;
  render.reset=show;
  return render;
}
