import type { ServicePlugin } from '../../../harness/service-plugin.js';

const id='chatgpt-image';
export default {
  id,
  draw:(_,models)=>({create:()=>models.agentModels?.draw.drawingPlugin===id ? models.drawingProvider() : undefined}),
} satisfies ServicePlugin;
