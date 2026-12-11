# twitter-annoyances

A userscript and a uBlock Origin filter list that fix assorted x.com annoyances.

## Install

### Userscript

1. Install a userscript manager such as [Violentmonkey](https://violentmonkey.github.io/) or [Tampermonkey](https://www.tampermonkey.net/).
2. Open [`twitter-annoyances.user.js`](https://raw.githubusercontent.com/nlopez/twitter-annoyances/main/twitter-annoyances.user.js) and confirm the install.

The manager checks this URL for updates. Updates are picked up when `@version` changes.

### uBlock Origin filter list

1. Open the uBlock Origin dashboard and go to **Filter lists**.
2. Under **Import…**, paste the URL below and click **Apply changes**:

   ```
   https://raw.githubusercontent.com/nlopez/twitter-annoyances/main/ublock-filters.txt
   ```

The list removes the `s`, `t` and `a` tracking params X adds to shared links, before the request is sent. It needs full uBlock Origin; uBO Lite can't import custom lists.

## What the userscript does

It works with both of x.com's web layouts: the rewritten one X began rolling out in November 2026, and the one before it.

### Navigation

- Shows the old Twitter bird in place of the X logo, with the script's version next to it, linking to this repository.
- Keeps the sidebar narrow and icon-only at every window width, as x.com shows it on smaller windows, without moving the main column.
- Moves Explore, Chat, X Money, Creator Studio and Articles out of the sidebar into the **More** menu.
- Hides Calls, Grok, Premium, Business and Ads from the sidebar, the **More** menu and the mobile drawer.
- Adds **Settings and privacy** to the sidebar.
- Adds a heart link to your likes, which fills in while you're on that page.
- Hides the right column (search, trends, suggestions and footer), leaving the main column where x.com puts it.
- On narrow (mobile) layouts, moves Chat from the bottom tab bar into the drawer opened from your avatar, adds Likes to the drawer, and orders the tab bar Home, Notifications, Likes, Search. The Likes tab looks and moves like x.com's own: the highlight slides to it, it folds away with the others when the bar shrinks to the corner while you scroll, and on Likes the bar shrinks to the heart.

### Grok, ads and upsells

- Hides Grok buttons, including the profile header's "Profile Summary" and the "Edit image" button on hovered photos.
- Hides Grok image generation in the composer.
- Hides the floating Grok and chat drawers.
- Hides promoted posts, and every other x.com ad that uBlock Origin's default lists hide: promoted trends, accounts and Explore heroes, ad placements, and "Promoted Post" modules. It also applies those lists' x.com request rules: ads are cut from timeline responses before x.com shows or counts them, telemetry and analytics requests fail as if blocked, x.com's viewer pings get an empty reply, its "ad blocker detected" notice never loads, and the Global Privacy Control signal reads as off (as EasyPrivacy sets it). It works without uBlock Origin, such as in iOS home screen web apps; browser-sent CSP reports are the one request it can't stop.
- Hides "Discover more", the posts from across X that x.com adds below a post's replies.
- Hides the "Who to follow" account suggestions x.com mixes into the home, profile and search timelines.
- Hides other X Money buttons, such as the one next to **Edit profile**.
- Hides the "You aren’t verified yet" / "Get verified" box on profiles.
- Closes Premium upsell popups, such as "Want more people to see your reply?" after you reply.

### Behavior

- Adds a Save button before Share on posts with photos or videos, and in the media viewer: it saves them at full size (photos at their original size, videos and GIFs as their best MP4). A post's button saves all its media; the viewer's saves the one shown. Files are named `[twitter] account—YYYY.MM.DD—postid—mediaid` (e.g. `[twitter] AbP_Art—2026.11.29—2126906660493119927—HYRKPGjWQAAhncS.jpg`) and carry the posted time in their metadata (EXIF and XMP for photos, the MP4 creation time for videos), so photo apps file them under when they were posted. They also get a title (the file name without its extension, since saving a photo to Photos on a phone renames the file), a caption (the post's text and its URL) and keywords (`twitter`, the account and the post's hashtags), in the fields Apple Photos reads: XMP for photos (which also carries the post's URL as their source), QuickTime metadata for videos. On a phone it opens the share sheet, so you can save to Photos; elsewhere it downloads the files. With a keyboard, `d` saves the media viewer's item, the post selected with `j`/`k`, or a post page's post; x.com's keyboard shortcuts list (`?`) shows it.
- Saving a post's media for the first time likes the post (unless it's already liked); saving it again leaves the like alone. Saved photos and videos get a green frame wherever they show up, in posts, the media viewer and the Media tab, and a Save button turns green once everything it saves has been saved. The list of saved media is kept in the browser and shared between tabs.
- Expands long posts and collapsed reply threads on their own, without clicking "Show more" or "Show replies" ("Show probable spam" stays collapsed).
- Spaces the action bar buttons evenly.
- In an iOS home screen web app's wide layout, gives WebKit a full-width (invisible) top edge in the page's colour, so the status bar shows that colour instead of blurring the page under it.
- Opens a profile's Media tab on Photos instead of Videos.
- In the media viewer opened from a profile's Media tab, swiping left or right (or, with a keyboard and mouse, the arrow keys and the arrow buttons by the photo) moves to the next or previous item in that tab, past the end of a post's own photos, loading more of the tab when you reach the end of what's loaded. A thin line at the top shows how far back in their history the post is, from their newest post to the day they joined, with the item's place in the tab out of their posts with media.
- Adds the rate-limit reset time to "Something went wrong" errors.
- Strips share tracking params from copied and shared links, and from the address bar when you open one.

## Development

`nix develop` (or direnv, via the committed `.envrc`) provides Node.js, Git, `gh` and `kubectl`. Firefox comes from the system.

### Version bumps

A pre-commit hook rejects commits that change the userscript without raising its `@version`, so userscript managers pick up the update. It's a config-based hook (Git 2.54 or later); enable it once per clone:

```sh
git config set hook.require-version-bump.event pre-commit
git config set hook.require-version-bump.command .githooks/require-version-bump
```

### Live reload in Violentmonkey

GitHub caches the raw script for 5 minutes and Violentmonkey checks for updates daily, so test local edits by tracking the file instead:

1. Run `node dev/serve.mjs`. It serves the checkout's script, uncached, in the background (`node dev/serve.mjs stop` stops it).
2. Open http://localhost:8765/twitter-annoyances.user.js.
3. On the installer page, tick **Reload tab**, click **Track external edits**, and leave the tab open.
4. Disable the GitHub-installed copy so only one runs.

Each save is reinstalled and x.com reloads. See [Violentmonkey's guide](https://violentmonkey.github.io/posts/how-to-edit-scripts-with-your-favorite-editor/).

### Live reload on iOS home screen web apps

Safari extensions don't run in home screen web apps, so the homelab's x.com proxy (`kubernetes/apps/x-connector` in nlopez/homelab) injects the script into x.com pages instead. It fetches the script from GitHub and caches it, so a push takes up to about 10 minutes to reach the phone. To test local edits sooner, push the file straight into the proxy:

```sh
node dev/mitmproxy-sync.mjs          # push now and on every save
node dev/mitmproxy-sync.mjs --stop   # remove the local copy, so the proxy uses GitHub again
```

Each save reaches the phone at its next page load; the badge shows the version that loaded. It uses the current kubectl context, or `X_CONNECTOR_CONTEXT` if set to one that can exec into the pod, and every device the proxy serves gets the local copy until `--stop` or a pod restart.

### Firefox content mode

On Firefox, logged-in x.com's CSP blocks page injection, so Violentmonkey runs the script as an isolated content script (`@inject-into auto`). Chromium injects into the page. Code that patches x.com's own objects must work in both: use the `pageWindow`, `toPage`, `pageObject` and `firePopstate` helpers at the top of the script, and call x.com's functions with `Reflect.apply`. Test those changes in Firefox, since Playwright can't reproduce content mode.

### Firefox with Violentmonkey

`dev/firefox.mjs` drives stock Firefox with the real Violentmonkey, so it reproduces content mode. It keeps a persistent profile in `.dev/`.

```sh
npm install --prefix dev
node dev/firefox.mjs login      # once: log in to x.com, then quit Firefox
node dev/firefox.mjs start      # launch Firefox and the script server
node dev/firefox.mjs install    # install the script into Violentmonkey, tracking edits
node dev/firefox.mjs run <file> # run <file>'s default export: async ({ browser, page }) => result
node dev/firefox.mjs stop
```

Log in with `login`, not in the window `start` opens: x.com refuses logins from a browser under automation ("We've temporarily limited your login"), and `start` runs Firefox with its remote agent on. The session carries over in the profile. Leave Violentmonkey's installer tab open; closing it stops tracking.

### Playwright

`dev/load.js` injects the userscript at document-start with the Playwright MCP server. Close the browser first (`browser_close`), since init scripts can't be removed, then run it with `browser_run_code_unsafe` and `filename: "dev/load.js"`.

`.mcp.json` adds a `playwright-firefox` server that drives Playwright's Firefox build with a persistent profile in `.playwright-mcp/firefox-profile`. Install the browser once with `npx playwright@1.66.0-alpha-2026-11-09 install firefox` (the Playwright version `@playwright/mcp@0.0.85` uses), then log in to x.com in the window it opens. It injects the script straight into the page, so it still doesn't reproduce Violentmonkey's content mode.
