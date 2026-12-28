import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

// Host-only correlation. Never use the trace as a conversation or model cache key.
const turns = new AsyncLocalStorage<string>();

export function newTurnId(): string { return randomUUID(); }
export function currentTurnId() { return turns.getStore(); }
export function inTurn<T>(id: string, run: () => T): T { return turns.run(id, run); }
