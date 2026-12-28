import { z } from 'zod';
import { maxBackgroundRequests,maxVisionRequests,workerCeiling,mediaCeiling } from '../../shared/model-contract.js';

// Admission and execution are independent. Older local configurations
// inherit defaults without rewriting the file or cancelling accepted jobs.
export const taskLimits=z.strictObject({
  parallel:z.int().min(1).max(workerCeiling).default(maxBackgroundRequests),
  external:z.int().min(1).max(workerCeiling).default(2),
  media:z.int().min(1).max(mediaCeiling).default(maxVisionRequests),
  maxJobs:z.int().min(1).max(128).default(8),
  maxPerGroup:z.int().min(1).max(128).default(3),
  maxWaiting:z.int().min(0).max(128).default(6),
  connections:z.int().min(1).max(64).default(8),
  perService:z.int().min(1).max(64).default(4),
  reuseTurns:z.int().min(1).max(128).default(16),
});
export type TaskLimits=z.infer<typeof taskLimits>;
