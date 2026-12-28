import { sourceKey } from '../../shared/storage.js';
import type { GateHistory } from '../gate-history.js';

// A compacted summary, profile or archived excerpt has no complete list of
// individual sources. Invalidate affected results on the next room recall.
export const aggregate='@aggregate';
export const abbreviated=(key:string)=>'#'+Buffer.from(key,'hex').toString('base64url').slice(0,12);

export function captureContext(group:string,content:string,timeline:GateHistory|undefined,keys:Set<string>,
    topicSources?:ReadonlyMap<string,readonly string[]>) {
  const data=JSON.parse(content);
  const ids=new Set<string>();
  function add(id:unknown) {
    if (typeof id==='string' && id) ids.add(id);
  }
  for (const rows of [data.messages,data.recentAmbient,data.linkedContext,data.triggers]) {
    for (const row of rows??[]) {add(row.id);add(row.replyToId);}
  }
  for (const row of data.evidence??[]) for (const id of row.sourceIds??[]) add(id);
  // Link only topics actually visible after policy filtering and budgeting.
  for (const {ref} of data.recentTopics??[]) {
    const keysForRef=topicSources?.get(ref);
    if (!keysForRef?.length || keysForRef.some(key=>!/^[a-f0-9]{64}$/.test(key))) keys.add(aggregate);
    else for (const key of keysForRef) keys.add(key);
  }
  timeline?.includeQuoteSources(ids);
  for (const id of ids) keys.add(/^#[\w-]{12}$/.test(id) ? id : sourceKey(group,id));
  if (data.historySummary || data.groupProfile || data.profile || data.archivedQuotes?.length)
    keys.add(aggregate);
}
