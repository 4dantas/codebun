# Copiloto

Agents can see your screens and use the mouse and keyboard of the computer running CodeBun for tasks that need a graphical application. A connected agent can use the tool as principal or as an editing delegate. You give permission once. After that, CodeBun only asks before critical actions.

Copiloto works on Linux with GNOME on Wayland, with XWayland available for the control panel. It reads the screen with the `gst-launch-1.0` command and the PipeWire plugin of GStreamer, which must be installed. On other systems the setting explains this and agents do not receive the tool.

## Give permission

Copiloto is off until you install it in **Extensions**. CodeBun remembers this choice. Selecting a mode in the settings never installs the extension.

The first time an agent needs the computer, a panel above the other windows shows its name and its purpose:

- **Always allow** starts now and switches Copiloto to **Automatic**. Agents no longer ask to start, in any conversation, also after you restart CodeBun.
- **Just this time** allows it until the agent releases the computer or the turn ends.
- **Deny** refuses it until the turn ends.

With CodeBun focused and the chat field empty, press **Ctrl+Enter** for **Just this time** or **Ctrl+Esc** for **Deny**. For a critical request, **Ctrl+Enter** allows the single action or all the numbered actions shown. The shortcut hints appear beside the corresponding buttons. Both shortcuts have the same brief delay as clicking. **Always allow** requires an explicit button choice.

When another application has focus, the panel requests the same two shortcuts through the desktop portal after the delay. GNOME may ask you to approve or choose the keys. The panel shows the shortcuts the system grants and releases them when you respond, the request closes or you return to CodeBun. If the system does not grant a shortcut, use the buttons or switch back to CodeBun. Editors, terminals, dialogs and nonempty message fields inside CodeBun keep their usual shortcuts.

There is no GNOME sharing dialog and no screen to choose. The permission covers every connected monitor.

In **Automatic**, the panel shows the agent and its purpose and counts down three seconds before each start. Select **Stop** to cancel before the agent sees the screen. If the panel cannot show the notice within ten seconds, CodeBun cancels the start.

To be asked again before each use, open **Settings → Copiloto** and select **Ask**. This also stops an agent that is using the computer. Uninstalling the extension stops it and removes the tool.

## Ask from chat

Type `@` and choose **Copiloto**. The pointer icon and the **Feature** category appear beside the name in the suggestions list. Filter by name or by the localized category, such as `@feat` in English or `@func` in Portuguese. In the message field, `@Copiloto` uses the same style as other mentions.

Describe what you want the current agent to do. For example, send `@Copiloto show me where to change the language in this app`. You can also type the mention directly, including `@ Copiloto` or `@copiloto`. Send `@Copiloto` on its own to ask about its capabilities.

The suggestion appears when the current agent can use the extension. The mention does not install Copiloto, switch agents, give permission or attach a screenshot. When you install or remove the extension during a conversation, the agent's tools update on the next turn.

## Follow, pause or stop

While an agent has the computer, a small bar above the other windows shows what it is doing now, such as **Clicking “Save”**, **Typing “…”** or **Pressing ctrl+s**, with the agent's name and its purpose below. When the step happens on a monitor other than the primary one, the bar names the screen.

The agent’s colored pointer glides between targets on the same monitor along a shallow arc, speeding up and slowing down smoothly, and its tip lands on the target. The face trails behind the arrow as if pulled through liquid: it lags and stretches away while the arrow travels, the arrow turns toward where it is going, and the face swings back to its place and settles after the arrow stops. Near an edge, the face rests on the inner side of the tip to stay on screen. During a drag the marker follows the path between input events. These visual transitions send no extra input. The pointer and drag destination ring share a darker shade of the face color, which stays the same across monitors for the session.

The agent narrows its eyes as it moves, smiles with its eyes after a click or drag and looks in the direction of vertical scrolling. It blinks while waiting and raises one eye when pointing something out. A small amber triangle on the face marks a pending action request. The agent's name stays in the bar. The marker does not receive clicks. When a monitor cannot be matched to an XWayland display, everything else works without the marker.

- **Pause** makes the agent wait until you select **Resume**. It then looks at the screen again before it continues. An agent that releases the computer while you hold it paused cannot use it again until the turn ends.
- **Stop** ends the control and cancels what the agent was doing on the screen. Agents of that conversation cannot use the computer again until the turn ends. The orange indicator in the GNOME top bar does the same. Control also stops if the panel closes, so an agent never works without it.

The bar and pointer fade out briefly for a screenshot and fade back in at the same position. A local check before an action hides only the overlays that could cover the area being checked. When the agent clicks, scrolls or drags on the primary monitor, the bar lets the input through for that moment only. For a field under the bar, that moment is the touch that gives the field the keyboard, so **Pause** and **Stop** answer while the agent types.

The agent acts on one step at a time. A step that arrives while another is still running does nothing: the agent receives the current screen and decides again.

If the monitors change while an agent works, CodeBun releases the computer and the agent starts again with the new arrangement, after the same permission or notice.

Switching conversations does not stop the agent. Its panel stays available above every window. Only one agent at a time can use the computer, across all CodeBun windows.

## Use the computer at the same time

You can keep working while an agent uses the computer. **Use the computer at the same time** is on by default in **Settings → Copiloto**. A change applies the next time an agent starts.

- **The agent works in your pauses.** Each step waits until the mouse and keyboard rest for less than half a second, so nothing arrives in the middle of a word or a drag. While it waits, the bar shows **Waiting for you to pause**. If you return before the step is sent, nothing is sent and the step waits for your next pause. After a minute without a pause, or four pauses that you ended first, the agent is told that you are busy and decides again. It starts and looks at the screens without waiting.
- **Clicks and scrolling leave your mouse alone.** The agent sends left clicks, double clicks and scrolling as touches. Your pointer stays where it is, and the agent’s pointer shows where the agent acted.
- **Its keys go to the field it names.** The agent gives the place and the label of the field. Before it types or presses a shortcut, it touches that field, unless it still has the keyboard there. It keeps the keyboard only after typing or an editing shortcut such as `Ctrl+A`, on the same monitor, and while you touch nothing: after `Enter`, `Tab` or any other shortcut it touches the field again. If you use the mouse or keyboard while it types, it stops at once and looks at the screen again.
- **Some steps borrow your mouse.** Dragging, right and middle clicks, triple clicks and applications that ignore touches need the real pointer. It jumps to the agent's target for that step and stays there.
- **Scrolling starts where the agent points.** Near an edge of the screen the finger has little room, so the agent scrolls in several short strokes.

What to expect while you share the computer:

- The window the agent touches comes to the front and takes the keyboard. Click your own window again before you continue typing, or your keys go to the agent's window.
- After a touch, GNOME hides your pointer until you move the mouse.
- The agent acts on what is visible at the place it saw. If you cover or change that place, the step is cancelled and the agent looks again.
- The agent keeps receiving screenshots of every screen while you work.
- One short key press or click of yours can go unnoticed while the agent is typing or touching.
- An application that ignores touches does not give the keyboard to the field the agent touches. The agent sees that nothing changed and repeats the step with the real mouse.

### Take turns instead

With the setting off, the agent and you use the computer one at a time, and every step of the agent uses the real mouse and keyboard.

- **Move the mouse** to take over. The agent pauses, its pointer leaves the screen, and it receives no screenshot while you work. When you stop, the bar counts down five seconds and the agent continues by itself, after looking at the screen again. Typing also takes over.
- **Keep paused**, on the bar while you are in control, cancels that return. The agent then waits until you select **Resume**.
- An agent starts only after the mouse and keyboard rest for a moment. If you are using them, the panel asks you to let go. After ten seconds it treats you as in control and waits for you to stop.

## Let the agent guide you

An agent can point instead of acting, for a step that only you should do, such as typing a password. The agent’s pointer shows where, the panel shows what the agent asks you to do, and nothing is clicked or typed. The panel moves away when it would cover the place.

Do the step with your mouse and keyboard. The pointer and the request stay visible while you work. Five seconds after you stop, the agent looks at the screen and continues, also when you share the computer. If you do nothing for thirty seconds, the agent is told so and decides whether to keep waiting or to ask you in the chat. The pointer leaves the screen when the turn ends.

## Automatic permissions

On a critical action, **Allow** approves just the displayed request. The arrow beside it offers two more choices. Both approve the displayed request and apply only until the agent releases control or the control session ends. **Always allow** separately controls whether Copiloto asks to start.

- **Allow and enable automatic mode** lets the conversation’s model assess later clicks. Select **Auto** or **AI checking** to turn it off.
- **Allow and enable Bypass** skips confirmation and AI checks for all subsequent inputs, including typing, shortcuts, sequences, sending, deleting and paying. Select **Bypass** on the control bar to restore manual confirmation. Prior refusals, screen checks and the controls to pause or stop still apply.

In automatic mode, each assessment uses tokens in a separate read-only session. The model receives the user’s task, the click target, the stated purpose and context, and the monitor number or the website on Autopiloto. It receives no additional screenshot. Only an explicit approval of a low-risk single left click lets the agent proceed. Higher-risk actions such as deletion, payment and sending, critical keyboard input, drags and sequences still ask you. If the model is unsure, unavailable or takes longer than 20 seconds, you decide. The usual checks for changes on screen and prior refusals still apply.

## Critical actions

By default both modes ask before a critical click, drag, text or shortcut. Other steps run at once. The request shows what the agent wants to do and why CodeBun asks, and the agent’s pointer marks the place. A ring marks the destination of a drag.

| Reason | Examples |
|---|---|
| The agent marks the action as critical | Losing unsaved work, changing system settings |
| The label or purpose describes a consequence | Delete, send, publish, buy, pay, install, sign out, grant access, confirm |
| The shortcut can delete, send or close | `Delete`, `Shift+Delete`, `Ctrl+Enter`, `Alt+F4`, `Ctrl+Q`, `Ctrl+W` |
| The typed text contains a destructive command | `rm -rf`, `sudo`, `git push --force`, `DROP TABLE`, also when typed in parts |
| The typed text looks like a secret | Private keys, access tokens, card numbers |

When the agent can foresee the critical actions of a task, such as the buttons of a form, a wizard or a chain of dialogs, it asks once for all of them. The request lists the action it is about to send and up to eight more it expects, each with its target label, text or shortcut, together with their context (the application and the document, form, account or recipient) and their shared goal. Denying the request refuses every listed action.

Only the first action runs after approval. The agent requests each of the others as its own step when it reaches it, after a fresh screenshot, and CodeBun sends it without asking again when it has the same context and the same target label, text or shortcut as a listed action. Each listed action runs once, in any order, and ordinary steps may come between them. An action that was not listed asks on its own, and the rest of the list stays approved. The approval ends when you press **Pause** or **Stop**, when the agent releases the computer, when the turn ends, when the agent looks at another monitor or changes the context, and when you deny a later request. An approved action that could not be sent, because the screen changed or you were busy, stays approved for the agent's next attempt.

Before sending an approved action, CodeBun compares the whole screen with the agent's latest screenshot, ignoring small visual changes. A significant change cancels the action and the agent looks again. On a constantly changing screen, as with a video, it compares the area around the target and sends keys without a field without comparing. For steps that do not ask, CodeBun compares only the area around a click or drag, or around the field the agent names for its text or shortcut. While you share the computer, CodeBun refuses text and shortcuts without the place and the label of a field, makes this comparison after your pause, and judges the touch that gives the field the keyboard by that label, like a click. When you take turns, the keys go to whatever window has the focus and the agent's field is ignored.

If the agent repeats a refused action in the same control session, CodeBun refuses it again without asking. This also applies to every action in a refused list.

The agent cannot approve its own requests. After each click or key it sends with the real mouse or keyboard, CodeBun ignores commands from its main window that give permission, send messages or change settings for a moment. Touches do not cause this pause: the CodeBun window does not react to them, and the bar lets them through to what is under it. While the panel shows a request, the agent sends nothing.

## Limits

- Screenshots go to the provider of the agent's model, like any image in the conversation. Close or cover private content on every monitor before allowing control.
- CodeBun judges an action by the label, the purpose, the keys and the text the agent supplies. It cannot check what a button really does. An agent that describes a button wrongly can press it without a question.
- Agents run with their native permission bypass. An agent with a shell can start programs without this tool. Copiloto governs the mouse and keyboard, not commands.
- The agent types with the current keyboard layout, up to 1,000 characters at a time, or fewer when many of them need an accent key. If the layout cannot produce a character, nothing is typed and the agent is told why. The first use of the keyboard taps Shift once to prepare the virtual keyboard.
- Text on the screen can try to instruct the agent. The tool tells agents to treat it as untrusted content.
- Agents in Plan mode, isolated principals and delegates, SSH tasks, read-only delegates and the call attendant do not receive the tool.

## How it works

Agents call `control_computer` on the CodeBun MCP bridge with one step at a time: `screenshot`, `click`, `drag`, `scroll`, `text`, `key`, `point`, `wait` or `release`. Each step returns a new screenshot, and coordinates are pixels of the latest one. `point` shows the pointer without sending input and returns after you act or after a short wait. `text` and `key` accept the `x`, `y` and `target` of the field that must receive them, and `usesMouse` repeats a step with the real mouse when an application ignores the touch. The conversation lists each step by what it did, such as **Clicked Save**. With several monitors, a requested screenshot lists them and `screen` chooses which one to look at. Screen 1 is the primary monitor.

To propose a sequence, the agent includes the inputs it foresees as the list `next` in the first call, each with its `type` and its `target`, `text` or `keys`, and names the `context`. Later calls send each listed input as an ordinary step with the same `context`, its coordinates and its other parameters. Session activation stays separate.

The host in `desktop/src/host/computer-control` holds the session, the permission, the approvals and the turn limit. The rules for critical actions are in `src/domain/computer-control/critical-actions.ts`. A separate process of the native executable (`codebun-ui computer-control`, in `desktop/native/src/computer_control`) captures the screens and sends the input. It talks to the GNOME compositor directly, through the `org.gnome.Mutter.RemoteDesktop`, `org.gnome.Mutter.ScreenCast` and `org.gnome.Mutter.DisplayConfig` interfaces of the session bus, instead of the desktop portal that opens the sharing dialog. It speaks JSON lines with the host, as declared in `desktop/src/contracts/computer-control.ts`. While you share the computer, it sends clicks and scrolling through the touch methods of the same GNOME interface and reads the idle time of the session to find your pauses. Stopping kills that process, which closes the session in GNOME. The same process uses X11 window opacity for transitions and unmaps the pointer during captures that include its position.
