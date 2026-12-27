// Reserved input contract only. Sources are supplied by the host after
// authorization. Providers never receive QQ URLs, IDs or credentials.
export interface AudioAnalysisRequest {
  readonly data: Uint8Array;
  readonly mediaType: string;
  readonly task: 'transcribe' | 'describe';
  readonly language?: string;
  readonly question?: string;
}

export type AudioAnalysis =
  | { status:'ok'; text:string; language?:string }
  | { status:'unsupported' | 'unavailable' };

export interface AudioAnalysisProvider {
  supports(mediaType:string, task:AudioAnalysisRequest['task']): boolean;
  analyze(request:AudioAnalysisRequest, signal:AbortSignal): Promise<AudioAnalysis>;
}
