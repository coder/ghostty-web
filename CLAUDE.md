# CLAUDE.md

@AGENTS.md

**All project rules live in `AGENTS.md` and must not be repeated here.** The instructions below apply to Claude Code.

## Worktrees in Claude Code

- Confirm the base ref with the operator before creating a requested worktree if the task omits it. In a non-interactive dispatch, flag a missing base rather than inferring it from the current checkout.
- After `EnterWorktree`, check that `Bash` commands use the task worktree before running the Bun or WASM checks listed in `AGENTS.md`.

## Subagents and Git

- Put the prohibition “Never run `git stash` or `git stash pop`, including in an isolated worktree” in every Git-enabled subagent prompt. Pass the worktree path and base ref with the assignment.

## Demo and browser verification

- Check `demo/README.md` and the root `package.json` before launching a demo from `Bash`. The root manifest exposes `demo` and `demo:dev`. Verify any referenced demo path exists before using it.
- Point browser tools at the demo served from the active worktree. For headless changes, identify the headless check you ran when reporting the result.
