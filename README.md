# ADO Board

An Orca plugin for chinggis-systems Azure DevOps work items. None of it spends LLM tokens:
the panel and status bar run plain code.

- **Panel:** your Tasks, Bugs and Stories in the **current sprint only** (items left in past sprints
  are moved by your agent when you ask, not here). Search by title or `#id`, filter by project.
  New work is ordered like standard §1.12: a P1/P2 bug first, then the highest-priority **feature**, then the
  story's own priority.
  Three list layouts, chosen in Settings → Plugins → ADO Board or from the panel's options:
  - **Focus first** (default): Active work as cards with Resolve / Agent, then new work by priority.
  - **Next up:** the top-priority New task as a card: type the branch name and press Start.
  - **By story:** new work grouped under its story.
- **Start a task:** one press sets the task Active, creates a worktree on the policy branch
  (`feature/|bugfix/|hotfix/<name>`) and starts Claude Code or Codex. The agent gets a prompt with
  the task, its parent story, `AB#<id>`, the Agent guideline rules it must follow (English commits with the
  allowed types, mandatory tests, AI review, Lighthouse for frontend) and the `ado pr-create` command.
- **Resolve:** you type your confirmed hours (split with tasks that were Active at the same time),
  the build version and the Token the agents really spent. The plugin sets Resolved with
  `--from-engineer`, and `ado` rolls the Token up to the story, feature and epic. It never sets Closed.
- **Hours, always visible:** every task shows Original Estimate, Remaining and Completed (standard §4.5). Start
  takes your expected hours (Remaining follows the estimate), Finish takes your net hours (Remaining becomes 0),
  and a resolved task shows them read-only. All of them are the engineer's own hours, saved with `--from-engineer`.
- **Finish after a merge:** a merged PR resolves the task by itself, so a Resolved task that still misses its
  hours, build or Token opens to the same Finish fields (only the missing ones). Saving leaves the state alone.
- **Story done:** when all tasks of a story are done, the story view offers *Mark story Resolved* (§6.6: you
  resolve it by hand once every acceptance criterion is met). The engineer only sets Resolved; the PM decides Closed.
- **Needs attention:** the personal dashboard blocks that must stay empty (no hours, no build, no PR, no Token,
  over 10 h in a day, story without tasks, story ready to resolve, effort or Token sums that differ), from
  `ado check`. It runs after each refresh, on its own, and never delays the list.
- **Status bar:** shows `ADO <n> active · <m> new` and turns amber above 3 Active **stories**
  (standard v0.6.0: Active tasks are unlimited). Press it to refresh.

Every ADO read and write goes through the `ado` CLI (`cli/ado.py`), which enforces the team's work
item policy (empire.wiki `Work item стандарт` v0.6.0, `Task үүсгэх & хугацаа` v2.0.0) and the Git/PR rules of the
`Agent guideline` v0.2.0: `ado pr-create` refuses a PR title that is not English or uses a commit type outside
`deps|docs|feat|fix|refactor|test`, needs an English description (what changed, why, what was checked where,
Lighthouse scores, open points; `--desc -` reads stdin), links exactly one task and sets auto-complete right after
creating the PR (squash merge, delete the source branch, transition work items). A draft PR gets it later with
`ado pr-autocomplete <id>`; `ado pr show` says whether it is set. Story points follow `SP estimation baseline`
v1.4.0 (the agent's count; the CLI only allows 0.5/1/2/3/5/8). The plugin adds no rules of its own except the
branch check (wiki version control: `feature|bugfix|hotfix/<name>`, and bug, change, bugfix are not allowed as
words in the name). The CLI ships inside the plugin and is written to `~/.ado-board/ado.py`; agents started
from the board call that file.

## Install

```
orca plugin install munkhdalai0302/ado-board
```

The repo is public, so no GitHub invite or sign-in is needed. Orca shows the access the plugin asks for
and the command to re-run with `--approve <fingerprint>`. Update later with `orca plugin update ado-board`.

## Needs

- Python 3. The board finds it by itself (`python3`, `python`, then `py -3`); if it is somewhere else, set
  Settings → Plugins → ADO Board → Python command. Ubuntu: `sudo apt install python3`, Windows:
  `winget install Python.Python.3.12`.
- Your own PAT (Work Items read & write, Code read & write) in the user environment variable
  `ORCA_AZURE_DEVOPS_TOKEN` (`ADO_MCP_AUTH_TOKEN`, the Azure DevOps MCP's name, also works). The panel
  can also save one in the OS keyring, but only the environment variable reaches agents started from
  the board. Restart Orca after setting it.
- Optional `ado` shim for your own terminal (Git Bash), `~/bin/ado`:
  `exec python -I "$HOME/.ado-board/ado.py" "$@"`

## Develop

```
orca plugin test . --json     # worker + panel tests, fake CLI
orca plugin check . --json    # renders the board / empty / noPat scenarios
orca plugin dev watch . --check --json
```

## Release

`cli/ado.py` is the source of truth. After changing it:

```
python -I scripts/embed_cli.py           # regenerate src/adoSource.ts
python -I scripts/embed_cli.py --check   # must print ok before a commit
```

Bump `version` in `orca-plugin.json`, commit, tag `vX.Y.Z` and push the tag: `orca plugin install`
and `update` pick the newest version tag.
