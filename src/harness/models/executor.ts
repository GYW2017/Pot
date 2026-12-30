import { currentTurnId } from '../turn.js';
import { TruncatedCompletion } from '../codex-history.js';
import { IdleCache, hour } from '../../shared/idle-cache.js';
import { randomUUID } from 'node:crypto';
import { connectionDelay } from './failures.js';
import { setTimeout as sleep } from 'node:timers/promises';
import { BridgeError, type TransportFailure } from '../../shared/errors.js';
import { GateOutputError, gateIssues, type GateIssue } from '../../shared/model-diagnostics.js';
import type { PiSelection, AgentRole } from '../../shared/model-contract.js';
import type { Config, ModelRequest, ModelResult, ModelTarget } from '../contracts.js';
import { ModelBindings, type AvailabilityChange, type Providers } from './bindings.js';
export type { Providers };
export interface UsageEvent {
  turnId?: string;
  role: ModelRequest['role'] | 'draw';
  task?: 'chat' | 'accepted' | 'finished' | 'full';
  routing?: 'first' | 'reused';
  target: ModelTarget;
  durationMs: number;
  failed: boolean;
  drawError?: string;
  attempt?: number;
  retryCause?: string;
  failureCode?: string;
  gateIssue?: GateIssue;
  transport?: TransportFailure;
  retryDelayMs?: number;
  gateGroup?: string;
  usage?: ModelResult['usage'];
  historyPrefix?: ModelResult['historyPrefix'];
  voiceDeclared?: boolean;
}

interface RunOptions {
  retryHint?:string;
  outputRetries?:number;
  task?: UsageEvent['task'];
  gateGroup?: string;
  record?: (usage?: ModelResult['usage']) => void;
  beforeAttempt?: (attempt: number) => void;
}

const outputErrors = new Set([
  'VOICE_CAPABILITY',
  'INVALID_MAIN_JSON',
  'INVALID_MAIN_SCHEMA',
  'INVALID_MODEL_OUTPUT',
  'PROFILE_INVALID',
  'EMPTY_RESPONSE',
  'INCOMPLETE',
]);

function gateCorrection(issue: GateIssue, last: boolean) {
  const detail = issue === 'extra' ? '只输出 g 和本轮确需的 focus、related、defer、continueFrom、topicProgress。'
    : issue === 'focus' ? 'focus 只复制本批 triggerIds 中的消息 id，不用筛选时省略。'
    : '布尔值使用 true 或 false，不加引号。';
  return gateIssues[issue] + '。' + detail + (last
    ? '只输出含 g 的 JSON 对象，g 依次填布尔值、分类、整数分数。'
    : '只输出一个完整 JSON 对象。');
}

// Keep the original prefix and source selection. Never feed
// rejected text back into a prompt or forward it to a tool.
function corrected(request: ModelRequest, code: string, retryHint?:string): ModelRequest {
  const hint =
    code === 'VOICE_CAPABILITY'
      ? '上一条未发送。当前会话的语音由本机 QQ 宿主合成，无需安装额外插件。若愿意用语音回答，调用 reply_voice 并提供台词。也可以按人设选择文字或婉拒，不要虚构技术原因。'
      : code === 'INCOMPLETE'
      ? '上次超长，请压缩内容并完整输出。'
      : code === 'PROFILE_INVALID'
        ? '按约定输出完整 JSON。topic 和 text 只写归纳，evidence 中逐字核对摘录与编号。'
        : request.role === 'main'
          ? '只能调用本轮提供的一项工具并严格遵守参数格式，或输出合法回复 JSON，text 必须是非空字符串。'
          : request.role === 'interest'
            ? '只给 JSON，g 依次填布尔值、分类、整数分数，检查本批下标。'
            : request.role === 'vision'
              ? '只输出一个完整 JSON 对象，summary 必须是非空简短描述，不加解释或代码块。'
              : request.role === 'detail'
                ? '只给有效 JSON，按图序核对字段和编号。'
                : '请按要求输出非空的简短结果。';
  const content =
    request.role === 'vision'
      ? request.content + ' ' + hint
      : request.content.slice(0, -1) + ',"outputRetry":' + JSON.stringify(retryHint ?? hint) + '}';
  return { ...request, content };
}

export class ModelExecutor {
  readonly config: Config;
  readonly routes: Config['profiles'][string];
  private current: ModelBindings;
  private readonly stateObservers = new Set<(state: AvailabilityChange) => void>();
  private readonly providerChanged = (source:ModelBindings, state: AvailabilityChange) => {
    if (source===this.current) for (const observer of this.stateObservers) observer(state);
  };

  onAvailability(observer:(state:AvailabilityChange)=>void) {
    this.stateObservers.add(observer);
    return ()=>{this.stateObservers.delete(observer);};
  }
  get bindings() { return this.current; }
  private readonly observers = new Set<(event: UsageEvent) => void>();
  // Roles without a timeline can still reuse routing. Only the opaque UUID
  // goes to Pi. Drop inactive entries after one day.
  private readonly sessions = new IdleCache<string,string>(24*hour);
  private readonly seen = new IdleCache<string,true>(24*hour);

  routing(target: ModelTarget, id?: string) {
    if (!id || target.provider !== 'openai-codex') return;
    const mode = this.seen.peek(id) ? ('reused' as const) : ('first' as const);
    this.seen.set(id,true);
    return mode;
  }

  session(role: AgentRole | 'drawText', scope?: string, member?: string) {
    if (!scope) return undefined;
    const key = JSON.stringify([role, scope, member]);
    const id = this.sessions.peek(key) ?? this.persistentSession?.(key) ?? randomUUID();
    this.sessions.set(key,id);
    return id;
  }

  constructor(
    config: Config,
    profile: string,
    providers: Providers,
    log?: (event: UsageEvent) => void,
    selection?: PiSelection,
    private readonly persistentSession?: (key: string) => string,
  ) {
    const routes = config.profiles[profile];
    if (!Object.hasOwn(config.profiles, profile) || !routes)
      throw new BridgeError('UNKNOWN_PROFILE', 'Unknown profile.');
    this.config = config;
    this.routes = routes;
    this.current = new ModelBindings(routes, providers, selection, this.providerChanged);
    if (log) this.onUsage(log);
  }

  refreshPi(selection: PiSelection, providers: Providers) {
    const next = new ModelBindings(this.routes, providers, selection, this.providerChanged);
    this.current.retire();
    this.current = next;
  }

  get ready() { return this.current.ready; }
  availableModels(signal: AbortSignal) { return this.current.availableModels(signal); }
  roleReady(role: AgentRole) { return this.current.roleReady(role); }
  assigned(role: AgentRole, fallback: ModelTarget) { return this.current.assigned(role, fallback); }

  onUsage(observer: (event: UsageEvent) => void) {
    this.observers.add(observer);
  }

  publish(event: UsageEvent) {
    const turnId=currentTurnId();
    if (turnId) event={...event,turnId};
    for (const observer of this.observers) observer(event);
  }

  // The retry boundary is one inference and its pure validator. Dispatch,
  // history mutation, retrieval, persistence and delivery all remain outside.
  async run<T>(
    target: ModelTarget,
    original: ModelRequest,
    validate: (result: ModelResult, attempt: number) => T,
    options: RunOptions = {},
  ): Promise<T> {
    const { role, signal } = original;
    const bindings = this.current;
    target = bindings.assigned(role, target);
    let retryCause: string | undefined;
    const retryLimit = options.outputRetries ?? (role === 'interest' ? this.config.gateOutputRetries : this.config.outputRetries) ?? 1;
    let request = original;
    let outputRetries=0, connectionRetries=0;
    for (let attempt = 1; ; attempt++) {
      signal.throwIfAborted();
      const provider = bindings.require(role, target.provider,target.model);
      options.beforeAttempt?.(attempt);
      const routing = this.routing(target, request.cacheSessionId);
      const started = performance.now();
      let usage: ModelResult['usage'];
      let historyPrefix: ModelResult['historyPrefix'];
      let voiceDeclared: boolean | undefined;
      let failure: unknown;
      let retryDelayMs: number | undefined;
      let correctOutput=false;
      let failed = true;
      try {
        const result = await provider.complete(request, target);
        usage = result.usage;
        historyPrefix = result.historyPrefix;
        if (request.tools?.some(t=>t.name==='reply_voice')) voiceDeclared=result.declaredTools?.includes('reply_voice');
        signal.throwIfAborted();
        if (result.toolCall && (result.text || !request.tools?.some(tool => tool.name === result.toolCall?.name)))
          throw new BridgeError('INVALID_MAIN_SCHEMA','Unexpected tool call.');
        if (!result.toolCall && !result.text?.trim()) throw new BridgeError('EMPTY_RESPONSE', 'Model returned empty output.');
        const value = validate(result, outputRetries+1);
        // Preserve validation failures from the original request, but never
        // publish a successful result from a retired binding.
        if (bindings!==this.current) throw new BridgeError('TOOL_POLICY_CHANGED','Model binding changed.');
        failed = false;
        return value;
      } catch (err) {
        failure = err;
        if (err instanceof BridgeError) {
          usage ??= err.usage;
          if (err instanceof TruncatedCompletion) historyPrefix=err.historyPrefix;
          // An optional reviewer may use a different model on the same
          // provider. Its outage must not suspend the chat delivery path.
          if (bindings===this.current && !signal.aborted) {
            correctOutput=role!=='outbound' && role!=='personality' &&
              !original.webSearch && outputErrors.has(err.code) && outputRetries < retryLimit;
            if (correctOutput) retryDelayMs=0;
            else if (!usage) retryDelayMs=connectionDelay(err, original, connectionRetries, this.config.connectionRetries ?? 2);
            if (retryDelayMs===undefined && role!=='outbound' && role!=='stt') {
              bindings.noteFailure(target.provider, err.code, err.transport, role,target.model);
            } else {
              bindings.noteBackoff(target.provider,err.code,err.transport,retryDelayMs);
            }
          }
        }
      } finally {
        options.record?.(usage);
        const event = {
          role,
          task: options.task,
          routing,
          target,
          failed,
          attempt,
          retryCause,
          ...(failed && {failureCode:signal.aborted ? 'CANCELLED' : failure instanceof BridgeError ? failure.code : 'MODEL_ERROR'}),
          ...(failure instanceof GateOutputError && !signal.aborted && {gateIssue:failure.issue}),
          ...(failure instanceof BridgeError && failure.transport && {transport:failure.transport}),
          ...(retryDelayMs!==undefined && {retryDelayMs}),
          gateGroup: options.gateGroup,
          durationMs: Math.round(performance.now() - started),
          ...(historyPrefix && {historyPrefix}),
          ...(voiceDeclared !== undefined && {voiceDeclared}),
          usage,
        };
        this.publish(event);
      }
      signal.throwIfAborted();
      if (bindings !== this.current || !(failure instanceof BridgeError)) throw failure;
      if (retryDelayMs===undefined) throw failure;
      if (!correctOutput) {
        // A connection retry preserves the exact prompt, including any prior
        // format correction. No gate, tool or delivery is replayed here.
        connectionRetries++;
        retryCause=failure.code;
        await sleep(retryDelayMs, undefined, {signal});
        if (bindings!==this.current) throw failure;
        continue;
      }
      // Only an actual truncation warrants reserving extra gate output.
      // Formatting errors and network retries keep their original limit.
      if (role==='interest' && failure.code==='INCOMPLETE' && target.maxTokens<512)
        target={...target,maxTokens:Math.min(512,target.maxTokens*2)};
      outputRetries++;
      retryCause = failure.code;
      request = corrected(original, failure.code, failure instanceof GateOutputError
        ? gateCorrection(failure.issue, outputRetries === retryLimit)
        : options.retryHint);
    }
  }
}
