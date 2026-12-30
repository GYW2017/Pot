import { z } from 'zod';

export const previewEdge=z.int().min(0).max(4096).refine(n=>n===0 || n>=256);
const ratio=z.number().min(0).max(1);
export const imageRegion=z.strictObject({
  x:ratio.lt(1),y:ratio.lt(1),width:ratio.positive(),height:ratio.positive(),
}).refine(r=>r.x+r.width<=1 && r.y+r.height<=1);
export type ImageRegion=z.infer<typeof imageRegion>;
