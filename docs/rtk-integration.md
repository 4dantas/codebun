# RTK in CodeBun

RTK is an optional tool that compresses command output. CodeBun looks for it on `PATH` first. Without it, **Install** in **Extensions** downloads the RTK OSS release from GitHub, checks its SHA-256 and keeps it in `<state>/rtk/rtk`; a successful install turns **Use RTK** on. **Use RTK** controls how CodeBun prepares new sessions. The managed copy is added to `PATH` only for agent sessions, so the rest of the computer does not see it.

If the agent has no existing integration, CodeBun prepares a hook for Claude or instructs other engines to prefix commands with `rtk`. Existing configuration takes precedence. Agents decide whether to follow the instruction, so some commands may bypass RTK.

**Configure** runs `rtk init` in a terminal and changes the agent's configuration. The hooks it writes call `rtk` by name, so Configure needs RTK on the user's `PATH` and refuses with only the managed copy. The interface also displays savings reported by RTK when available.

Run tests, lint, type checks and builds without piping their output through filters. RTK already summarizes the results. Omit the prefix when you need the full output.
