// Safe to load in the host. Transport and credentials stay inside Pi.
export type SearchProfile={
  id:string;
  label:string;
  provider:string;
} & ({mode:'hosted';instruction:string}|{mode:'direct';legacy?:boolean});
