import { z } from 'zod';

export const toolName = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_.-]{0,63}$/);
export const toolSpecSchema = z.strictObject({
  name: toolName,
  description: z.string().min(1).max(1024),
  parameters: z.looseObject({type:z.literal('object')}),
});
export const maxTurnTools = 32;
export const toolSpecs = z.array(toolSpecSchema).min(1).max(maxTurnTools)
  .refine(list => new Set(list.map(t => t.name)).size === list.length);
export const toolCallSchema = z.strictObject({
  name: toolName, arguments: z.record(z.string(),z.unknown()),
  // Visible text returned alongside a single native call. It is never an
  // independent reply or another action.
  accompanyingText:z.string().max(256).optional(),
});
export type ToolSpec = z.infer<typeof toolSpecSchema>;
export type ToolCall = z.infer<typeof toolCallSchema>;

// Only the isolated TaskAgent may replay completed call/result pairs.
// They are not chat messages and are never written to a group timeline.
export const taskStep=z.strictObject({
  id:z.string().min(1).max(512),name:toolName,arguments:z.record(z.string(),z.json()),
  text:z.string().max(8192),isError:z.boolean(),
});
export type TaskStep=z.infer<typeof taskStep>;
