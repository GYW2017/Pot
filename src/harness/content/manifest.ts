// These are registration defaults, never the live operator settings.
export interface ContentManifest {
  id:string;
  label:string;
  instance:string;
  hint?:string;
  editor?:'http-image';
  aliases?:readonly string[];
  autoInstall?:boolean;
  resolve?:readonly ('image'|'detail'|'card'|'document'|'audio')[];
  send?:readonly ('image'|'audio'|'document')[];
  roles?:Partial<Record<'image'|'detail'|'audio',string>>;
}
