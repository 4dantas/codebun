# Desktop execution and remote machines

Open **Orchestrator configuration → Execution and environments** in the native desktop (or select **Configure execution** from an execution notice or the inspector). Choose the scope for the execution mode, the remote machines, limits and permissions.

- **Global** sets defaults for all projects. **Restore defaults** clears global overrides.
- **Space** applies to projects in the open project’s space. Moving a project changes the space rules it inherits. **Restore global settings** clears the space overrides.
- **Project** applies to the open project, including all its folders and conversations. **Restore inherited settings** clears only the project overrides.

Each field inherits independently. Use the mode reset button, **Use global machines** / **Use space machines**, or a value marked **Space** or **Global** to restore one inherited setting. Preferences live in the local CodeBun database, outside the repository.

**Next message** previews the policy for the active project at every scope: one chip per place where the principal and the subagents will work, in warning colour for a machine that is enabled but cannot receive tasks yet. Longer explanations on this screen sit in the tooltip of the info button beside each title. Projects previously set to use only global and project settings keep that choice until you select **Inherit space rules**. If earlier conversation rules still apply, confirm **Turn off conversation rules** to disable them for all conversations in the project. This preserves space rules and keeps the saved conversation settings in the database.

| Mode             | Principal                               | Subagents                                                                                                                           |
| ---------------- | --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Hybrid (default) | Connected CLI on this computer          | Shared between this computer and the remote machines that receive tasks. With no machine enabled, everything runs on this computer. |
| Dedicated        | A job on a remote machine for each turn | Only on the remote machines that receive tasks.                                                                                     |

**Dedicated** never falls back to this computer. If an initial check rules out the chosen machine, another enabled remote can take the task before dispatch. If none is available, the message or task fails and shows why. A global **Dedicated** rule applies to every project. A space rule applies to the projects that inherit that space’s rules.

In **Hybrid**, **Subagents** in the **Tasks** box chooses between **Distribute** (default) and **Remote only**. A global or space **Remote only** rule takes priority over a project’s choice. The principal can also require a remote machine for one task with `isolated: true` in `spawn_agent`. Reviews stay on this computer unless a rule requires remote work. A review or retry of a task that required a remote machine requires one too. CodeBun chooses the destination. For isolated work, routing filters model candidates by the engines available on enabled machines. Slot availability, active jobs and historical assignments determine the order. Reported load, latency and capacity break ties.

A setting saved as **Standard** by an earlier version reads as **Hybrid**. A machine saved as the destination of an earlier Hybrid or Isolated setting keeps receiving tasks. A machine saved only as the place where the browser opens does not start receiving project files.

### Queue and machine status

The desktop checks enabled machines when a session opens and before dispatch when the report is stale. Background checks run approximately every 15 seconds for a busy machine, 30 seconds while the execution panel is visible, and two minutes when idle. Failed checks back off up to ten minutes. On-demand refreshes reuse reports for about 15 seconds. Sessions share in-flight queries and up to three machines are inspected at once. An SSH machine is asked only while **Internet** and **Credentials** are allowed. The gauge on the machine card shows the latest report:

- **Available**, **Set up** or **Offline**, with the response time.
- The engines that can run there, the host tools, the browser and the reported CPU, free memory and free disk.

A single SSH probe covers host resources, runtimes, configured images and account volumes, including reports from hosts without Podman. A certificate-based worker must announce an executor to receive tasks: one that only answers browser requests shows **Set up**. A report never signs in to a provider. Host tools and the tools inside a job image can differ.

The queue respects the conversation's agent limit and orders waiting tasks by priority:

- A review adds two points and a `quick` task adds one. Every minute of waiting adds one more.
- The optional `priority` field of `spawn_agent` accepts `low`, `normal` and `high`. Among equally ranked candidates, the queue favors tasks with more direct dependents waiting.
- `write_paths` declares up to 64 root-relative file or directory paths using forward slashes. The coordinator refuses overlapping scopes for editors in the same conversation and root while the owner is active or its nonempty delivery awaits incorporation. Members of the same comparison group and retries of a pending delivery can share its scope. This check covers declared paths only. Worktrees still need merge checks.
- `requires_applied` accepts up to 32 managed task IDs from the same root. Use it when a delegate needs code from an earlier delivery. Review and apply that delivery first. The coordinator refuses a pending prerequisite immediately and rechecks replacements when starting queued work. Direct SSH tasks cannot use these path or code dependencies.
- `depends_on` takes existing task IDs and follows their replacements. A prerequisite that fails or is interrupted cancels the dependent task. Its worktree stays separate until its changes are integrated.

Each remote machine offers one to four slots per session. CodeBun estimates how many tasks fit by dividing the reported CPU, free memory and free disk by the configured limits. For unlimited resources it uses estimates of four CPUs, 4096 MiB of memory and 20 GiB of temporary storage. These estimates only affect scheduling. A measurement the machine does not report does not reduce the estimate.

- A delegate confirms a free slot when its remote session opens. If its machine became unavailable or full, it waits for a slot on another enabled machine.
- That wait is queue time: the task's time limit starts with the agent, and a task whose Goal ran out while it waited is cancelled before it starts.
- The job of a dedicated principal holds one slot of its machine while it runs. The principal never waits for a slot, so the conversation keeps answering when delegates hold every slot.

## Remote machines

**Remote machines** shows one card per SSH machine and paired machine. A card groups what it shows in titled boxes: **Connection** (latency, CPUs and free RAM of an SSH machine that answered), **Agents**, **Tasks** and **Browser**, followed by **Task limits**. With several machines, the boxes that apply to all of them appear once under **Shared settings**. The **Receives tasks** switch in **Tasks** enables that machine for the selected scope. The list of a project replaces the list of its space, which replaces the global list.

In **Hybrid** mode each enabled machine also has a choice between **Automatic** and **On request**:

- **Automatic** (the default): CodeBun places subagents on the machine when it distributes work. Automatic placement uses the isolated agents of the machine, so an SSH machine without isolation set up shows **Automatic placement: Needs isolated agents** and takes only the work you ask for on it.
- **On request**: CodeBun never places work there on its own. The machine takes a task only when you mention it with `@` or ask for work on it, and the direct task on its card stays available. The review of a task that ran there can run there too.

The choice follows the same scopes as **Receives tasks**. **Dedicated** mode uses every enabled machine and ignores it. **Next message** lists the machines on request apart from the ones that receive subagents. Agents see the choice as `assignment` (`automatic` or `on_request`) in `list_machines` and in the reference of a mentioned machine.

A card shows **Ready** when the machine can receive the tasks of the current principal agent. Another agent can have other requirements. An SSH card reports SSH access, direct tasks and the agents installed on the machine separately, and adds the isolated agents once isolation is set up there. In Hybrid mode an SSH host can be used for direct tasks without configuring isolation. For isolated agents, the following conditions apply.

- **Internet** and **Credentials** are allowed for the scope. The notice above the cards offers **Allow Internet** or **Allow Credentials** when the selected scope can grant it.
- The agent of the task is installed on the machine and signed in there.

Paired machines use the image, network and secret their administrator configured in `executor.json`.

Open **Task limits** to set resource limits and permissions. **Live view** is in the **Browser** box. Permission denials at a higher level remain in force. CPU, memory and temporary disk default to **Unlimited**. Each isolated task can use the resources available to its remote executor. Set a ceiling for any resource independently. The lowest explicit ceiling wins. Choose the first option to clear a ceiling and inherit any parent limit. Internet and live view permissions default to on. Disabling **Live view** also stops current previews. Local network and credentials default to off. These limits and permissions apply to remote tasks. Tasks on this computer use the permissions of their normal CLI. A change affects subsequent turns. Stop a running job to interrupt it immediately. An unavailable machine, missing runtime, missing image or missing required network fails the job. CodeBun never retries it on this computer.

**Opens on**, in the **Browser** box, applies to subagents that run on this computer and offers this computer, automatic selection and the remote machines. The [live view](live-browser.md) shows the private display of each remote job.

- Select **Add machine** to connect an SSH server: enter its address, and optionally the user, port and a name, or pick a host from `~/.ssh/config`. The **Import certificates** button in the same dialog adds a certificate-based worker from its connection folder. Adding an SSH server returns to its card. **Configure** on that card lists the agents installed on the machine and holds the optional isolation setup. You can add and configure other machines while signing in to an agent. Finish that sign-in before starting another.
- Select **Configure** on any card (the sliders button once the machine receives tasks or has agents) to inspect that machine without changing which machines receive tasks. Each machine keeps its own agent selection and account logins. Changing the principal agent leaves every machine and its selection intact.
- **Test connection** checks that the machine answers. The gauge keeps showing the latest periodic report.

### Mention a machine in chat

Type `@` followed by part of the machine name and choose a suggestion. For example, select `@Staging` and ask “Run the project tests on @Staging”. You can mention several machines in one message. The menu shows the connection details to distinguish identical names. The agent gets the selected name, machine ID, type and whether the machine is enabled.

A mention alone leaves the conversation’s execution settings unchanged. When you ask for a project task on that machine, the principal can pass its `machine_id` to `spawn_agent` or a dedicated delegate action. The machine must be enabled and support the chosen agent. A task you ask for on a machine waits for capacity and fails if the machine is unavailable. It never moves to another machine. For work directly in an existing folder of the machine, ask for it naming the machine and the folder, or use **Direct task** on the card.

### Direct task

**Direct task** on an enabled SSH card sends one task to work directly in a folder of that machine, for deploys, CI/CD and server maintenance. Enter the complete path of a folder that already exists there, without symbolic links, and describe the task. The task appears in the conversation as a delegated task.

In **Hybrid** mode you can also ask in the chat. When you ask for work on an SSH machine, the principal sends the same task by passing the machine’s `machine_id` and the folder as `directory` to `spawn_agent`. This needs **Receives tasks** on for that machine and the Internet and Credentials permissions. Only the principal can send it. A delegate cannot. In **Dedicated** mode, use the card.

The agent is the CLI installed on that machine, signed in there and reachable by a noninteractive SSH session. [Agents on an SSH machine](#agents-on-an-ssh-machine) shows which ones are there. It is the same agent as the principal of the conversation. It runs with the SSH account, outside a container, and its edits happen on that machine: no project file leaves this computer and no change comes back to it. In Plan mode the task is read-only. With editing, the agent can change files and run commands wherever the SSH account reaches, with network access. CodeBun starts Codex with full access for that task, so the machine needs no sandbox setting in `~/.codex/config.toml`. From the chat, a task sent without `editing` only reads files. OpenCode has no read-only direct task. CodeBun never repeats or escalates a failed direct task on its own. To send it again, the principal names the machine and the folder again.

### Agents on an SSH machine

**Configure** on an SSH machine card opens on the **Agents** tab, unless the machine already has isolated agents, the mode requires them or an isolated installation is running or failed there. CodeBun asks the machine over SSH which agent CLIs a direct task can use (Codex, Claude Code and OpenCode), reads the version of each and compares it with the latest version published on npm. Each row shows whether the agent is installed and its version, whether an update is available, or that it is not installed. **Update not checked** means the installed version or the published one could not be read. **Check** reads the machine again. Each installed agent also shows the account signed in on the machine, or **Not signed in**. OpenCode has no account check, so its row shows no account. A last row shows [RTK](rtk-integration.md): whether it is installed on the machine and in which agents it still has to be switched on.

Turn on the agents to install or update and select **Install**, **Update** or **Install and update**. The first selection updates what is outdated and installs what is missing among the agents connected on this computer, or the agent of the conversation’s principal when none of them is there. RTK is selected when this computer uses it and the machine lacks it or one of its agents does not use it yet. CodeBun runs the installer of each agent on the machine with the SSH account, one agent at a time. An installed agent is updated with its own update command, and with its installer when that command fails or leaves the version unchanged. The work runs in the background like an isolated installation: the dialog and the card show the agent being installed, and a notification reports the result. A machine runs one installation at a time, of agents or of isolation. A failure names the agent and shows the end of the installer’s output, and it stays on the card until a later check finds that agent installed and current. An update that ends with the same version is reported as a failure. The installer stops when the SSH connection that started it drops. Codex and OpenCode are installed through npm when the machine has it and through their official install scripts otherwise. An agent with neither path shows **Needs npm on the machine** until Node.js is installed there. RTK is downloaded to `~/.local/bin/rtk` of the SSH account from its published release, verified, and switched on with `rtk init` in each installed agent that supports it. A failure there is reported as an RTK failure and leaves the agents installed.

### Automatic preparation

A machine added with **Prepare the machine automatically** on is prepared in the background as soon as the connection works: CodeBun installs the missing agents among the ones connected on this computer, and RTK when this computer uses it. It never updates an installed agent on its own. **Prepare agents** on the card does the same later, and appears while something of that list is missing.

The card lists the agents found on the machine. A green dot marks an agent that is signed in, **Sign in** one that is not, and a dashed circle an agent or RTK that is not installed. The list is read when the panel opens, on **Test connection** and after an installation or a sign-in. It is kept in memory, so a restarted desktop shows **Not checked yet** until the next reading. The card asks for attention when the machine receives tasks and the principal agent of the conversation is missing or signed out there.

### Sign in on the machine

Installing an agent does not sign it in. Select **Sign in** on the agent in the card or in **Configure**. CodeBun opens the bottom terminal panel attached over SSH to the login command of that agent on the machine, and reads the account again when it ends. The credentials stay on the machine. CodeBun never copies the account of this computer there. Codex signs in with a device code (`codex login --device-auth`), which must be allowed in the security settings of the ChatGPT account. Podman is not needed for any of this.

### Install isolated agents on a machine

Open **Configure** on the machine card. On an SSH machine, select the **Isolation (optional)** tab, which opens first when the machine already has isolated agents or the mode requires them:

1. If Podman is missing, approve the offered installation or follow the installation guide. The machine needs rootless Podman.
2. Allow Internet access if the policy permits it. Toggle one or more agents from **Codex**, **Claude Code** and **OpenCode**. The base runtime already includes **Git**, **Bun**, **Node.js** and a **Virtual display**. On Linux, using `crun` requires explicit consent to share the host kernel. Only `krun` provides a microVM per job.
3. Select **Install** (or **Apply selection** / **Update and test**). CodeBun builds one image containing the selected agent CLIs and base tools, then verifies each CLI, Git and the restricted network in an empty workspace. The installation runs in the background: close the dialog or select **Continue in background** and keep working, even in another conversation or execution mode. The card and the dialog show the current stage in every open window, and a notification reports the result in the window that started it. Each environment runs one installation at a time. If it fails, the card shows **Attention** and **Configure** explains what to do. Installation requires no credentials. Each task gets a fresh workspace from this image. When a newer CodeBun brings another executor, **Configure** asks for an update and **Update and test** rebuilds the image.
4. To use an installed agent, allow credentials and select **Sign in** beside that agent. CodeBun closes the dialog, opens the bottom terminal panel, and attaches to the login session on that machine. OpenCode requires an explicit `opencode/<model>` model for jobs. To change an account, select the **Switch account** icon beside the agent. Canceling keeps the previous account.
5. Return to chat. **Restore text** copies the original text into the composer for review. Reattach any files before sending. Setup never sends a message automatically.

**Apply selection** replaces the image on that machine for all projects that use it. Deselecting an agent removes it from the next image and keeps its saved credentials for later use. Open **Advanced** inside **Configure** to **Restore previous image** (when available with the same agents) or **Archive** a machine that no scope uses. Archiving moves the connection into `~/.config/codebun/disconnected/` and leaves the server unchanged, including the managed Bun runtime. Remove that runtime manually when it is no longer used. **Back up and start over** moves a malformed configuration to a sibling `.bak` file. Manual entries stay intact.

The desktop records the image ID and account volume names of each machine in `~/.config/codebun/machines/<id>/executor.json`. Sign-in runs on the machine. Each agent stores its own authentication material in a Podman volume there. An authorized job can read and refresh its agent’s credentials. Other projects using the same machine and agent can use them when allowed by policy. Desktop CLI logins stay separate: a conversation that uses an additional Claude Code or Codex account runs its remote jobs with the account signed in on the machine for that provider. Older managed installations can be consolidated with the selection shown in **Configure**. Existing dedicated API keys remain in the OS keychain and are supplied as temporary Podman secrets until an account is connected on the machine.

Entries listed in `managed` use a restricted proxy. The job has no direct network access and can request HTTPS tunnels to approved provider hosts on port 443. The proxy checks resolved IPv4 addresses before connecting. LAN permission does not expand these routes. When configured, CPU and RAM ceilings are adjusted to fit the capacity reported by Podman. Temporary storage uses a tmpfs that consumes memory as it fills.

The [image workflow](../.github/workflows/executor-images.yml) builds OCI archives for Linux amd64 and arm64 on demand. Desktop setup uses [the bundled recipe](../desktop/executor/Containerfile) and caches layers locally.

### Manual setup of paired machines

Use a dedicated unprivileged Linux account with rootless Podman and working CPU and memory limits on a paired machine. Build the trusted image on each executor machine from a trusted checkout:

```sh
podman build -t localhost/codebun-codex:1 desktop/executor
```

For a paired certificate machine, put `executor.json` in the worker's server certificate directory. Keep the config and keys out of the project, readable only by the service account. Example for a preconfigured executor with an administrator-managed network and Podman secret:

```json
{
  "runtime": "krun",
  "images": { "codex": "localhost/codebun-codex:1" },
  "internetNetwork": "codebun-egress",
  "secrets": { "codex": "codebun-codex-key" }
}
```

- The default runtime name is `krun`. It requires a working Podman runtime with that name and the virtualization support it needs. CodeBun does not install or provision it. Explicitly choosing `"runtime": "crun"` uses a Linux container sharing the host kernel. Choose this only if a container boundary suffices.
- Without Internet and LAN the job runs with `--network=none`. Otherwise provide the exact name of an existing network under `internetNetwork` for Internet alone, `lanNetwork` for LAN alone or `fullNetwork` for both. **The executor administrator must enforce these routes and firewall rules.** CodeBun selects the configured network and cannot verify its traffic restrictions. An ordinary unrestricted bridge is unsuitable for Internet-only jobs.
- For the Codex image, create the named secret on the executor with `podman secret create codebun-codex-key -` using a trusted source on stdin. Enable **Credentials** and **Internet** for that scope. Use a restricted, disposable key. The job can read the mounted secret. Credentials from the desktop CLI are never forwarded automatically. Offline use requires an image capable of working without a network.
- The runtime pulls no images during jobs. It runs the image entrypoint as UID/GID 65534 with a read-only root, dropped capabilities, a process limit, a 30-minute timeout and a writable tmpfs at `/work`. An optional disk limit bounds this tmpfs. Files in it count toward any memory limit. The project directory is never bind-mounted.

## Connect a VPS or another computer

In **Orchestrator configuration → Execution and environments**, choose **Global**, **Space** or **Project**, then **Add machine**. A machine you add starts with **Receives tasks** on, in the scope that supplies the list of machines for the scope you are viewing. Testing a connection changes no setting and sends no project files or provider keys. Use **Receives tasks** on the card to change it at the chosen scope and check **Next message** for the effective policy.

### SSH

1. Use a trusted Linux or macOS host with a POSIX login shell. The SSH worker needs Bun available to noninteractive sessions or the managed Bun runtime described below. Verify the host identity with OpenSSH first. CodeBun uses strict host checking and disables forwarding. Choose **Key or certificate** for your OpenSSH configuration and unlock the key in your local SSH agent if necessary. Choose **Password** if the server allows password authentication for this user. CodeBun saves the password in the system keychain after a successful test, retrieves it for new connections and removes it when you archive the machine. If the keychain is unavailable, unlock it and retry.
2. In **Add machine**, enter the address, user and port separately or select a host from `~/.ssh/config`. You can also paste `dev@build.example.com:2222` or `ssh://dev@build.example.com:2222` and leave user and port blank. Give it an optional name and select **Prepare and add**. After OpenSSH validates the connection, CodeBun prepares Bun if missing, checks the machine’s resources and then installs the agents and RTK as described in [Automatic preparation](#automatic-preparation). To skip every installation, turn off **Prepare the machine automatically** and select **Test and add**. A **Direct task** on it requires no Podman. It needs the Internet and Credentials permissions and the agent CLI installed and signed in on that machine.
3. Select **Sign in** on each agent of the card to sign in on the machine. Open **Configure** to install other agents or update them.
4. For isolated agents, open the **Isolation (optional)** tab in **Configure**, install Podman on the machine if missing, toggle the agents together and select **Install**. CodeBun builds and tests the shared image on that machine. Keep **Receives tasks** on for its card to send work there.
5. Select **Sign in** for each installed isolated agent you want to use. CodeBun opens the bottom terminal panel and attaches over SSH to the login on that machine. The remote Podman volume holds the account credentials. For older configurations that still use a dedicated API key, the desktop sends that key over SSH to the trusted host for each authorized job.

To prepare Bun, the desktop downloads the official npm `@oven` package for the fixed Bun version 1.4.3, verifies its pinned SHA-512 digest, and sends the archive over SSH. The host extracts it with tar and gzip, validates it, and reuses `~/.local/share/codebun/runtime/1.4.3/bun`. Supported hosts are Linux x64 and arm64 with glibc or musl, and macOS x64 and arm64. Preparation requires no sudo, service, profile changes or extra ports. Passive checks never install Bun. If a manual test of an existing machine reports Bun missing, select **Prepare connector** on its card. This host runtime is separate from the agent CLI and its account, and from Podman and the Bun included in the isolated job image.

CodeBun sends a worker for the requested operation over a separate SSH channel. Probes, agent inventory and installation, direct tasks, browser sessions, receipts and isolated execution have separate bundles. No extra inbound port or permanent service is needed. On supported systems saved profiles use a private OpenSSH control socket with a 60-second idle timeout. A manual connection test uses a fresh connection. The worker has no access to the desktop MCP bridge.

### Certificate-based worker

For a running worker, select **Add machine**, then the folder button (**Import certificates of a paired machine**), pick the paired `client` directory. The machine starts with **Receives tasks** on. CodeBun imports only `worker`, `ca.pem`, `cert.pem` and `key.pem` after a successful check. Older workers can confirm the connection without reporting capabilities. Existing pairs under `~/.config/codebun/machines/<name>` and `~/.config/codebun/live-browser` remain available.

Prefer a VPN address for a VPS. With a public address, allow port 9443 only from the desktop's address. If the provider maps the public address through NAT, create the pair with the public address and start the worker with the address of the server's own network interface.

1. On the desktop create a fresh pair outside the workspace. Replace the address with a private address reachable from the desktop. Give each machine a separate name and certificate pair.

   ```sh
   bash desktop/scripts/pair-browser.sh 192.168.1.20 9443 "$HOME/codebun-pair"
   ```

2. Transfer just the `server` directory over a trusted channel to the other computer. Create its executor configuration as above. In the matching CodeBun checkout on that machine, with Bun and Podman installed, run:

   ```sh
   bun install --frozen-lockfile
   bun desktop/src/host/live/browser-worker.ts 192.168.1.20 9443 "$HOME/server"
   ```

3. Import the `client` folder. The machine starts with **Receives tasks** on. The desktop uses mutual TLS to send a job to `POST /v1/execute`. The worker only enables this endpoint when `executor.json` exists. The worker runs up to four jobs at once and refuses further requests while busy. Any client trusted by that server can use the configured images, networks and secrets. Restrict access to trusted clients. The same worker supports live browser requests if Chrome is installed. Stop it and replace the certificate pair to revoke access.

## Data and changes

This section covers the principal in **Dedicated** mode and delegated tasks sent to a remote machine. A [direct task](#direct-task) follows its own rules.

In a folder outside Git, remote chat and planning run on the selected machine in read-only mode. The executor receives the prompt and conversation context with an empty project file list. CodeBun leaves the folder as it is and checks for a repository again on the next turn. For remote edits, open the root of a Git repository.

In a Git repository, remote turns receive the prompt, the relevant conversation or task context and a filtered snapshot of the active root:

- Regular tracked files and new files that Git does not ignore travel, so uncommitted work travels too. Contents come from the current working directory or the delegate's worktree.
- The snapshot holds up to 12,000 files and 16 MiB before base64 encoding. Each new file can have up to 1 MiB. Source files are copied ahead of other new assets.
- Symlinks, Git metadata, common private key files and names such as `.env` are excluded.
- Files that the user attaches to a message or to the goal travel as numbered copies under `.codebun-attachments/`. The same protected names apply to them, including the folders they come from. A path mentioned by an agent never counts as an attachment, and changes to the copies never return to the project.
- The folder name `.codebun-attachments/` is reserved: project files inside it stay on this computer.
- A missing required recipe file, an omitted source file and an omitted file the request names block the dispatch. For other omissions the desktop logs a summary and sends a bounded list to the agent.

**A filename filter cannot detect secrets embedded in source, diffs, prompts or history.** Trust both the destination and the image with this information. Network permissions inside a job do not prevent transmission to the selected worker.

The image receives an [ExecutionJob](../desktop/src/host/execution/job.ts) as JSON on stdin and writes one JSON object to stdout: `text`, and optionally a Git `patch`, the `usage` the provider reported and the `checks` of the recipe, in command order. A reply with any other shape leaves the outcome unknown. The [example entrypoint](../desktop/executor/agent.mjs) rebuilds a temporary repository. File modes, untracked dependencies, other roots, Git history and the desktop's MCP servers are unavailable. The image needs its own build tools.

- Claude Code can run commands inside the container during editing jobs.
- Codex relies on its own command sandbox, which does not start under the container restrictions, so count on file edits only.
- Claude Code in read-only jobs and OpenCode have file tools only.

Remote jobs are stateless. The principal in **Dedicated** mode uses a [host bridge](../desktop/src/host/execution/principal.ts) for delegation and Goal actions. The container has no direct connection to desktop MCP servers.

The host checks the returned paths and compares affected files with the snapshot before applying an edit. Read-only jobs cannot apply patches. Principal edits go to the active root. Delegate edits stay in the worktree for normal review and incorporation. Remote delegation skips the repository's worktree setup and finish commands. The local desktop continues to manage Git, checkpoints, reviews and the conversation. Use trusted local repositories and Git configuration.

### Project recipes and Goals

Place a JSON object in `.codebun/recipe.json` at the active root: a regular file of at most 16 KiB with only the fields below. Review its commands under **Execution and environments → Project → Project recipe** and choose **Enable** while the session is idle. Approval is local to the folder and the exact file contents. Changing the file requires fresh approval, and a file that can no longer be read stops counting as enabled. Choose **Disable** to revoke it. Enable only recipes from trusted projects.

```json
{
  "files": ["package.json", "bun.lock"],
  "tools": ["bun", "git"],
  "prepare": [["bun", "install", "--frozen-lockfile"]],
  "verify": [
    ["bun", "run", "typecheck"],
    ["bun", "test"]
  ],
  "goal": {
    "maxTurns": 10,
    "maxAttempts": 3,
    "maxMinutes": 30,
    "maxTokens": 120000,
    "maxCostUsd": 5,
    "checks": [["git", "diff", "--check"]]
  }
}
```

All fields are optional. Commands are argument arrays: up to 12 commands per list and 32 arguments per command. For remote editing jobs the managed image checks `tools`, runs `prepare` before the agent and runs `verify` after capturing its patch. Read-only jobs skip these commands. Dependency installation needs the corresponding network access.

- The patch holds only the paths the agent changed after `prepare`. Like a local worktree delivery, it reaches the project without the files the project ignores.
- During `verify` those edits are the unstaged changes of the working tree, so `git diff --check` inspects exactly the delivery.
- When an edit swaps a file for a folder or the reverse, the removal shows as staged, because the Git index cannot hold both paths. A patch that would leave such a swap half done in the project is refused before any file changes.
- A delivery with a failed check cannot be integrated by a dedicated principal. When the principal's own edit fails a check, the edit is applied and the conversation records the failed commands.
- A reply without the expected checks fails the task. Update the image when that happens.

Goal checks run only on a completion request, in the active folder for a local principal and in the isolated image for a dedicated principal. A failed check keeps the Goal open. A dedicated Goal also stays open when the project changed while its checks ran remotely.

- A verification with Goal checks counts as an attempt. So does a completion request of a dedicated principal that the desktop refuses: a failed recipe check, a changed project, an edit in the same reply or missing checks. A turn that ends in an error counts as a turn.
- Turn and elapsed-time limits are checked at turn boundaries. Each exchange of a dedicated principal with the desktop counts as a turn.
- Token and cost limits use the usage reported by providers, including delegates.
- Once a limit is reached, waiting tasks are cancelled as the queue reaches them and the requests of a dedicated principal are refused, except reporting a blocker.

The Goal gauge shows configured limits and recorded results. A running command can cross a limit, and a provider may omit usage or prices. These limits cannot guarantee a spending cap.

### Local integration checks

An approved recipe can include the optional `integration` command list. Each command runs in order on the local principal's computer before a reviewed delegate patch reaches the destination. A temporary Git worktree holds the three-way merge with the current project, including unrelated local edits. This worktree starts without ignored dependencies. Put any required preparation in the same list. Remote `prepare` and the delegate setup hook do not run implicitly.

```json
{
  "integration": [
    ["bun", "install", "--frozen-lockfile"],
    ["bun", "run", "typecheck"],
    ["bun", "test"]
  ]
}
```

Only enable commands you trust with the merged code and access to the host. Checks share a ten-minute limit. A failed command, a changed candidate or a revoked approval during verification leaves the delivery pending with an error. Correct the problem and retry the reviewed revision. The destination is checked again before writing. A dedicated principal refuses a required local check and never runs it on the host. Projects without this field keep their existing commands. To remove the checks, edit the recipe and approve its new contents.

### Delegation and recovery

The desktop bridge exposes five read-only queries. Use `list_machines` to discover machine IDs, `get_machine_status` and `get_machine_capabilities` to inspect resources and `get_machine_tasks` and `get_remote_task_result` to inspect managed work. These queries do not start jobs or apply patches. In `spawn_agent`, `requires.tools` and `requires.browser` constrain host selection, `requires.tests` prefers local execution in Hybrid, and `requires.mcp` needs the desktop bridge. Explicit destinations and remote-only rules still apply.

The dedicated principal can request up to three isolated delegates per turn, within the conversation's agent limit and with automatic delegation on. Each coordination exchange uses a fresh remote job, up to six exchanges per turn. A delegation can supply a name, requirements, dependency IDs and a retry_of task ID. The principal can wait for the batch or request background execution and then wait for or interrupt individual tasks from that turn. Failed starts are reported alongside successful deliveries. At the exchange limit the desktop returns the available reports without marking the goal complete.

- The desktop checks a per-turn identifier and accepts only the supported requests. A request it cannot read goes back to the principal with the reason.
- It waits for results and returns checks, findings and a diff of up to 64,000 characters. Larger diffs stay available for manual review.
- The bridge incorporates only an exact revision returned in full during that turn, without failed checks or open findings. If automatic review is enabled, the review must have completed.

A worker advertising recovery stores completed replies, including patches, in a private per-user cache. Receipts can be read for five minutes. New writes prune expired receipts and retain up to 16 recent results.

- Direct tasks with a receipt run in a separate process. Certificate workers also separate receipt-backed jobs from the request lifetime. A unique receipt reserves a job before execution. Accepted, running, finished and cancellation markers expire after one hour. An explicit stop sends a cancellation request, which requires connectivity.
- After a connection loss, CodeBun queries the receipt without repeating the job. As long as the worker reports that the job is pending, CodeBun keeps checking within a bounded recovery window.
- A connection that fails before the job is sent is a setup error. A reply lost by a worker without receipts, or a reply outside the contract, leaves the task unknown instead of sending it again.
- **Recover result** in the desktop task header asks for the receipt again, including after reopening a session. The machine must still be enabled at the same address. For isolated edits the worktree must match the snapshot that was sent. An approved recipe must find its checks in the reply.
- Missing receipts, changed files and interrupted workers can require manual reconciliation. Direct tasks recover only their reply. Edits already made on the remote host stay there.

### Reviewing work

In the Inspector, **Deliveries** lists completed delegated work that has a result, changes or an evaluation. **Pending** gathers what needs attention:

- Tasks that wait for an answer, failed or ended with an unknown result.
- Deliveries whose evaluation failed and changes that are still pending or in conflict. A completed delivery can appear in both lists.
- The latest review of a delivery while it has open findings, failed or lost its result.
- On the desktop, pending requests of this session and other saved sessions of the project. The phone page lists the tasks of the current conversation.

Select a task to inspect the destination, command results and changes. **Activity → History** records state transitions and transferred bytes. **Review → Since last review** shows changes from the last completed review when its Git snapshot is available, up to 80,000 characters. The reviewer also receives the full review context and earlier findings.

Local worktree finish actions can save evidence in the directory named by `CODEBUN_EVIDENCE_DIR`. CodeBun lists up to 24 regular files in that directory, including screenshots, videos, logs and reports. Use the folder icon to locate a file or the copy icon to copy its path. Session cleanup removes the evidence directory. The remote page shows filenames and verification status. It excludes receipt identifiers, machine settings, evidence paths and incremental patches.
