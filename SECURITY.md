# Security policy

## Supported versions

Only the latest release receives security fixes. CodeBun is in `0.x`; fixes are not backported to older minor versions.

## Reporting a vulnerability

Do not open a public issue. Report it privately through [GitHub's private vulnerability reporting](https://github.com/4dantas/codebun/security/advisories/new).

Include what an attacker can do, the steps or a proof of concept, and the version (`cb --version`). You will get an acknowledgement within 7 days and a plan for a fix after the report is confirmed. Once a fix is released, the advisory is published with credit to you unless you prefer otherwise.

## Scope

CodeBun starts the vendor agent CLIs with their permission prompts bypassed and runs their tools on your machine; see [Using CodeBun](docs/usage.md#modes-and-native-reasoning-controls). Worktrees separate changes but are not a sandbox. Reports about what an agent decides to do with those permissions belong to the agent's vendor; reports about CodeBun widening access beyond what it documents belong here.
