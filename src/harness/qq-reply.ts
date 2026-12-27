import { channelFor } from '../shared/channel.js';

// Reserve five seconds for the final upload and send. Other transports do
// not share QQ's passive reply window.
export function passiveUntil(groupId: string, timestamp: number) {
  const window=channelFor(groupId).passiveWindowMs;
  if (window) return Math.min(timestamp, Date.now()) + window - 5000;
}

// Choose a route once, immediately before submitting a background result.
// A missing/ambiguous transport receipt never triggers a second send.
export function resultTarget(group:string,id:string,at:number,reference?:string,sequence:1|2=2) {
  const window=channelFor(group).passiveWindowMs;
  const passiveDeadline=window && Math.min(at,Date.now())+window;
  if (passiveDeadline && Date.now()>=passiveDeadline) return {proactive:true as const,taskOrigin:id};
  return {replyToId:id,sequence,...(reference && {reference}),...(passiveDeadline && {passiveDeadline})};
}
