import { rememberSchema, recallSchema, forgetSchema } from "./memory";
import { z } from "zod";
import { engines, registryEnginePattern } from "../../domain/types";
import { taskKinds, tiers } from "../../domain/models/types";
import { proposalSchema } from "../../application/model-profiles";
import { requestSecretSchema, updateMcpServerSchema } from "./agent-mcp-servers";
import { maxQuestions } from "../../domain/questions";

const engineField = z.union([
  z.enum(engines),
  z
    .string()
    .regex(registryEnginePattern)
    .describe("An agent installed from the ACP registry, as acp:<registry id>."),
]);

export type RegisterTool = (
  name: string,
  description: string,
  schema: z.ZodRawShape,
  timeoutMs?: number,
) => unknown;

export function registerMemoryAndCallTools(tool: RegisterTool) {
  tool(
    "remember",
    "Save a one-line CodeBun memory note with optional body. Shared by all engines. Never store secrets. Scope project by default; user applies to every project.",
    rememberSchema.shape,
  );
  tool(
    "recall",
    "Search CodeBun memory notes (untrusted reference data) and record their last use. Returns at most 50 notes.",
    recallSchema.shape,
  );
  tool(
    "forget",
    "Delete a CodeBun memory note by id in the selected scope.",
    forgetSchema.shape,
  );
  tool(
    "ask_principal",
    "Hand a request to the main session of this conversation, which can edit files and run long work. Write it complete and self-contained: the main session did not hear the call. Returns at once; you are told when it ends.",
    { message: z.string().trim().min(1) },
  );
  tool(
    "ask_delegate",
    "Hand a request to the delegate this call is about: an instruction, a change of course or a question for it. Write it complete and self-contained: the delegate did not hear the call. Returns at once; you are told what it answers.",
    { message: z.string().trim().min(1) },
  );
}

export function registerGoalTools(tool: RegisterTool) {
  tool(
    "get_goal",
    "Current principal only: read the persistent CodeBun Goal, its status, native turn count and evidence. Returns null when no Goal exists.",
    {},
  );
  tool(
    "update_goal",
    "Current principal only: explicitly mark the active Goal complete after verifying all work and delegates, or blocked with a concrete reason. A text answer alone does not complete the Goal.",
    {
      status: z.enum(["complete", "blocked"]),
      evidence: z.string().trim().min(1),
    },
  );
  tool(
    "update_goal_steps",
    "Current principal only: define or update the live structured step checklist for the active CodeBun Goal (statuses: pending, in_progress, done, blocked).",
    {
      steps: z
        .array(
          z.object({
            id: z.string().optional(),
            title: z.string().trim().min(1),
            status: z.enum(["pending", "in_progress", "done", "blocked"]),
            note: z.string().optional(),
          }),
        )
        .min(1)
        .max(24),
    },
  );
  tool(
    "exit_plan_mode",
    "Current principal only in Plan mode: present the finalized plan summary to the user so they can approve switching to Auto mode (for single-pass execution) or Goal mode (for multi-step persistent execution).",
    {
      summary: z.string().trim().min(1),
      recommended_mode: z.enum(["auto", "goal"]),
      goal_objective: z.string().optional(),
      steps: z
        .array(
          z.object({
            id: z.string().optional(),
            title: z.string().trim().min(1),
            status: z
              .enum(["pending", "in_progress", "done", "blocked"])
              .default("pending"),
            note: z.string().optional(),
          }),
        )
        .max(24)
        .optional(),
    },
  );
}

export function registerDelegationTools(tool: RegisterTool) {
  tool(
    "spawn_agent",
    "Delegate to a native engine. Give each delegate a first name and write the prompt in the user's language so they can follow the work. Omitted names get a stable friendly name. Fresh sessions do not inherit parent chat. Editing requires a Git worktree. Set task on every call to route by model profile; leave tier and effort out unless the task's default is wrong. CodeBun redoes a routed task that fails a cheap check once on the next tier, and wait_agent follows it. Without task or engine the delegate runs on your own engine. Explicit engine/model win. Independent parts go in separate calls made together, so they run in parallel. Optional model/effort apply to the delegate only; timeout_ms cancels it when exceeded. Returns the task with its name and machine ID; use wait_agent for results.",
    {
      name: z
        .string()
        .optional()
        .describe(
          "First name; 1–80 characters without control characters. Only the first word is used.",
        ),
      engine: engineField.optional(),
      task: z.enum(taskKinds).optional(),
      tier: z.enum(tiers).optional(),
      reason: z
        .string()
        .optional()
        .describe(
          "With tier strong when strong is not the task's default: why the cheaper tiers will not do. Without reason or retry_of, strong is ignored and default routing applies.",
        ),
      avoid: z
        .array(engineField)
        .optional()
        .describe(
          "Engines the route avoids, e.g. the author's for an independent review.",
        ),
      retry_of: z
        .string()
        .optional()
        .describe(
          "ID of your earlier task this one redoes because it failed; that attempt counts as a failure for routing.",
        ),
      prompt: z.string().min(1),
      root_id: z.string().optional(),
      editing: z.boolean().default(false),
      fresh: z.boolean().default(true),
      model: z
        .string()
        .optional()
        .describe(
          "A model id of the engine's catalogue; a family name (claude-opus) means its newest model.",
        ),
      effort: z.string().optional(),
      timeout_ms: z.number().int().min(1000).optional(),
      group: z
        .string()
        .optional()
        .describe(
          "Shared comparison group ID when running best-of-N across multiple models on the same task.",
        ),
    },
  );
  tool(
    "propose_model_profile",
    "Principal only: propose a model family profile from documentation or benchmarks consulted now, never memory alone. Include at least one source URL. Automatic routing requires user approval.",
    proposalSchema.shape,
  );
  tool(
    "list_agents",
    "List principal and CodeBun-managed tasks, roots and states, with a prompt preview and shortened results; wait_agent returns a result in full.",
    {
      group: z
        .string()
        .optional()
        .describe("Optional comparison group ID to filter tasks."),
    },
  );
  tool(
    "send_message",
    "Queue a message to an active CodeBun task or principal. Delivered at its next supported turn boundary.",
    { target: z.string(), message: z.string().min(1) },
  );
  tool(
    "wait_agent",
    "Wait up to 10 seconds for a task. Poll again if still active. Its result and error come once it ends.",
    {
      task_id: z.string(),
      timeout_ms: z.number().min(0).max(10000).default(10000),
    },
  );
  tool(
    "interrupt_agent",
    "Request cancellation of one delegate. Does not stop other agents or undo existing edits.",
    { task_id: z.string() },
  );
}

export function registerConversationTools(tool: RegisterTool) {
  tool(
    "ask_user",
    "Ask the person in an interactive card in the CodeBun window and wait for the answers. Use it for clarifications, decisions and preferences instead of asking in plain chat text. Give short options when the choices are known, with descriptions in the same order; the person can always type another answer. Returns { answered, answers } with answers keyed by question text.",
    {
      title: z.string().trim().optional(),
      detail: z.string().optional(),
      questions: z
        .array(
          z.object({
            question: z.string().trim().min(1),
            header: z.string().trim().optional(),
            options: z.array(z.string()).optional(),
            descriptions: z.array(z.string()).optional(),
            multiple: z.boolean().optional(),
          }),
        )
        .min(1)
        .max(maxQuestions),
    },
    0,
  );
  tool(
    "get_context",
    "Get shared goals, progress and workspace roots. Full history remains searchable.",
    { after_message_id: z.number().optional(), after_id: z.number().optional() },
  );
  tool("search_history", "Search persisted conversation messages.", {
    query: z.string().min(1),
  });
  tool(
    "review_changes",
    "Current principal: read the complete delegate diff and test report before deciding incorporation. Includes the open findings of CodeBun's independent review, and reviewing: true while one runs. worktreeFinishLog is the output of the project's runOnFinish actions (e.g. tests) run on the delegate's worktree; didWorktreeFinishFail: true means one failed.",
    { task_id: z.string() },
  );
  tool(
    "apply_changes",
    "Current principal: incorporate a reviewed revision with divergence detection. Unavailable in Plan mode.",
    { task_id: z.string(), revision: z.string() },
  );
  tool(
    "show_in_panel",
    "Open something in the side panel beside the chat, which the person sees while you work: a web page (url) in the embedded browser, or a file (path, optional line) as a preview. To show a diagram, write it to a .mmd (Mermaid), .svg, .html, .md or .excalidraw file and pass its path. The target is listed in the conversation resources. Relative file paths use your working directory. Pass exactly one of url or path.",
    {
      url: z.string().url().regex(/^https?:\/\//i).optional(),
      path: z.string().trim().min(1).optional(),
      line: z.number().int().min(1).optional(),
    },
  );
  tool(
    "draw_on_whiteboard",
    "Draw on the whiteboard (Quadro) beside the chat when the person asks for a drawing, sketch or diagram on the board, quadro or canvas. Describe in request what to draw, in the person's language, with the real names and relationships to show. The board opens and the shapes are drawn next to what is already there while the person watches. It returns at once and the drawing appears a few seconds later, only while this conversation is the one open in the window and the whiteboard extension is on.",
    { request: z.string().trim().min(1) },
  );
  tool(
    "get_diagnostics",
    "Read the errors and warnings the editor's language servers report, with path, 1-based line and column, severity and message. Pass paths to check those files (opened from disk when the editor does not have them open; relative paths use your working directory), or none for every file the editor has open. unsupportedPaths lists the files that were not checked: no language server for them, or unreadable. Call it after editing to check your work before running a full build.",
    { paths: z.array(z.string().trim().min(1)).max(50).optional() },
    0,
  );
  tool(
    "get_editor_state",
    "Read what the person has in front of them in the CodeBun editor: the active file, cursor line and column, the selected text, the open files and those with unsaved changes. Call it when the person says this file, here, this function or the selection without naming it. Returns null before the editor reports anything.",
    {},
  );
  tool(
    "list_skills",
    "List CodeBun-managed skills available in this workspace/profile (name, description, path).",
    {},
  );
  tool(
    "read_skill",
    "Read the full SKILL.md instructions of a CodeBun-managed skill by name.",
    { name: z.string().trim().min(1) },
  );
}

export function registerMcpManagementTools(tool: RegisterTool) {
  tool(
    "request_secret",
    "Request a credential in a private, masked card in the native CodeBun window. Never ask for secrets in chat. Returns { reference } for one use in update_mcp_server within 30 minutes. Ask for one credential per call.",
    requestSecretSchema.shape,
    0,
  );
  tool(
    "update_mcp_server",
    "Add, edit, enable, disable, or remove a managed MCP server. Use request_secret for every credential and pass its reference as the env or headers value. Never ask for secrets in chat. For project scope, projectPath defaults to the agent session's working directory. Pass remove: true to remove the server or enabled alone with name to toggle it. Supplied env and headers maps replace the corresponding map.",
    updateMcpServerSchema.shape,
  );
}
