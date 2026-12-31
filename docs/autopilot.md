# Autopiloto

Autopiloto gives an agent a screen of its own: a small Linux machine on this computer that starts when the agent needs it and stops afterwards. The agent keeps working in its worktree with its usual CLI. You keep your mouse, keyboard and windows, and watch the agent's screen in the side panel when you want.

| Feature | Where the agent acts | When it fits |
|---|---|---|
| [Copiloto](computer-control.md) | Your screen, with you | You want help with something you are doing |
| **Autopiloto** | A machine of its own on this computer | The agent must operate or test something without interrupting you |
| [Remote machines](execution.md) | Another computer | The whole agent runs elsewhere |

The screen is always Linux. It suits websites, web applications and Linux programs. It cannot run a Windows or macOS application.

## Install

Install **Autopiloto** in **Extensions**. CodeBun prepares the machine in the background: the virtual machine runtime, the image with the browser, and a test. **Settings → Autopiloto** shows the progress. The image takes about 1 GB of disk. No administrator password is needed.

It requires Linux with Podman in rootless mode and access to `/dev/kvm`. If this computer cannot start a virtual machine, CodeBun asks before using a container instead, because a container shares the system kernel with your computer. On macOS and Windows the setting says that Autopiloto is not available.

**Remove** in the settings and **Uninstall** in Extensions delete the runtime CodeBun downloaded, its images and the saved logins. A Podman that was already installed stays.

When a CodeBun update changes the machine, CodeBun prepares the new image in the background the next time it opens. The logins you keep stay.

## Use it

Ask for something that needs a screen, or type `@Autopiloto` followed by the task. An agent can also decide to use it. There is no request to start: the conversation shows **Autopiloto on** with **View screen**. The panel opens only when you ask for it.

Open **Orchestrator → Agents** beside the chat to see this conversation’s Autopiloto screens, the agent on each one and any requests waiting for you. Choose a screen or select **View screen** in the chat. The back arrow returns to the agents, and **Maximize** enlarges the live screen. Closing the panel leaves the screen running.

The live view shows the current step and these controls.

- **Take control** gives you the mouse and keyboard of that screen. The agent sends nothing and receives no image until you select **Return to agent**. It then looks at the screen again before it continues. **Ctrl+Esc** moves the keyboard out of that screen, back to the buttons of the panel.
- **Pause** appears while the agent works and is not waiting for you. It makes the agent wait until you select **Resume** or the turn ends.
- **Stop** turns that screen off and keeps the others. Its agent cannot turn on a new one until the turn ends. The automatic turns of a goal count as one turn, so it stays off until you send another message. If it is the main agent, its delegates cannot either.

## Several screens

Each agent has a screen of its own, so delegates and conversations work at the same time. An agent opens more named screens when a task needs them, such as a buyer and a seller who talk to each other. With two or more in a conversation, the panel lists them above the live screen, with a mark on the ones that wait for you.

There is no fixed number of screens. The free memory decides, as [Memory](#memory) describes. The screens run with a lower processor priority than your programs, and if the computer runs out of memory the system closes them first.

## When the agent needs you

A waiting screen appears in the conversation, in the mark of the session in the sidebar and, when the CodeBun window is not in front, as a system notification.

| The agent needs | What you see | What you do |
|---|---|---|
| Permission for a critical step | The step and the site it affects, with **See request** | **Allow** or **Deny** over the live screen |
| You to do a step, such as a captcha or a code you received | What to do, with **Take control** | Do it on the screen and select **Return to agent**, or select **Not now** |
| A password | The card of the saved secrets, with the destination | Choose or type the secret, and confirm |

To type a password yourself, take control of the screen. That closes the secret card, and the agent does not see the screen until you return it. It then sees what is open, so finish the sign-in first.

The phone page does not answer these two: taking control and passwords need the computer.

## Memory

Each screen can use up to 2 GB of memory, or 3 or 4 GB if you change the limit. It takes from the computer only what it uses. CodeBun measures the free memory before each start, reserves the whole limit of the screens already on, and starts only when the new one leaves free the larger of 4 GB and a quarter of the total. If it does not fit, CodeBun turns off the screen that has been idle the longest, in any conversation. It never turns off one in use. With none idle, the agent is told and continues with what does not need a new screen.

The screen stays ready between turns and turns off after five minutes without use, or earlier when the computer is short of memory and the screen is idle. While you control it, only your mouse and keyboard count as use. A paused turn keeps it on. The time is a setting.

## Files and network

The machine starts empty. When the agent needs the project there, it receives a copy without ignored files and without files that usually hold credentials, such as `.env`, `.envrc` and `.git-credentials`. Nothing in the machine changes your project. A file the agent saves from it goes to a folder of the session in the CodeBun state.

Everything in the machine is deleted when it turns off. **Keep logins in this project** keeps the browser profile, so the agent finds its sites signed in the next time. One screen at a time uses that profile. Another one of the same project starts signed out, and its agent is told. Turning it off deletes the saved profile.

The machine has no network of its own. Each connection passes through CodeBun, which allows public addresses while **Internet access** is on and always refuses your local network. Turning it off also blocks new connections of a screen that is already on. A `localhost` address of this computer works after the agent opens it, for that port only, so the agent can test a development server that runs in the worktree. The ports CodeBun itself uses are never reachable.

## What asks for permission

Browsing, clicking, typing and running commands in the machine do not ask. On a public website, CodeBun asks before a step that sends, buys, publishes, deletes or changes access, with the same rules as [Copiloto](computer-control.md#critical-actions). It does not ask when the only pages in view are `localhost` pages or when no browser is open, because everything there is disposable. While a public page is visible, the same steps ask even if another window has the focus. A `localhost` page that embeds a public one asks too.

The request appears over the screen in the side panel and in the conversation, with the site it affects. **Allow** approves the displayed request. Its arrow offers **Allow and enable automatic mode** for [AI permission decisions](computer-control.md#automatic-permissions) on later clicks. **Allow and enable Bypass** skips confirmation and AI checks for all later inputs on this screen, even sending, deleting or paying.

Both choices apply across sites and turns while this screen stays open. Select **Auto**, **AI checking** or **Bypass** to restore manual confirmation, or stop the screen to clear the choice. Other screens keep their own settings. Requests for help and access to saved secrets still require you.

CodeBun judges a step by what the agent says about it and by the pages in view. A command the agent runs in the machine is not judged, just like a command it runs in its worktree.

## Passwords

An agent never types a password. It asks for a [saved secret](agent-extensions.md#private-actions) by name, and you confirm each use with the destination in view. CodeBun checks that the page has the approved address and that the field exists, stops the images, fills the field and submits the form. Images return after the page changes. If the form stays open, CodeBun clears the field first. If the site puts the value in the page address, CodeBun closes that page, in any tab, and forgets its address before the images return, and the agent is told that the sign-in failed.

The agent receives only the confirmation. The site you approve receives the value and can keep it. A `localhost` page is served by a program of this computer that the agent may control, so the confirmation says it. Use a test password there.

## How it works

Agents call `use_autopilot` on the CodeBun MCP bridge with one step at a time. The controller in `desktop/src/host/autopilot` owns the session, the approvals and the idle time, and shares its rules for critical steps with Copiloto. `desktop/src/host/autopilot/vm` installs, starts and stops the machine with Podman and the `krun` runtime, which starts a microVM with its own kernel.

Inside the machine, a program written in Rust captures the screen and sends the input. It talks to CodeBun over the standard input and output of the container, so no port is open. [The folder of the machine](../desktop/autopilot/README.md) describes that channel.
