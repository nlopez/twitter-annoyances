# twitter-annoyances

A userscript (`twitter-annoyances.user.js`) and a uBlock Origin filter list (`ublock-filters.txt`) for x.com. `main` is the release: userscript managers and the homelab x.com proxy read the script from it.

## Making a change

Follow `.claude/skills/ship-twitter-annoyances/SKILL.md` for the whole workflow: worktree, version bump, README, Chromium and Firefox checks, commit, ship and cleanup.

## Tools

`nix develop` (or direnv, via `.envrc`) provides Node.js, Git, `gh` and `kubectl`. The README's Development section covers each helper in `dev/`.

## Asking the user to test

Every time you ask the user to try a change, serve it first and link it:

```sh
node dev/serve.mjs     # from the worktree; prints the version and the install link
```

Give them http://localhost:8765/twitter-annoyances.user.js and the version printed. The link is the same for every worktree, so a Violentmonkey copy installed from it with **Track external edits** follows whichever worktree is served. If another checkout holds the port, ask before `--replace`: the user may still be testing it. Run `node dev/serve.mjs stop` once they're done.
