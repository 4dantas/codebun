import type { Feature, Scene } from "../../features";

function show(kind: Extract<Scene, { kind: string }>["kind"], title: string, ...lines: string[]): Scene {
  return { kind, title, lines };
}

function capture(screen: string, alt: string): Scene {
  return { screen, alt };
}

export const features: Feature[] = [
  {
    slug: "orchestration", name: "Multi-agent orchestration", group: 0, icon: "Layers",
    headline: "One prompt drives a whole team.",
    description: "Give one lead agent the job. Follow the code, tests and documentation as other agents work in parallel.",
    guide: "docs/reference.md#delegation-and-changes",
    steps: [
      ["Split the work", "A $50 coupon on a $30 cart produces a negative total. The lead assigns the fix, the caller audit and the docs to separate agents.", show("team", "Fix the coupon cap", "Bento · Fix cartTotal and add a test", "Rosa · Check every caller", "Nico · Update the pricing guide")],
      ["Follow each agent", "Open the Orchestrator to see which files the agents are reading and where they are making changes.", capture("orchestrator-tree", "The lead agent and two delegates working on the shop project")],
      ["Review the handoff", "A fresh reviewer catches two edge cases. The lead checks the corrected diff and test output before applying the changes.", show("tasks", "Coupon cap · ready for review", "Discount limited to subtotal", "10 tests passed", "2 review findings resolved")],
    ],
    tip: "Give each editing agent its own files. If the work depends on a new interface, let the first agent finish that interface before the next one starts.",
  },
  {
    slug: "smart-routing", name: "Smart model routing", group: 0, icon: "Sparkles",
    headline: "Match the model to the job.",
    description: "Let CodeBun choose among connected models using task type, price, available quota and delivery history.",
    guide: "docs/model-profiles.md",
    steps: [
      ["Inspect the profiles", "A profile describes the kinds of work a model can take and its effort tier.", capture("model-profiles", "Model profiles showing tiers and supported task types")],
      ["Route a quick edit", "A file rename can use the fast tier. CodeBun compares eligible models and their remaining capacity.", show("tree", "Rename a test fixture", "Task · quick", "Tier · fast", "Assignment · Haiku")],
      ["Trace a hard bug", "A debugging task starts in the strong tier. Previous delivery outcomes can influence the final choice.", show("tree", "Trace a checkout race", "Task · debug", "Tier · strong", "Assignment · Opus")],
    ],
    tip: "Name a specific model when you need it. Automatic routing applies when you leave the choice open.",
  },
  {
    slug: "worktrees", name: "Parallel worktrees", group: 0, icon: "Layers",
    headline: "Separate edits from the start.",
    description: "Run parallel edits in separate Git worktrees while your local changes stay in place.",
    guide: "docs/reference.md#delegation-and-changes",
    steps: [
      ["Capture local changes", "Start with an unfinished checkout page. Each editing delegate gets a snapshot that includes the changes already on disk.", show("branches", "shop-example · main", "Local changes|checkout.tsx|Original working tree", "Bento|src/cart/total.ts|Code and regression tests", "Nico|docs/pricing.md|Coupon policy")],
      ["Inspect a delivery", "Check which files changed in one worktree and examine the patch before bringing it back.", capture("delegate-changes", "An agent’s worktree, commits and changed files")],
      ["Apply the patch", "CodeBun backs up the destination and uses a three-way merge to reconcile the accepted edits with your current files.", show("diff", "src/cart/total.ts", "- const discount = coupon.value", "+ const discount = Math.min(", "+   coupon.value, subtotal", "+ )")],
    ],
    tip: "A worktree separates file edits. Shell commands and connected tools can still affect the host. Use repositories and agents you trust.",
  },
  {
    slug: "code-review", name: "Independent code review", group: 0, icon: "Search",
    headline: "Give every diff a fresh reader.",
    description: "An independent agent checks a delegate’s patch without seeing the conversation that produced it.",
    guide: "docs/reference.md#independent-review",
    steps: [
      ["Read the patch", "The first change caps a coupon at the subtotal. A reviewer checks how that change affects shipping.", show("diff", "src/cart/total.ts", "- return subtotal - coupon.value", "+ const cut = Math.min(coupon.value, subtotal)", "+ const total = subtotal - cut", "+ return total + shippingFor(total)")],
      ["Trace the findings", "The review flags a shipping threshold and a missing test for a coupon worth exactly the subtotal. Both findings stay visible after resolution.", capture("review-findings", "Two resolved findings about shipping and coupon equality")],
      ["Verify the fix", "The corrected version bases shipping on the original subtotal. The lead can inspect the final patch before accepting it.", show("diff", "src/cart/total.ts", "  const total = subtotal - cut", "- return total + shippingFor(total)", "+ return total + shippingFor(subtotal)")],
    ],
    tip: "Put repository-specific checks in REVIEW.md. CodeBun prefers a different engine and model family for the review when available.",
  },
  {
    slug: "agent-handoff", name: "Agent handoff", group: 0, icon: "History",
    headline: "Change the lead mid-project.",
    description: "Switch engines between turns and carry the saved context into the next part of the conversation.",
    guide: "docs/reference.md#native-agents",
    steps: [
      ["Start with Claude", "Ask the first lead to locate the defect and send an agent to check the callers.", show("chat", "Claude Code", "Where does the total go negative?", "cartTotal subtracts the full coupon. Rosa is checking its callers.")],
      ["Switch leads", "At the end of the turn, select another engine. The active delegate can finish its work during the handoff.", show("tree", "Conversation handoff", "Claude Code · previous turn", "Rosa · still checking callers", "Codex · new lead")],
      ["Continue the task", "The next lead can use the saved context to work on the fix without asking you to describe the bug again.", show("chat", "Codex", "Cover the boundary case too.", "I’ll test a coupon equal to the subtotal and one larger than it.")],
    ],
    tip: "Switching between logins of the same provider starts a separate conversation. Use an engine handoff to continue this one.",
  },
  {
    slug: "goal-mode", name: "Goal mode", group: 0, icon: "Check",
    headline: "Define what done means.",
    description: "Follow a goal through planning, implementation and verification with an explicit outcome.",
    guide: "docs/reference.md#modes-and-native-reasoning-controls",
    steps: [
      ["Choose Goal", "Plan lets you explore, Auto handles a single task and Goal tracks a result across turns.", capture("mode-menu", "The composer’s Plan, Auto and Goal choices")],
      ["Set acceptance criteria", "Give the agent an observable target. Here the cart must never show a negative amount after a coupon.", show("chat", "Goal · checkout", "Fix negative totals and prove both boundaries pass.", "I’ll reproduce the bug, cap the discount and run the cart tests.")],
      ["Check the evidence", "A completed goal records verification. A missing dependency can leave it blocked with a reason.", show("tasks", "Goal complete", "Reproduced the negative total", "Added both boundary cases", "bun test · 10 passed")],
    ],
    tip: "Include a command or a visible outcome in the goal so the final report can show exactly how the work was checked.",
  },
  {
    slug: "usage", name: "Usage & quotas", group: 1, icon: "History",
    headline: "See the next reset coming.",
    description: "Check usage windows across connected accounts before you start another long task.",
    guide: "docs/reference.md#account-usage",
    steps: [
      ["Check accounts", "Open Usage or send /usage to query the connected providers without using a model turn.", capture("usage-limits", "Usage windows for Codex, Claude Code and Antigravity")],
      ["Compare headroom", "Read the remaining quota for each available window. Percentages belong to the provider that reported them.", show("bars", "Remaining quota", "Codex|68", "Claude Code|32", "Antigravity|84")],
      ["Plan the next run", "Check reset times before assigning long tasks. You can switch the lead between turns.", show("tree", "Next reset · local time", "Claude Code · 14:30", "Codex · 16:00", "Antigravity · 18:15")],
    ],
    tip: "Providers expose different usage windows. Compare the reset time as well as the percentage before making a choice.",
  },
  {
    slug: "analytics", name: "Session analytics", group: 1, icon: "Search",
    headline: "Find where the time went.",
    description: "Break a session down by phase, agent and outcome. Trace repeated failures back to the conversation.",
    guide: "desktop/README.md#session-analysis",
    steps: [
      ["Read the timeline", "Analyze a session to see how its time was split between planning, editing and verification.", show("bars", "Share of session time", "Planning|15", "Editing|55", "Commands|30")],
      ["Compare agents", "Compare recorded token use, durations and delivery outcomes for agents working on the same task.", show("tree", "Checkout · token usage", "Bento · 8,400 tokens", "Rosa · 3,200 tokens", "Iris · 4,600 tokens")],
      ["Locate a delay", "Open a flagged event to see the original transcript entry and whether a later attempt recovered.", show("terminal", "Test history", "$ bun test cart", "FAIL  coupon equals subtotal", "$ bun test cart", "PASS  10 tests")],
    ],
    tip: "The timeline and problem list come from stored events. Generate an agent reading separately when you want an interpretation.",
  },
  {
    slug: "memory", name: "Shared memory", group: 1, icon: "Layers",
    headline: "Keep decisions across sessions.",
    description: "Save a project convention once so other agents can find it in a later conversation.",
    guide: "desktop/README.md#shared-memory",
    steps: [
      ["Record a decision", "Ask an agent to remember why shipping uses the subtotal before discounts.", show("chat", "Session 1 · Claude Code", "Remember our free shipping policy for this project.", "Saved a project note about the shipping threshold.")],
      ["Check the scope", "Open Memory in Settings to inspect a note and see whether it belongs to one project or all projects.", show("code", "Project memory", "shop-example / Shipping", "Use the original subtotal", "when calculating free shipping.")],
      ["Recall the rule", "A different agent in the project can retrieve the note when writing a regression test.", show("chat", "Session 2 · Codex", "Which subtotal determines shipping?", "The project note says to use the amount before discounts.")],
    ],
    tip: "Keep project-specific conventions in project memory. Use user memory for preferences that apply across repositories.",
  },
  {
    slug: "checkpoints", name: "Checkpoints & recovery", group: 1, icon: "History",
    headline: "Revisit an earlier turn.",
    description: "Compare a saved checkpoint with the current files, restore it and undo the restoration if needed.",
    guide: "docs/interface.md",
    steps: [
      ["Choose a turn", "Open the earlier reply that represents the state you want to inspect.", show("tree", "Checkout history", "Turn 1 · reproduce bug", "Turn 2 · cap coupon", "Turn 3 · change shipping")],
      ["Compare with disk", "The comparison includes saved edits made since the checkpoint, including your own changes.", show("diff", "Turn 2 → current files", "- shippingFor(subtotal)", "+ shippingFor(total)")],
      ["Restore deliberately", "Review affected files and confirm the restoration. Undo is available if you need the newer version again.", show("tasks", "Turn 2 restored", "Compared saved files", "Restored src/cart/total.ts", "Undo available")],
    ],
    tip: "Save any edits you want included in the comparison. Unsaved editor buffers are outside the disk snapshot.",
  },
  {
    slug: "spaces", name: "Spaces & accounts", group: 1, icon: "Layers",
    headline: "Switch projects and accounts together.",
    description: "Organize work and personal projects into spaces and choose which accounts can take tasks in each one.",
    guide: "docs/interface.md",
    steps: [
      ["Group projects", "Move the store and billing projects into Work. Their sessions and groups follow them.", show("tree", "Work", "shop-example", "billing-service", "checkout-design")],
      ["Pick accounts", "Tag additional logins and enable the agents that should be available for chat and delegation in this space.", show("tasks", "Work · enabled accounts", "Claude Code · studio", "Codex · team")],
      ["Switch context", "Open Personal to see its projects and recent conversations. Agents continue working in other spaces.", show("tree", "Personal", "garden-journal", "photo-tools", "Work · 1 pending request")],
    ],
    tip: "Spaces organize access and project lists within the same local database. Use project and session settings to narrow account choices further.",
  },
  {
    slug: "editor", name: "Native code editor", group: 2, icon: "Code2",
    headline: "Stay close to the code.",
    description: "Open the file behind an answer, inspect the implementation and run the test in the same window.",
    guide: "docs/interface.md",
    steps: [
      ["Locate the function", "Start with the total calculation and identify the expression that can produce a negative number.", show("code", "src/cart/total.ts", "export function cartTotal(subtotal, coupon) {", "  return subtotal - coupon.value", "}")],
      ["Inspect the edit", "Read the implementation beside the agent conversation. Language servers can provide diagnostics and navigation.", capture("editor", "CodeBun editor with cart total logic and a test run in the terminal")],
      ["Verify the change", "Run the targeted tests from the terminal and return to the editor to inspect the next caller.", show("terminal", "shop-example", "$ bun test cart", "PASS  exact coupon", "PASS  oversized coupon", "10 tests passed")],
    ],
    tip: "Attach a file or quote a selection to include it in a prompt. Opening a file by itself keeps it out of the draft.",
  },
  {
    slug: "git", name: "Git & source control", group: 2, icon: "Layers",
    headline: "See what will ship.",
    description: "Inspect changes, stage the files you want and commit from the project you’re already working in.",
    guide: "docs/interface.md",
    steps: [
      ["Select a repository", "Choose the shop project in Source Control to see the current branch and modified files.", show("tree", "shop-example · main", "M  src/cart/total.ts", "M  tests/cart.test.ts", "M  docs/pricing.md")],
      ["Review the diff", "Open the regression test and compare the change before you stage it.", capture("source-control", "Source Control displays a test diff and the commit message field")],
      ["Commit the fix", "Stage the implementation and tests together. Keep the documentation change for a separate commit.", show("terminal", "main", "$ git log -1 --oneline", "98f21a5 fix(cart): cap coupons", "$ git status --short", " M docs/pricing.md")],
    ],
    tip: "Check the selected repository before committing. The Source Control folder can differ from the agent’s current working folder.",
  },
  {
    slug: "terminal", name: "Terminal & containers", group: 2, icon: "SquareTerminal",
    headline: "Run the stack beside your chat.",
    description: "Find project commands, run them in a terminal and manage Docker or Podman containers.",
    guide: "docs/interface.md",
    steps: [
      ["Find a command", "The Commands panel reads the project manifest to discover available scripts.", show("code", "package.json · scripts", "dev        vite", "test       bun test", "typecheck  tsc --noEmit")],
      ["Start a dependency", "Check the runtime and port mapping before starting the store’s database container.", show("tree", "Containers · Docker", "shop-db · postgres:16", "localhost:5432 → 5432", "Status · running")],
      ["Watch the output", "Run the test command and follow its output in the project’s terminal.", show("terminal", "shop-example", "$ bun run test", "Database ready", "PASS  checkout integration")],
    ],
    tip: "Switching to another project hides the terminal and leaves its processes running. Return to the original project to pick up the session.",
  },
  {
    slug: "whiteboard", name: "AI whiteboard", group: 2, icon: "Sparkles",
    headline: "Draw the system together.",
    description: "Ask for a diagram in chat and refine the editable shapes on a whiteboard beside the conversation.",
    guide: "docs/interface.md",
    steps: [
      ["Describe the flow", "Start with a drawing request. CodeBun opens the board alongside your chat.", show("chat", "Whiteboard", "Draw the checkout flow on the whiteboard.", "I’ll map the path from the cart to payment.")],
      ["Follow the diagram", "The board can use workspace context to place shapes and connect steps.", show("board", "Checkout", "Cart", "Coupon", "Shipping", "Payment")],
      ["Refine the drawing", "Move a shape, adjust the labels or ask for another pass. The board keeps the individual elements editable.", capture("board-crop", "Editable diagram showing the checkout flow and pricing decisions")],
    ],
    tip: "Use Ctrl+Z on the board to undo the last applied drawing request.",
  },
  {
    slug: "live-browser", name: "Live browser", group: 2, icon: "Globe",
    headline: "Take the mouse when it matters.",
    description: "Watch an agent try a checkout flow, take control of its browser and hand the page back for verification.",
    steps: [
      ["Watch the agent", "A delegate opens the shop and reaches the coupon field. Open its Live card to follow along.", show("browser", "Agent control", "Cart subtotal", "Coupon", "Total")],
      ["Take control", "Try the sample coupon in this preview. In the app, taking control pauses the agent’s browser commands while you interact.", show("browser", "Your control", "Cart subtotal", "Apply $50 coupon", "Total")],
      ["Return control", "The agent can inspect the page again and check that the discount stops at the subtotal.", show("browser", "Agent verification", "Cart subtotal", "Coupon applied", "Total")],
    ],
    tip: "This walkthrough uses a simulated store. In a live session, keep passwords and other sensitive details out of the shared browser.",
  },
  {
    slug: "remote-machines", name: "Remote machines", group: 3, icon: "Globe",
    headline: "Put a second machine to work.",
    description: "Keep the conversation on your computer and send independent jobs to connected machines.",
    steps: [
      ["Connect a machine", "Add a trusted SSH machine or pair a worker, then inspect its available tools and execution slots.", show("workers", "Hybrid · inventory", "Laptop|Local lead|macOS · arm64", "Linux worker|2 free slots|Linux · Bun · Git", "Build host|1 free slot|Linux · Rust · Cargo")],
      ["Distribute jobs", "In Hybrid mode the lead can stay local as eligible jobs run on the available workers.", show("workers", "Hybrid · running", "Laptop|Coordinating|Review incoming deliveries", "Linux worker|Cart tests|bun test cart", "Build host|Packaging|cargo build --release")],
      ["Review deliveries", "Inspect the results and test evidence before applying a remote patch to the local project.", show("tasks", "Returned to laptop", "Cart tests passed", "Build finished", "Patch ready for local review")],
    ],
    tip: "Choose Dedicated when the principal and delegates must run remotely. If no eligible machine is available, the work cannot fall back to your computer.",
  },
  {
    slug: "mobile", name: "Mobile control", group: 3, icon: "Globe",
    headline: "Step away from the desk.",
    description: "Pair a phone over the local network to follow a session and send the next instruction from the same conversation.",
    guide: "docs/interface.md",
    steps: [
      ["Pair the phone", "Open Control from your phone on desktop and scan the QR code with a device on the same network.", show("machines", "Local network", "Desktop · CodeBun open", "Phone · paired")],
      ["Follow the session", "Check the conversation, open the Orchestrator or inspect account usage from the phone.", capture("phone-chat", "CodeBun conversation and composer on a phone")],
      ["Send a follow-up", "Queue an instruction during a running turn. The desktop and phone share the selected session.", show("chat", "shop-example · phone", "Run the checkout tests before applying.", "Queued for the current session.")],
    ],
    tip: "Keep the desktop app open. The phone connects over your network without a cloud relay.",
  },
  {
    slug: "voice", name: "Voice & calls", group: 3, icon: "Sparkles",
    headline: "Talk through a change.",
    description: "Dictate a prompt, review the transcript or start a captioned call with an agent.",
    steps: [
      ["Dictate a request", "Use Ctrl+M to start and finish dictation. Review the recognized text in the composer.", show("speech", "Dictation", "Show me where the coupon changes the cart total.")],
      ["Start a call", "Follow the live captions as the attendant speaks. The example here is a silent preview.", capture("call-box", "Call panel displaying an agent’s spoken response")],
      ["Ask for a diagram", "A drawing request during the call can open the whiteboard while the call keeps listening.", show("board", "Checkout flow", "Subtotal", "Discount", "Final total")],
    ],
    tip: "Local speech recognition is the default. The connected coding agent still uses its own provider to answer your request.",
  },
  {
    slug: "extensions", name: "MCP, skills & extensions", group: 3, icon: "Plug",
    headline: "Bring your tools into the conversation.",
    description: "Configure MCP servers, manage reusable skills and give agents access to project-specific tools.",
    guide: "docs/agent-extensions.md",
    steps: [
      ["Choose a tool", "Use Extensions to configure a server or manage a skill. This example uses the optional CodeGraph integration.", show("tree", "Extensions", "MCP servers", "Skills", "CodeGraph · enabled")],
      ["Prepare the project", "Index the project separately before asking an agent to trace a symbol through the workspace.", show("code", "CodeGraph · shop-example", "Index ready", "Symbol     cartTotal", "Callers    2")],
      ["Inspect a call", "Expand the tool activity in chat to follow the lookup and see which callers need attention.", show("chat", "Project lookup", "Where is cartTotal used?", "The order summary and the payment step both call it.")],
    ],
    tip: "Review the commands and permissions of each extension before enabling it. Only connect tools you trust with the workspace.",
  },
];
