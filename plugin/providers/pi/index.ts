import type { ServicePlugin } from '../../../harness/service-plugin.js';

// Operator-facing binding. The matching provider adapter is selected inside Pi.
export default {
  id:'pi',defaultFor:['draw','search'],
  search:()=>tools=>tools.search,
  draw:(_,models)=>({create:()=>models.drawingProvider()}),
} satisfies ServicePlugin;
