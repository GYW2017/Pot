import { sharedText } from '../shared/content.js';
import { pagesIn, shareTarget } from '../shared/urls.js';
export { shareTarget };
import type { Message } from './contracts.js';

export function shareLinks(triggers:readonly Message[]) {
  return [...new Set(triggers.filter(m=>!m.isSelf && !m.clipped)
    .flatMap(m=>pagesIn(sharedText(m))).filter(url=>!!shareTarget(url)))].slice(0,6);
}
