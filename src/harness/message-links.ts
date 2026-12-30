import { createHash } from 'node:crypto';

export const abbreviated=(key:string)=>'#'+Buffer.from(key,'hex').toString('base64url').slice(0,12);

export function shortId(value: string, group: string) {
  if (value.length <= 12) return value;
  return '#' + createHash('sha256').update(JSON.stringify([group, value])).digest('base64url').slice(0, 12);
}

// Built only on withdrawal, from the live ring and retained timeline rows.
// A parent can be older than the ring or appear later in physical slot order.
export class MessageLinks {
  private readonly children=new Map<string,Set<string>>();

  add(child:string, ...parents:(string|undefined)[]) {
    for (const parent of parents) {
      if (!parent) continue;
      let next=this.children.get(parent);
      if (!next) this.children.set(parent,next=new Set());
      next.add(child);
    }
  }

  descendants(roots:Iterable<string>) {
    const ids=new Set(roots);
    // Set iteration includes later additions and terminates even for cycles.
    for (const parent of ids) {
      for (const child of this.children.get(parent) ?? []) ids.add(child);
    }
    return ids;
  }
}
