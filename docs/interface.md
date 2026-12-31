# Desktop interface

The title bar switches between **Sessions** and **Editor**. Use the menu, command palette or shortcuts to open other screens. **Extensions** lets you turn features such as source control, the dashboard and the whiteboard on or off.

## Screens and shortcuts

On macOS the workspace also accepts Command for Ctrl shortcuts. The terminal and dialogs can capture shortcuts while focused.

| Shortcut | Action |
| --- | --- |
| `Ctrl+K`, `F10` | Open the command palette |
| `Ctrl+P` | Go to a file |
| `Ctrl+T` | Go to a symbol |
| `F2` | Open the workspace menu outside the editor, or rename a focused session |
| `F3` | Open sessions outside the editor |
| `F4` | Open the agent |
| `F5` | Show the Orchestrator beside chat |
| `F6` | Check usage |
| `F7` | Switch to the agent view |
| `F8` | Open files |
| `Ctrl+B` | Toggle the sidebar |
| `Ctrl+Alt+1` through `Ctrl+Alt+9` | Switch to a space by its position in the sidebar menu |
| `Ctrl+Alt+0` | Show all projects |
| `` Ctrl+` `` | Toggle the bottom panel |
| `Ctrl+O` / `Ctrl+Shift+O` | Open a file / folder |
| `Ctrl+Shift+N` | Open a new window |
| `Ctrl+Shift+X` | Manage extensions |
| `Ctrl+,` | Open settings |

## Sessions and projects

**New session** opens a conversation in **Sessions**. You can start here without choosing a folder. Each conversation has its own working directory under the CodeBun state directory, its own draft and its own terminals. The agent can work with other paths when its existing permissions allow it. The working directory does not restrict the agent's access to your computer. Git checkpoints and editing delegates require a repository.

Use **+** beside a project to start a conversation in that project. The context menu in the composer also lets you start a session in a different context. To keep a conversation's history and continue working in a project, choose **Move to project** from its session menu once the work has stopped. The agent starts in the new folder. Files stay in their original locations.

## Spaces

Use the selector above **Projects** to separate work, personal projects and other contexts. Existing projects start in **General**. Select **Create space** to choose a name, icon and color. Use **Move to space** in a project's menu to move it with its sessions and groups. Moving the current project follows it into its new space.

Selecting an empty space opens a folder picker. Cancel to stay where you are. A space whose projects are all missing or archived shows them instead, so you can locate the folder or unarchive the project. New projects join the selected space. In **All projects** they join the default space. Use **Manage spaces** to edit or reorder spaces, open a space with an available project in another window at its last session, or delete a space. Deleting a space returns its projects to the default space, which can be renamed but cannot be deleted.

Each window remembers its last session in each space. Agents keep running when you switch. An alert in the selector indicates a pending request in another space. The sidebar, recent projects and session search follow the selected space. Choose **All projects** to search across spaces. Spaces share the local database.

Select **Configure the orchestrator** in the space selector. It opens **Applies to → Space**, where you can choose which agents can chat and receive tasks in the current project's space.

Select **Sessions** or **Projects** in the sidebar to collapse or expand each section independently. Empty sections start collapsed. The **+** button stays available to start an independent session or add a project.

Starred sessions stay at the top of the current project, followed by its groups and then the ungrouped sessions. Select a group header to collapse it. Right-click a session for the same menu as its **…** button. Deleting a session or a project also removes its checkpoints, delegate worktrees and saved session settings.

### Agent accounts

Open **Extensions → Claude Code or Codex → Settings → Add account**. Give the account a unique tag for that provider and complete sign-in in the terminal. The original login keeps its existing configuration and can stay untagged. The pencil edits a tag without changing the account or its sessions. A tag has 1 to 24 characters and starts with a letter or number. When the CLI is not installed, **Add account** offers the installation first. An account is kept only if its sign-in starts; after a cancelled sign-in it stays as disconnected, with **Sign in** to try again.

**Remove account…** asks for confirmation, forgets the account's choices and deletes its CLI configuration directory. Its sessions move to the original account. An account with an agent working cannot be removed, and the original account is never removed.

Each additional login has its own CLI configuration directory. The agent picker shows the tag beside the provider name. Switching between accounts of the same provider in a conversation with messages starts a new conversation. Reopen the previous conversation to return to its original login.

An additional account starts in the current project's space. In **Orchestrator configuration**, set **Applies to** to **Space** and turn individual accounts on or off for chat and delegation. **Project** and **Session** can narrow the selection further. Disabling an account for a space leaves its login intact. **All projects** respects each project's space.

## Conversation

Press `Ctrl+F` or `Cmd+F` to search the conversation. Press `Alt+PageUp` or `Alt+PageDown` to move between questions and answers. Expand an activity group to inspect its steps. Tool durations appear only for operations with a recorded start and end.

Hover over the duration beside the reply actions to see available timing, token and cost details. Estimates carry an approximation mark. Expand the latest turn’s changed files to review edits.

Select text in a reply to copy or quote it. The message menu prepares an explanation or a side question. A reply cut short by you reads as interrupted and one the agent could not finish reads as failed. For either, choose **Resume reply** from its menu to prepare an editable continuation. Review the draft before sending it.

During a turn, `Enter` queues a new request. Use **Steer now** or `Ctrl+Enter` for supported text messages. **Interrupt and send** prioritizes a queued message. With an empty composer, `Ctrl+Enter` prioritizes the first queued request.

**Links and images.** Local links open a preview beside chat. Code references can include a line number. Relative links from a delegate resolve in its working folder. Grant access to outside files through the file picker. CodeBun can also read generated images from Codex's image folder. Codex images and local images in their own Markdown paragraph appear as clickable thumbnails.

Right-click a local file in a message, draft, Resources, preview or editor tab to **Copy file** and paste it into a file manager. In the explorer, **Copy** also puts the selection on the system clipboard. **Copy image** puts the picture on the clipboard for pasting into a document. For animated images, it copies the first frame. You can also right-click a Mermaid diagram to copy the rendered picture. The button above the diagram copies its source code.

Choose **Enlarge image** to inspect a picture in a larger window. The preview and editor also have controls to zoom in, zoom out, fit the picture or return to 100%. Drag a zoomed image to see the edges.

Choose **Annotate…** on a draft PNG or JPEG to draw on it in the whiteboard. **Apply** shows the annotated copy in the panel and replaces the draft attachment. **Cancel** discards the strokes.

**Resources** collects files from replies, completed writes and edits, content presented with `show_in_panel` and sent attachments. Select a resource to reopen it. The paperclip in a file preview attaches it to the draft.

**Create with chat** adds an editable request for a document, spreadsheet, presentation, chart or design to the selected agent's draft. Choosing the whiteboard opens a drawing surface. Each conversation keeps its own drawing, which stays saved after the app closes and is deleted with the session. **Attach to chat** adds a single PNG of the visible drawing to the draft. Attaching the drawing again updates that image and keeps other attachments. **Save** exports the editable `.excalidraw` file.

### Prompt suggestions

At the end of a draft, press `Tab` to accept the suggested text or `Esc` to dismiss it. You can edit the result before sending. **Settings → Appearance → Suggest prompts while typing** also controls [learned dictation corrections](voice.md#dictation). The setting shows how many recent suggestions you kept in full and how many characters inserted with `Tab` remained when you sent the message.

The [local predictor](../desktop/native/src/conversation/composer/prompt_model.rs) uses Portuguese and English examples and up to 500 recent user messages from projects in the open project's space, even in **All projects**. It favors the current conversation and project. It uses up to six preceding words, recent conversation terms, and attachment names to rank continuations. Messages from calls and delegated tasks stay out of the training history. The predictor makes no network requests.

CodeBun stores the last 256 feedback signals per project in SQLite. A signal includes a fingerprint of the context and next word, ranking features, the fraction retained, and a character count. Typing a matching suggestion manually counts toward feedback and saves zero characters. Turning suggestions off leaves existing history and feedback in place.

### Side panel

Use the button beside the call control to open the panel. Resize or maximize it. Open **Changes** and **Browser** from **More actions** and close each tab independently.

- Use the panel button above code, a table or a diagram to inspect it beside the conversation. The code viewer supports wrapping, copying and attaching excerpts. Search keys and values in a JSON tree, or filter and sort table rows and plot a numeric column. Opening another block replaces the block preview and preserves file tabs.
- **Changes** compares saved files with the session's oldest retained checkpoint in Git projects. Select a file to inspect its diff. Comparison runs only while visible. Diagrams, drawings, Markdown, PDFs, HTML and images open in adjacent preview tabs.
- **Browser** opens HTTP and HTTPS links from chat. Enter an address or search DuckDuckGo. Use back, forward, reload or **Open in system browser**. New tabs stay in the current view. The browser accepts alerts and dismisses confirmations and prompts.
- **Whiteboard** opens from Resources, the composer or command palette. Its tab lasts while the board is open. Maximize for a full-screen canvas.

The browser starts installed Chrome or Chromium headlessly on first navigation. It sends images while visible, forwards clicks, scrolling and keyboard input, and stops when the tab or panel closes. The profile lives under `~/.cache/codebun/browser`. Concurrent browsers use `browser-1`, `browser-2` and so on. Agents can use `show_in_panel` to open a URL or preview a file, including diagrams in `.mmd`, `.svg`, `.html`, `.md` or `.excalidraw`.

### Live view

For isolated work, open **Orchestrator → Monitor** to see the principal’s and delegates’ private displays. Use **Maximize** on a preview or in a delegate’s **Live** tab. These displays are view-only.

When a desktop delegate uses `live_browser`, its card shows **Live**. Click the card or the delegate icon in chat to watch that browser in the inspector. **Take control** lets you click, scroll and type while the delegate's browser commands are blocked. **Return control** lets the delegate continue. The delegate can see the resulting page. Keep secrets out of ordinary typing. Use the [private card](agent-extensions.md#private-actions) for a supported field on a trusted site.

Each delegate starts a separate Chrome or Chromium profile on demand. [Live browser setup](live-browser.md) covers simultaneous previews and the optional remote browser worker. Switching away stops the feed and releases control. Closing the browser or ending the task discards the temporary profile. For standard delegates, the inspector shows the browser page only. Lightpanda, the **Browser** panel and system windows use separate sessions.

### Copiloto

Install [Copiloto](computer-control.md) in **Extensions**. In chat, select **Copiloto** from the `@` menu or type `@Copiloto` followed by a task. The first time, a floating panel asks for your permission. **Always allow** covers later uses. A bar shows what the agent is doing and offers **Pause** and **Stop**. You can keep using the computer while the agent works in your pauses. Its clicks and scrolling leave your mouse in place. For critical actions, use **Allow** once or open its arrow for [automatic mode or Bypass](computer-control.md#automatic-permissions). Bypass skips confirmation even for deleting, sending or paying.

### Autopiloto

Install [Autopiloto](autopilot.md) in **Extensions** to give agents a screen of their own on this computer. Ask for a task that needs a screen or type `@Autopiloto`. The conversation shows **Autopiloto on** with **View screen**, which opens the screen in **Orchestrator → Agents**. Select the back arrow to see all screens and agents in the conversation. Each screen has its own [automatic mode and Bypass options](autopilot.md#what-asks-for-permission) and controls to take over, pause or stop. Several screens can be on at once, and the conversation says which one waits for you and what to do. Your mouse and keyboard stay free.

### Context and review

- The composer lists files and snippets separately. Preview or remove either, or edit a snippet. Quote a message or selection to supply context explicitly. Opening a file alone leaves it out of the draft.
- Use the header or a principal reply to compare a checkpoint with files currently saved on disk. The comparison includes later edits by you or other agents and excludes unsaved buffers. Restoring requires confirmation and can be undone.
- A long conversation opens with its newest 400 messages. **Load earlier messages** at the top brings 400 more, and `Ctrl+F` searches the loaded ones. Pins are local to this computer and conversation.
- Editing and resending puts the message back in the composer. If you have a draft, choose whether to append or replace. Starting a conversation from a message copies history through that message into a full, unsent draft. Both conversations share project files and have separate native agent sessions.

### Drawing from chat

Type or dictate “Draw a login flow on the whiteboard” or “Draw the host architecture on the whiteboard.” A single-line message that starts with a drawing request for the whiteboard or Excalidraw opens the board beside chat. CodeBun records the message and routes it directly to the board, leaving the session agent free. Coding requests such as “Draw a chart on a canvas” or “Implement a button that draws on the whiteboard” go to the agent. Agents can also call `draw_on_whiteboard`.

The drawing task receives the request, current elements and a summary of the workspace, goal, plan, tasks and recent messages. For project questions it can read workspace files before drawing.

A soft gradient and the footer indicate preparation and drawing. The AI cursor moves between shapes as they appear, then fades. Reduced motion shows the drawing all at once. Press `Ctrl+Z` on the board to undo the last applied request.

During a call, say “Draw a circle on the whiteboard.” The board opens and the call keeps listening. Other requests continue to reach the call agent even with the board open.

## Dictation

During recording, press `Esc` to discard or `Ctrl+M` to stop and transcribe into your draft. Review the draft before sending.

## Files and documents

Documents share the code editor's tabs and panes.

| Format | Viewer |
| --- | --- |
| `.md`, `.mdx`, `.markdown` | Formatted Markdown with diagrams in `mermaid` or `mmd` blocks. MDX components never run. |
| `.mmd`, `.mermaid` | Diagram with zoom, fit-to-width and fit-to-screen controls. |
| `.pdf` | Pages, zoom, fit width or page, and text copying. No OCR. Protected PDFs require an unprotected copy. |
| `.html`, `.htm`, `.xhtml` | Chrome or Chromium runs JavaScript automatically and displays embedded styles, workspace CSS and `data:` images. Without a browser, CodeBun shows a basic preview without CSS or JavaScript. |
| `.csv`, `.tsv` | Table with row filtering |
| `.excalidraw` | Whiteboard |

In Files, the toolbar icons switch between **Code**, **Split** and **Preview** for Markdown and HTML. The preview follows unsaved text. Hover over an icon to see its action.

HTML previews in Files and the conversation sidebar run inline scripts as soon as they open. HTML files in a workspace can also load local `.js` and `.mjs` files. The preview runs in a sandbox that blocks external requests. Click inside the preview to give it keyboard focus.

In Files or the conversation panel, click a Markdown heading, paragraph, list item or table cell to edit it in place. The active field shows its inline Markdown. Click a task checkbox to toggle it. Choose **Save** to write your changes to the file. Both views share the same draft.

In a Markdown preview, open **Table of contents** to jump to a heading. Links to sections in the same document also scroll there. Relative file links and images use the document’s folder.

Click a diagram to enlarge it. Use **Fit width** to read a long sequence from the top or **Fit to window** to see the whole diagram. **Show source** reveals the Mermaid code without leaving the page. If a diagram cannot be drawn, the preview shows its source automatically.

When you pick, drop or paste Markdown or a PDF, CodeBun extracts text and includes the file name and path. Extraction supports up to 500 pages and 500,000 characters. If extraction cannot finish, the original stays attached with an explanation. CodeBun never presents a partial extraction as the whole document. The document and PDF readers accept files up to 20 MiB.

### Drafts

The editor saves a local draft with the text and base version, up to 1,048,576 characters combined. Recover or discard it when reopening. If the disk copy changed, recovery keeps the conflict warning. Draft save failures remain visible. **Save as…** asks for a name and folder, refuses to overwrite an existing file, and keeps any unsaved edits and draft on the original tab. The editor preserves UTF-8 or Latin-1 and an existing byte-order mark when saving.

Moving a file in the explorer carries its stored draft to the new path. Before moving files to the trash, save or explicitly discard affected edits and drafts, or cancel the operation.

### Find and replace

Review the changed lines of each listed file, side by side, before replacing. Only reviewed files change. Review accepts up to 100 files, 1 MB each and 4 MB total. CodeBun rechecks content before applying or undoing. Undo lasts for the current app process. Use Git for longer-term recovery.

### Explorer

Select multiple files, copy, cut, paste or use **Move to…**. Existing destinations are preserved. You can follow the active file and open files in a preview tab. Edit the file or double-click its tab to pin a preview. A single click opens a file and leaves the keyboard in the explorer, so `F2` renames and `Delete` trashes it. Double-click or press `Enter` to move to the editor.

## Terminal, commands and containers

Switching projects or independent sessions hides the active terminal and leaves its processes running. Return to the original project or session and press `` Ctrl+` `` to show it again. Switching conversations within one project keeps the terminal open. With the terminal focused, use `Ctrl+PageUp` and `Ctrl+PageDown` to switch tabs.

The bottom panel discovers commands by reading each workspace folder's manifests without executing project code.

- `package.json` supplies scripts for npm, pnpm, Yarn or Bun, respecting `packageManager` and lockfiles.
- `pyproject.toml` supplies `project.scripts` and `tool.poetry.scripts` through uv, Poetry or an executable in `.venv/bin` or on `PATH`.
- `tool.poe.tasks` supplies public tasks run through Poe in the project environment.

Prepare the environment, dependencies and executables first. An invalid manifest leaves other projects available. Running a command rereads its definition and opens a pseudo-terminal in the project folder. Selecting a running command again focuses it. Closing an active run signals its process group.

**Containers** detects Docker and Podman separately. It lists running and stopped containers with image, ports and project from Compose labels. Start and stop revalidate the ID, runtime and project. These controls leave services, container definitions and volumes intact.

### Starting projects from chat

When you ask the local desktop principal to start one or more projects, it checks **Commands** or **Containers** first. A managed command keeps running when the agent session ends or you switch conversations. Open **Commands** to inspect its output or stop it. Closing the CodeBun window closes its terminals. Docker and Podman manage the lifetime of their containers.

The CodeBun MCP exposes these tools to the local principal in a project outside Plan mode. Engines with deferred tools use `tool_search` and `tool_call`.

- `list_project_commands` returns commands by folder, including running status, managed terminal ID and the last exit code when available. `run_project_command` takes the listed `root_id` and `command_id`. It rereads the definition and returns the new or running terminal ID immediately. List again to check for early exits.
- `list_project_containers` returns existing Compose containers associated with workspace folders. `start_project_container` takes the listed `root_id`, `engine` and `container_id`. To create a stack for the first time, expose a Compose command through a project action.

### Project actions

Each workspace folder can declare actions in `.codebun/actions.json`.

```json
{
  "actions": {
    "setup": { "command": ["bun", "install"], "description": "Install dependencies" },
    "dev": { "command": "bun run dev" },
    "test": { "command": ["bun", "test"], "description": "Test suite" }
  },
  "runOnWorktreeCreate": ["setup"],
  "runOnFinish": ["test"]
}
```

A `command` accepts an argument array or a string executed by `sh -c`. Actions appear under **Commands**. Missing files have no effect. Invalid files produce a panel error and a log entry.

Editing delegates read the file from their own worktree. Actions run in the corresponding folder with `CODEBUN_ORIGIN_ROOT` and `CODEBUN_WORKTREE` set and a ten-minute limit per step.

- `runOnWorktreeCreate` runs after `.codebun/worktree-setup`. A failure stops dispatch. Output goes to `setupLog`.
- `runOnFinish` runs after the result snapshot for a successful task. Its output files stay out of the diff. Failed and cancelled tasks skip it. Failure here leaves the task complete and appears in `review_changes` as `worktreeFinishLog` and `didWorktreeFinishFail`.

## Source control

The project selector is independent of the agent's active folder. Status, diffs, staging, commits, branches, worktrees, history, stash, remotes and AI management use the selected folder. CodeBun validates and retains that selection throughout asynchronous operations, so a delayed confirmation still targets the original repository.

Source control can initialize Git in the selected folder. When a merge, rebase, cherry-pick or revert is in progress, the repository banner provides Continue and Abort. Staging a conflicted file that still contains conflict markers requires confirmation.

A branch with an upstream shows how many commits it is ahead and behind. Diverged branches can integrate remote changes with Merge or Rebase. Push and Publish branch always send the current branch to a remote branch of the same name, never forced, to `branch.<name>.pushRemote` or `remote.pushDefault` when set, else to the upstream's remote, else to the only configured remote or `origin`. The branch then tracks that remote branch, unless a push remote is set and it already has an upstream.

Discarding an untracked file moves it to the system trash. If the trash is unavailable, permanent deletion requires its own confirmation.

## Phone access

Select the phone button in the title bar or **Control from your phone** in the palette to start the connection and display a QR code. Choose the network interface under **Settings → Phone**. Keep the desktop app open and the phone on the same network.

The phone opens the conversation selected on the computer. Tap the back arrow to see **Sessions**, then select a conversation or tap **New session**. If the computer is on the welcome screen, the phone opens **Sessions** directly. In a conversation, open **More options** to start a session or view **Orchestrator** or **Usage**. Tap **×** to return to the conversation.

The link also opens on a tablet or computer. Wider browsers keep chat open beside the session list. On medium screens, opening Orchestrator or Usage replaces the session list until you close the panel. Large screens fit both side panels. Use the sidebar button or `Ctrl+B` to toggle Sessions.

Search the current project's sessions by title, folder, project or agent within the active, snoozed or archived list. Open or create a session and choose a workspace folder. Both devices share the selected session, agent, model, effort, mode and permissions. Each browser tab keeps a separate draft for each session. Reconnecting updates the conversation without resending the draft.

Use the search button or `Ctrl+F` to find messages in the loaded conversation. `Enter` and `Shift+Enter` move between matching messages. `Alt+PageUp` and `Alt+PageDown` move between questions and answers. Copy or quote a message, or select part of the text first. Quoting appends to the draft. Tap the reply time for usage details. Expand an activity, jump to a failed step or inspect tables, JSON, equations and diagrams.

Select the model in the composer to search the agent's available models and adjust effort or Ultra Code when supported. On desktop with a mouse or trackpad, `Enter` sends and `Shift+Enter` adds a line. Touch devices keep `Enter` for line breaks. During a turn, sending adds to the queue. `Ctrl+Enter` steers supported agents or, with an empty draft, interrupts the current turn to send the first queued request. Command also works in place of Ctrl.

You can stop requests, answer or decline questions, run a proposed plan in Auto or Goal or keep planning. Open Orchestrator from the active agent count to see task status, models, usage and results.

Remote access starts off on every launch. The HTTP server listens on the selected private IPv4 address and an available port. A random 256-bit token travels in the URL fragment. The page removes it from history, keeps it in `sessionStorage` and sends it in the `Authorization` header. Closing the connection or app stops the server. Reconnecting generates a new token.

The server checks origin, client address, token and an explicit operation list. It excludes file, terminal, plugin, configuration and system commands. Stale session or project requests are rejected. Repeating the same request does not repeat the action.

Local HTTP traffic is unencrypted. Use a private network and share the link only with trusted devices. There is no public tunnel, firewall change or certificate setup. Wi-Fi client isolation can prevent access.

## Execution

**Orchestrator configuration → Execution and environments** selects the mode, the remote machines, resource limits and permissions globally, for the current space or for the open project. The preview shows how the next message will run. **Hybrid** keeps the principal on this computer and shares subagents with the enabled machines. **Dedicated** runs everything on them. **Remote machines** shows a card per machine, with a **Receives tasks** switch and, in Hybrid, the choice between **Automatic** and **On request**, plus **Add machine**, an SSH form with address, user, port and name that also imports a certificate-based worker. Each card has **Configure** to toggle agents (`Codex`, `Claude Code`, `OpenCode`), sign in through the bottom terminal and manage advanced options alongside the included base tools (`Git`, `Bun`, `Node.js` and a virtual display). On an SSH machine **Configure** has two tabs: **Agents** lists the agent CLIs installed on the machine with their versions and accounts, installs or updates them together with RTK and signs in to them through the bottom terminal, and **Isolation (optional)** holds the Podman setup. The card of an SSH machine lists those agents, with **Sign in** on the ones without an account and **Prepare agents** while one connected on this computer is missing there. An enabled SSH card also has **Direct task**, which sends one task to work directly in a folder of that machine. See [Execution and remote machines](execution.md) for inheritance, pairing and executor setup.
