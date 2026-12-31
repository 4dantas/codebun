# Live view

## Watch an isolated job

In **Orchestrator → Monitor**, each running principal or delegate has its own preview. Select **Follow live** on a preview to enlarge it. For a delegate, you can also open its card and select **Live**. Previews and isolated desktop screens refresh about once a second while visible. An open browser live view refreshes several times a second. The feed ends with the turn. If the screen never appears, check the installation in **Configure execution** and, for an older managed image, select **Update and test** in [Execution settings](execution.md). Certificate-based workers need the corresponding worker update as well.

The bundled image starts a private 1024 × 640 display inside the job when **Live view** is allowed. It shows file activity in the project and windows opened by the agent, including local static HTML previews in NetSurf. It is view-only. The display is separate from the host desktop and the agent’s command output. Filenames and open windows can contain sensitive information. To block viewing, open **Orchestrator configuration → Execution and environments** and disable **Live view** in the **Browser** box.

While a preview is visible, CodeBun requests each frame over the job’s existing Podman input and output. The image captures the display inside the job. This works with both `krun` and `crun`, locally, over SSH and through the paired worker’s authenticated `/v1/display` endpoint. Older images use `podman exec` for captures, which works with `crun`. Update the image to capture frames with `krun`. The display requires no public desktop port and leaves the job’s network permissions unchanged.

## Follow a standard delegate’s browser

Ask the principal to delegate a visual task using `live_browser`. For example, “Have a delegate open http://127.0.0.1:3000 with live_browser and wait for me to check the form.” Click the **Live** card to follow the page. **Monitor** shows read-only previews in the orchestrator, refreshing about once a second. Opening a task pauses the other previews.

The inspector opens in view-only mode. **Take control** blocks the delegate’s browser commands and enables clicks, scrolling, typing and navigation keys. **Return control** releases the page. The delegate can then call `view` to inspect the current state. Closing the panel or switching tasks releases control. A lease expires after five seconds without a renewal. The command lock applies to this browser only. Other delegate tools can keep running.

The browser opens a temporary profile on the first `open` command. Each task owns one page at 1024 × 640. Only an active viewer requests periodic images. The agent also receives a screenshot in response to its own actions. A screen may contain sensitive information and become part of the model’s context. Keep passwords and tokens out of ordinary browser actions and manual typing. Clipboard shortcuts and downloads are disabled. Closing the browser or ending the task ends the session.

For a [private fill](agent-extensions.md#private-actions), an editing delegate can request `use_secret` with the exact HTTPS origin and a selector for one visible, editable text or password input. This requires an open local browser with agent control. The native card shows the destination and selector. CodeBun verifies the page and the same input again immediately before filling. The page can read or store the value. Once the write starts, snapshots and agent actions are blocked until close. The tool fills the field without pressing Submit. Remote browsers and frames inside other pages are unsupported.

## Run the browser on another machine

By default, Chrome or Chromium runs on the computer running CodeBun. An optional worker moves the browser to a trusted machine. The agent CLI, worktree and terminal stay on the original computer. In the browser, `localhost` refers to the worker. The worker receives page addresses, browser actions and manual input. It can access the network available to its operating system account. Use a dedicated unprivileged account with restricted network access. The profile separates cookies and browser state. It provides no VM boundary.

1. Choose a private IP address or DNS name reachable from the desktop. In a trusted checkout, create one pair of credentials outside the workspace with Bash and OpenSSL. Replace the example address with the worker's address.

   ```sh
   bash desktop/scripts/pair-browser.sh 192.168.1.20 9443 "$HOME/codebun-pair"
   ```

2. Transfer only the `server` directory to the worker over a trusted channel. Keep each private key readable only by its owner. On that machine, use a checkout with the same version, Bun and Chrome or Chromium installed. From the repository root, run the following commands with the actual address and server directory.

   ```sh
   bun install --frozen-lockfile
   bun desktop/src/host/live/browser-worker.ts 192.168.1.20 9443 "$HOME/server"
   ```

3. On the desktop, enable this worker for new live browsers using the Automatic destination. For named machines and per-project selection see [Execution environments](execution.md). Keep the four files together. The commands below require a new destination directory.

   ```sh
   mkdir -p "$HOME/.config/codebun"
   mkdir -m 700 "$HOME/.config/codebun/live-browser" &&
     cp "$HOME/codebun-pair/client/"* "$HOME/.config/codebun/live-browser/"
   ```

4. Ask a new delegate to open a page the worker can reach. Check for **Remote browser** in the inspector. To return to local browsing, move the `worker` file out of the configuration directory and close active browsers. Stop the worker to disconnect existing clients.

The worker uses a separate authenticated WebSocket per browser. Both peers present certificates. The endpoint accepts a fixed set of browser actions. Chrome uses private pipes without a DevTools listener. A failed connection does not retry the action locally. If the connection drops, start a fresh page with `open`. The server allows up to eight concurrent connections. The generated certificates expire in 90 days. To renew them or revoke a lost key, stop the worker, generate a new pair, replace both directories and restart the worker.
