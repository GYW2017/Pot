// The host normalizes audio/pcm to signed 16-bit LE mono, 16 kHz after
// authorization. Providers never receive QQ URLs, IDs or credentials.
export type AudioSource={id:string;url:string;size?:number};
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
  accepts?(request:AudioAnalysisRequest):boolean;
  analyze(request:AudioAnalysisRequest, signal:AbortSignal): Promise<AudioAnalysis>;
}
