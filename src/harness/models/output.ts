import { requiresAnswer, interestDecision, reasons } from '../topic-interest.js';
import type { TurnData } from '../turn-data.js';
import { z } from 'zod';
import { BridgeError } from '../../shared/errors.js';
import { GateOutputError } from '../../shared/model-diagnostics.js';

export { reasons };
const compactDecision=z.tuple([z.boolean(),z.enum(reasons),z.int().min(0).max(10)]);
const hints = z.array(z.int().min(0).max(63)).max(3).optional().catch(undefined);
const ambientMode = z.enum(['none','recent','extended']);
function relatedIds(value:unknown,visible?:ReadonlySet<string>) {
  if (!Array.isArray(value)) return;
  const ids=new Set<string>();
  for (const id of value) {
    if (typeof id!=='string' || !id.trim() || id.length>13 || (visible && !visible.has(id))) continue;
    ids.add(id);
    if (ids.size===4) break;
  }
  return [...ids];
}

export const decisionSchema = z.strictObject({
  focus: z.array(z.int().min(0).max(63)).max(64).optional(),
  related:z.unknown().transform(value=>relatedIds(value)).optional(),
  profileHints: hints,
  defer: z.boolean().optional(),
  context:z.object({ambient:ambientMode.optional()}).optional().catch(undefined),
  ...interestDecision.shape,
});
export const answerSchema = z.strictObject({
  text:z.string().trim().min(1),
  profileHints:hints,
});
const voluntary = z.union([answerSchema,z.strictObject({silent:z.literal(true)})]);
const privateReply=z.union([answerSchema,z.strictObject({quiet:z.literal(true)}),z.strictObject({defer:z.literal(true)})]);

export function mayStaySilent(input:TurnData) {
  return (input.kind==='batch' || input.kind==='direct') && !requiresAnswer(input) &&
    input.interest?.mode!=='direct' && !input.followUp && !input.scheduled &&
    !input.scheduleFeedback && !input.toolFeedback && !input.web;
}

export function readMainAnswer(text:string,input:TurnData,finalAttempt=false):MainAnswer {
  if (input.privateTurn && !input.followUp && !input.toolFeedback) {
    const result=structured(text,privateReply,true);
    if ('quiet' in result) return {text:'',silent:true};
    if ('defer' in result) return input.privateTurn.canDefer ? {text:'',defer:true} : {text:'可以再说具体一点吗？'};
    return result;
  }
  const value=structured(text,voluntary,true);
  if (!('silent' in value)) return value;
  if (mayStaySilent(input)) return {text:'',silent:true};
  if (!finalAttempt || input.scheduleFeedback)
    throw new BridgeError('INVALID_MAIN_SCHEMA','This turn requires an answer.');
  return {text: input.scheduled || input.followUp || input.toolFeedback
    ? '这次没能整理出可靠的结果。' : '我没太明白，可以再说具体一点吗？'};
}

export type MainAnswer = z.infer<typeof answerSchema> & {silent?:true;defer?:true;tool?: import('../tools.js').Invocation<import('../tools/host.js').ToolHost>};

function readJson(text: string): unknown {
  try {
    const json = text.trim().match(/^```(?:json)?\s*(\{[\s\S]*\})\s*```$/i)?.[1] ?? text;
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

export function readDecision(text: string, retries = 0, triggers:readonly string[]=[],
    visible?:(focus?:number[])=>ReadonlySet<string>,direct=false) {
  let value = readJson(text);
  if (value === undefined) throw new GateOutputError('json', retries);
  // Compact decisions use the same semantics as the named fields. Never
  // permit a second, conflicting copy of a required field.
  if (value && typeof value==='object' && 'g' in value) {
    const {g,...rest}=value;
    const tuple=compactDecision.safeParse(g);
    if (!tuple.success || ['reply','reason','interestScore'].some(k=>Object.hasOwn(rest,k)))
      throw new GateOutputError('compact',retries);
    const [reply,reason,interestScore]=tuple.data;
    value={...rest,reply,reason,interestScore};
  }
  // Older gate prompts sometimes produced a flat ambient hint. Repair
  // only this bounded, read-only setting, never a tool or lookup request.
  if (value && typeof value === 'object' && 'ambient' in value && !('context' in value)) {
    const {ambient, ...rest} = value;
    if (ambientMode.safeParse(ambient).success) value = {...rest, context:{ambient}};
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    // Explicit null is equivalent to omitting these optional hints. Never
    // drop unrecognized keys or coerce reply, indexes or action choices.
    const fields=value as Record<string,unknown>;
    for (const name of ['focus','defer']) if (fields[name]===null) delete fields[name];
    // Map opaque IDs to the existing host-side focus indices. An unknown
    // or ambiguous ID fails validation rather than widening the author set.
    if (Array.isArray(fields.focus) && fields.focus.every(id=>typeof id==='string')) {
      fields.focus=fields.focus.map(id=>triggers.indexOf(id)===triggers.lastIndexOf(id)?triggers.indexOf(id):-1);
    }
    // A scored direct request can still be promoted by the host. In that
    // case an invalid selection must be corrected before resolving a sender.
    if (fields.reply===false && fields.focus!==undefined) {
      const promoted=fields.reason!=='明确要求安静' && (direct || fields.reason==='直接请求') &&
        typeof fields.interestScore==='number' && Number.isInteger(fields.interestScore) &&
        fields.interestScore>=0 && fields.interestScore<=10;
      const focus=decisionSchema.shape.focus.safeParse(fields.focus);
      if (!promoted && (!focus.success || !focus.data?.length || (triggers.length && focus.data.some(i=>i>=triggers.length))))
        delete fields.focus;
    }
    // Old cached output can never dispatch work. Only Main owns lookups.
    for (const name of ['imageQuery','webQuery','recentRefs','needMentionContext','needRag']) delete fields[name];
  }
  const parsed = decisionSchema.safeParse(value);
  if (parsed.success) {
    // Discard invisible and withdrawn references before counting the four
    // candidates. Do not materialize a long timeline for a plain decision.
    if (visible && parsed.data.related?.length && value && typeof value==='object' && 'related' in value)
      parsed.data.related=relatedIds(value.related,visible(parsed.data.focus));
    return parsed.data;
  }
  const first = parsed.error.issues[0];
  const field = first?.path[0];
  if (field === 'reply' || field === 'focus' || field === 'defer' || field === 'needRag')
    throw new GateOutputError(field, retries);
  throw new GateOutputError(first?.code === 'unrecognized_keys' ? 'extra' : 'schema', retries);
}

export function structured<T>(text: string, schema: z.ZodType<T>, main = false): T {
  const value = readJson(text);
  if (value === undefined) {
    throw new BridgeError(
      main ? 'INVALID_MAIN_JSON' : 'INVALID_MODEL_OUTPUT',
      'Model returned invalid JSON.',
    );
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success)
    throw new BridgeError(
      main ? 'INVALID_MAIN_SCHEMA' : 'INVALID_MODEL_OUTPUT',
      'Model output did not match its schema.',
    );
  return parsed.data;
}
