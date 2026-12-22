# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Stack

Orca plugin (manifest v2, `trusted-worker`). The panel is an Orca "components" panel: TSX over Orca's own component kit (Stack, Row, Box, List, ListItem, Tree, Table, Tabs, Collapsible, Callout, Badge, KeyValue, Field, Input, Select, Button, IconButton …). No CSS, no custom fonts or colours: Orca's light/dark theme draws everything. The worker runs the bundled `ado` CLI (`cli/ado.py`).

## Users

chinggis-systems engineers who work Azure DevOps tasks and bugs with AI agents (Claude Code, Codex) inside Orca. The panel sits in Orca's narrow right sidebar (about 380 px) next to the agent terminals. They open it most often to **pick the next task and start it**: set it Active, create a worktree on a policy branch and launch an agent. Then they come back to resolve it with their confirmed hours and the Token.

## Product Purpose

Make the team's ADO work-item standard (empire.wiki `Work item стандарт` v0.6.0, `Task үүсгэх & хугацаа` v2.0.0, `SP estimation baseline` v1.4.0) and the Git/PR rules of the `Agent guideline` v0.2.0 the path of least resistance while costing no LLM tokens. The panel shows the engineer's own work, ordered by what matters, and turns "start" and "finish" into one guided step each. Success is that an engineer can see what is in progress, pick the next item and start an agent without opening ADO. The policy is followed because the tool does it, not because people remember it.

## Positioning

The only ADO view that sits beside the agents doing the work. Starting a task from it creates the worktree and agent with the right branch, `AB#` link and policy prompt. The policy checks live in the CLI, so the panel and the agents obey the same rules.

## Operating Context

- Used during the working day, glanced at between agent runs. Sessions are short and the panel is narrow.
- Work spans several ADO projects (internom, masters, empire) and two-week sprints with Mongolian names (e.g. `бууз`).
- **The panel shows only the current sprint** (user decision, 2026-12-07). No past-sprint labels, warnings, move buttons or sprint filter. The engineer tells the agent (Claude) to move items left in past sprints; the panel does not.
- Tasks and bugs keep the default priority 6, so their **parent story's priority** orders them.
- Several tasks may be Active at once (one branch/PR each); Active stories should stay at 1–3.
- Titles are long, lowercase Mongolian with ` - ` separators and often truncate.

## Capabilities and Constraints

- Reads: my items (Active, New, Resolved in the last 14 days), item detail, Orca projects matched by git remote.
- Writes: activate, move to the current sprint, start (Active → worktree → agent), resolve (hours with `--from-engineer`, build, Token). The panel never sets Closed and never estimates hours or tokens.
- UI labels are Mongolian. ADO terms (Active, New, Resolved, story, task, sprint, SP, Token, PR) stay in English, as the team uses them.
- Orca's component kit is the whole visual vocabulary; layout, hierarchy, copy and tone choices are the design surface.

## Evidence on Hand

Live data from the user's ADO projects through the CLI. Fixtures in `src/panel.check.ts`. There are no screenshots of other users and no usage metrics.

## Product Principles

1. **Focus first:** what you are doing now comes first; what to do next comes second; history last.
2. **One obvious next action** per item state: New → start, Active → continue or resolve, past sprint → move.
3. **Policy by construction:** the right branch, sprint, hours and Token are asked for at the moment they matter, with short help, never a wall of text.
4. **Glanceable:** priority, project and problems (past sprint, too many Active stories) read at a glance. Metadata the context already says is not repeated.
5. **Zero LLM tokens:** everything in the panel is plain code.
