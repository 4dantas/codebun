import { memoryT } from "../../i18n/memory";
import { z } from "zod";
import type { Coordinator } from "../../application/coordinator";
import { memoryStore } from "../memory/context";
export const memoryScopeSchema = {
  scope: z.enum(["project", "user"]).default("project"),
  root_id: z.string().optional(),
};
export const rememberSchema = z.object({
  ...memoryScopeSchema,
  summary: z.string().trim().min(1).max(240),
  body: z.string().max(16_000).default(""),
});
export const recallSchema = z.object({
  ...memoryScopeSchema,
  query: z.string().max(1000).default(""),
});
export const forgetSchema = z.object({
  ...memoryScopeSchema,
  id: z.string().uuid(),
});
export function memoryRequest(
  core: Coordinator,
  actorId: string,
  method: string,
  params: unknown,
) {
  const actor = core.actor(actorId);
  const schema =
    method === "remember"
      ? rememberSchema
      : method === "recall"
        ? recallSchema
        : forgetSchema;
  const parsedParams = schema.parse(params);
  if (
    method !== "recall" &&
    (core.conversation.mode === "plan" || actor === core.attendant)
  )
    throw new Error(memoryT("readOnly"));
  const store = memoryStore(
    core,
    parsedParams.scope,
    parsedParams.root_id ?? actor.task?.rootId,
  );
  if (method === "remember") {
    const note = rememberSchema.parse(params);
    return store.remember(note.summary, note.body, core.conversation.id);
  }
  if (method === "forget") {
    store.forget(forgetSchema.parse(params).id);
    return { forgotten: true };
  }
  return store.recall(recallSchema.parse(params).query);
}
