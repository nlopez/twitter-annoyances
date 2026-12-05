---
name: ship-twitter-annoyances
description: Make, test and ship a change to the twitter-annoyances userscript or uBlock filter list - worktree, version bump, README, Chromium and Firefox checks, signed commit, fast-forward to main, cleanup. Use when changing twitter-annoyances.user.js or ublock-filters.txt, or when asked to commit, ship, land or release a change in this repo.
---

# Ship a twitter-annoyances change

`main` is the release: userscript managers and the homelab x.com proxy read `twitter-annoyances.user.js` from it. Changes land as a fast-forward of `main`, with no PR or merge commit.

## 1. Worktree

From the main checkout:

```sh
wt switch --create --no-cd <branch>
```

Work in `~/src/.worktrees/nlopez/twitter-annoyances.<branch>`. Pass that path to every edit, test and git command.

## 2. Change

- Each feature is one entry in the `fixes` array: `{ name, css?, init?, run? }`. `init()` runs at document-start, and `run()` runs on load and on every DOM mutation batch.
- Match x.com elements by `data-testid`, link targets or SVG path prefixes rather than visible text, since x.com's labels are localized. When text is the only marker, match every localized form, as `PROMOTED_LABEL` does.
- Code that patches x.com's own objects (XHR, fetch, prototypes, events) must also work in Firefox content mode. Use `pageWindow`, `toPage`, `toPageObject`, `pageObject` and `firePopstate`, and call x.com's functions with `Reflect.apply` (see README, "Firefox content mode").
- Comments say why, and only when it isn't obvious.

## 3. Version and README

- Raise `// @version` by one patch version (`0.1.35` → `0.1.36`), once per shipped commit. The pre-commit hook rejects a userscript change without a raise. Enable the hook once per clone with the two `git config set hook.require-version-bump.*` commands in the README.
- Describe user-visible changes in the README's "What the userscript does" section, under the matching heading (Navigation; Grok, ads and upsells; Behavior). Write about what the user sees, not about how it's built.
- For `ublock-filters.txt`, also update its header comments and the README's "uBlock Origin filter list" section under Install. The filter list has no version; uBlock Origin refetches it every 7 days (`! Expires`).

## 4. Test

1. Run `node --check twitter-annoyances.user.js`.
2. **Chromium (the `playwright` MCP server):** run `browser_close`, then `browser_run_code_unsafe` with `page.addInitScript({ path: '<worktree>/twitter-annoyances.user.js' })` followed by `page.goto('https://x.com/home')`. `dev/load.js` does the same with a relative path. That path resolves against the directory the session started in, usually the main checkout, so it loads `main`'s script instead of the worktree's. Check that `page.on('pageerror')` reports nothing and that the feature works. Use a different account on each run (memory: vary-test-accounts), and find posts dynamically instead of hardcoding IDs.
3. **Firefox content mode:** needed whenever the change patches x.com's objects. From the worktree:
   ```sh
   node dev/firefox.mjs start
   node dev/firefox.mjs install
   node dev/firefox.mjs run <file>   # default export: async ({ browser, page }) => result
   ```
   - `.dev/` (the Violentmonkey profile and x.com login) and `dev/node_modules/` are gitignored, and the `copy-ignored` post-start hook in the user's worktrunk config copies them from the main checkout into each new worktree. Keep the canonical login in the main checkout. If it's missing or expired, have the user run `npm install --prefix dev` and `node dev/firefox.mjs login` there (log in, then quit Firefox), then create the worktree. A worktree created before that has no login; copy it in with `wt -C <worktree> step copy-ignored`.
   - `start` serves the script with `dev/serve.mjs` and fails if port 8765 serves another checkout. That one may be what the user is testing; ask before running `node dev/serve.mjs --replace`.
   - x.com logs CSP and `ads-api.x.com` CORS errors on its own. Before blaming the change for an error, run the same test with the change disabled.
4. **iPhone home screen app (optional):** `node dev/mitmproxy-sync.mjs` pushes local edits into the proxy. Run `--stop` afterwards so the proxy goes back to GitHub.
5. **Hand off to the user:** whenever you ask the user to try the change, run `node dev/serve.mjs` from the worktree and give them the install link it prints (http://localhost:8765/twitter-annoyances.user.js) with the version. They open it, tick **Reload tab**, click **Track external edits** in Violentmonkey's installer, and disable their GitHub copy.

## 5. Commit

```sh
git -C <worktree> add twitter-annoyances.user.js README.md   # only the files you changed
git -C <worktree> commit -m "<subject>" [-m "<body>"]
```

- The subject is one imperative sentence about what the user sees, with no trailing period, e.g. "Save media with the D key, and name the account from the post's link".
- No AI attribution. Commits are signed and hooks run. If either fails, stop and report the exact error.

## 6. Ship

Ship only when the user asks ("ship it").

```sh
git -C <worktree> fetch -q origin
git -C <worktree> merge-base --is-ancestor origin/main HEAD   # must succeed
git -C <worktree> push origin <branch>:main
```

If `origin/main` has moved, rebase the branch onto it, retest and raise `@version` again if another commit took it. Then push.

## 7. Clean up

```sh
node <worktree>/dev/firefox.mjs stop          # if the harness is running
node <worktree>/dev/serve.mjs stop            # if it serves this worktree
git -C ~/src/github.com/nlopez/twitter-annoyances pull -q --ff-only
wt -C ~/src/github.com/nlopez/twitter-annoyances remove --foreground <branch>
git -C ~/src/github.com/nlopez/twitter-annoyances push origin --delete <branch>   # if it was pushed
```

## 8. Tell the user

- The new version and commit.
- The proxy fetches the script within about 10 minutes, and Violentmonkey checks for updates daily.
- What to check: the version label beside the bird should show the new version.
- If they installed the localhost copy, to delete it in Violentmonkey and re-enable their GitHub copy.
