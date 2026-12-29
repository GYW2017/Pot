// Storage and repeat tests supply a separate synthetic original-image review.
// End-to-end recognition tests use the actual configured plugin.
export function verdict(sticker,overrides={}) {
  return {subject:'白猫',visual:'画面中的白猫正用两只前爪捂住脸',lettering:null,
    meaning:'用挡住脸的动作回应对方',clear:true,standalone:true,safe:true,suitable:true,sticker,...overrides};
}

export function learnReviewed(library,message,bytes,candidate,allowed) {
  return library.learn(message,bytes,candidate,allowed,async()=>verdict(candidate.sticker));
}
