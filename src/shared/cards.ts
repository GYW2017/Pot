// A bounded copy of the card tree. Only a conversation-scoped consumer can
// read the data. Logging a Message must not serialize third-party metadata.
export type CardValue = string | number | boolean | null | readonly CardValue[] | CardFields;
export interface CardFields { readonly [key:string]: CardValue }

const publicTypes=new Set(['tuwen','feed','miniapp','video_share','music_together','picture']);

export class ParsedCard {
  readonly #data:CardFields;
  constructor(readonly format:'ark_data'|'ark'|'legacy', data:CardFields, readonly clipped:boolean) {
    this.#data=data;
    Object.freeze(this);
  }

  get data() { return this.#data; }
  get type() { return this.string('ark_type'); }
  get publicSummaryAllowed() { return !!this.type && publicTypes.has(this.type); }
  get name() { return this.string('ark_name'); }
  get prompt() { return this.string('prompt'); }
  get fields():CardFields|undefined {
    const fields=this.#data.fields;
    return fields && typeof fields==='object' && !Array.isArray(fields) ? fields as CardFields : undefined;
  }
  private string(key:string) {
    const value=this.#data[key];
    return typeof value==='string' ? value : undefined;
  }
  toJSON() { return {format:this.format,clipped:this.clipped}; }
}
