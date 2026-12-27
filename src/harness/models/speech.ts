import type { SpeechInvocation } from '../../shared/speech-plugin.js';
import { redactCredentials } from '../../shared/sensitive-text.js';
import type { ModelExecutor } from './executor.js';

// The host owns metering, deadlines and output safety. A trusted content
// plugin supplies its own model requirements and transcription instructions.
export function createSpeechModel(engine:Pick<ModelExecutor,'run'|'config'>) {
  return (audioPcm:Buffer,signal:AbortSignal,job:SpeechInvocation)=>engine.run(
    job.target,
    {role:'stt',audioPlugin:job.plugin,audioPcm,signal,timeoutMs:engine.config.timeoutMs,
      system:job.instruction,content:job.question},
    result=>redactCredentials(result.text).replace(/[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]+/gu,' ').trim(),
    {outputRetries:0},
  );
}
