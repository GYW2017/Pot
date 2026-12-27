import type { ServicePlugin } from '../../../harness/service-plugin.js';
import profile from './profile.js';

export default {
  id:profile.id,
  search:(_,__,models)=>tools=>models.agentModels?.web.searchPlugin===profile.id ? tools.search : undefined,
} satisfies ServicePlugin;
