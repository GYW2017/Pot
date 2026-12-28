import { lstatSync, readFileSync } from 'node:fs';
import { z } from 'zod';
import { agentRole } from '../shared/model-contract.js';
import { transportFailure } from '../shared/errors.js';
import { gateIssues, type GateIssue, safeAttempt, safeFailureCode, safeRetryDelay, safeTransport } from '../shared/model-diagnostics.js';
import { JsonWriter } from './json-writer.js';
import type { UsageEvent } from './models.js';

export function duration(value:number) {
  const rounded=Math.round(value);
  return Number.isSafeInteger(rounded) && rounded>0 ? rounded : 0;
}

const maxEvents = 100;
const lifetime = 7 * 86400000;
export const traceId = z.uuidv4().optional().catch(undefined);
const diagnostic = z.strictObject({
  turnId: traceId,
  time: z.int().min(0).max(8640000000000000),
  role: agentRole.or(z.literal('mention')), // Read historical usage only.
  failed: z.boolean(),
  missing: z.boolean(),
  durationMs: z.int().nonnegative(),
  attempt: z.int().min(1).max(99),
  failureCode: z.string().refine(code => !!safeFailureCode(code)).optional(),
  gateIssue: z.enum(Object.keys(gateIssues) as GateIssue[]).optional(),
  transport: transportFailure.optional(),
  retryDelayMs: z.int().min(0).max(86400000).optional(),
});
type Diagnostic = z.infer<typeof diagnostic>;

// Separate from the token ledger. Never serialize the original UsageEvent:
// no request, target, tool arguments, conversation identifiers or raw errors.
export class UsageDiagnostics {
  private entries:Diagnostic[] = [];
  private readonly writer?: JsonWriter;
  warning = '';

  private timer?:NodeJS.Timeout;
  private nextExpiry=Infinity;

  constructor(file:string|undefined, private readonly changed:()=>void) {
    if (!file) return;
    try {
      const stat=lstatSync(file,{throwIfNoEntry:false});
      if (stat) {
        if (!stat.isFile() || stat.size>128*1024) throw Error('Invalid diagnostic history');
        this.entries=z.array(diagnostic).max(maxEvents).parse(JSON.parse(readFileSync(file,'utf8')));
      }
    } catch {
      this.warning='诊断文件异常，已保留原文件。新诊断仅保存在本次运行中。';
      return;
    }
    this.writer=new JsonWriter(file,()=>this.entries,failed=>{
      this.warning=failed ? '诊断文件写入失败，正在重试。' : '';
      changed();
    });
    this.schedule();
    this.prune();
  }

  private schedule() {
    clearTimeout(this.timer);
    this.nextExpiry=Math.min(...this.entries.map(row=>row.time+lifetime));
    if (!this.entries.length) return;
    this.timer=setTimeout(()=>{
      if (Date.now()<this.nextExpiry) this.schedule();
      else this.prune();
    }, Math.max(1,Math.min(lifetime,this.nextExpiry-Date.now()))).unref();
  }

  prune() {
    const now=Date.now();
    if (now<this.nextExpiry) return;
    this.entries=this.entries.filter(row=>row.time+lifetime>now);
    this.schedule();
    this.writer?.changed();
    this.changed();
  }

  stop() { clearTimeout(this.timer); }

  record(event:UsageEvent) {
    if (!event.failed && event.usage) return;
    const issue=event.role==='interest' && event.failed && event.gateIssue;
    const row=diagnostic.safeParse({
      turnId:event.turnId, time:Date.now(), role:event.role, failed:!!event.failed, missing:!event.usage,
      durationMs:duration(event.durationMs), attempt:safeAttempt(event.attempt) ?? 1,
      failureCode:event.failed ? safeFailureCode(event.failureCode) ?? 'MODEL_ERROR' : undefined,
      gateIssue:issue && Object.hasOwn(gateIssues,issue) ? issue : undefined,
      transport:safeTransport(event.transport), retryDelayMs:safeRetryDelay(event.retryDelayMs),
    });
    if (!row.success) return;
    this.prune();
    this.entries.unshift(row.data);
    if (this.entries.length>maxEvents) this.entries.pop();
    this.schedule();
    this.writer?.changed();
  }

  snapshot() {
    this.prune();
    return this.entries.map(row=>({...row,gateIssue:row.gateIssue && gateIssues[row.gateIssue]}));
  }

  flush() { return this.writer?.flush(); }
}
