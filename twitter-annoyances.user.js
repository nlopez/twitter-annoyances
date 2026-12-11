// ==UserScript==
// @name         Twitter Annoyances
// @namespace    https://github.com/nlopez/twitter-annoyances
// @version      0.1.50
// @description  Fixes assorted x.com annoyances
// @homepageURL  https://github.com/nlopez/twitter-annoyances
// @downloadURL  https://raw.githubusercontent.com/nlopez/twitter-annoyances/main/twitter-annoyances.user.js
// @updateURL    https://raw.githubusercontent.com/nlopez/twitter-annoyances/main/twitter-annoyances.user.js
// @match        https://x.com/*
// @match        https://twitter.com/*
// @run-at       document-start
// @grant        none
// @inject-into  auto
// ==/UserScript==

(() => {
  'use strict';

  // Only readable while the script first runs.
  const scriptTagVersion = document.currentScript?.textContent.match(/@version\s+(\S+)/)?.[1];

  // On Firefox, x.com's CSP blocks page injection, so Violentmonkey runs this
  // in an isolated content script. There, x.com's own objects are reached
  // through wrappedJSObject, and functions and objects handed to x.com must
  // be exported into its scope. In the page itself these are no-ops.
  // Call x.com's functions with Reflect.apply, not fn.apply/fn.call: those
  // are x.com's own methods and can't read this script's argument arrays.
  const pageWindow =
    window.wrappedJSObject ?? (typeof unsafeWindow === 'object' ? unsafeWindow.wrappedJSObject : undefined) ?? window;
  const isolated = pageWindow !== window;
  const toPage = (fn) => (isolated ? exportFunction(fn, pageWindow) : fn);
  const toPageObject = (obj) => (isolated ? cloneInto(obj, pageWindow) : obj);
  const pageObject = (obj) => obj?.wrappedJSObject ?? obj;

  // Make x.com's router re-read the address bar.
  // The event init is built from x.com's own Object so x.com can read it.
  const firePopstate = () => {
    const init = new pageWindow.Object();
    init.state = pageWindow.history.state;
    pageWindow.dispatchEvent(new pageWindow.PopStateEvent('popstate', init));
  };

  // Profile Media tab items in grid order, one per post, by "handle|filter"
  // (filled from x.com's timeline pages; see swipe-through-profile-media).
  const mediaLists = new Map();
  const mediaList = (handle, filter) => {
    const key = `${handle.toLowerCase()}|${filter === 'video' ? 'video' : 'photo'}`;
    if (!mediaLists.has(key)) mediaLists.set(key, []);
    return mediaLists.get(key);
  };
  // Lists that hold the whole Media tab: x.com has no more pages for them.
  const completeLists = new WeakSet();

  // How many photos and videos each post in those lists has, and the link to
  // its last one, by post ID.
  const postMediaCounts = new Map();
  const postLastMedia = new Map();

  // Each post's media at full size, by post ID: { author, text, hashtags,
  // items: [{ url, ext, key }] }, items in the post's order. Photos at their original size, videos and
  // GIFs as their highest-bitrate MP4. Filled from x.com's GraphQL responses.
  const postMedia = new Map();
  // One key per photo or video, from the image x.com shows for it (a
  // video's poster): its name on x.com's CDN, or for older videos their ID.
  const mediaKey = (url) =>
    url?.match(/\/(?:ext_tw_video|amplify_video)(?:_thumb)?\/(\d+)\//)?.[1] ??
    url?.match(/\/(?:media|tweet_video(?:_thumb)?)\/([\w-]+)/)?.[1];
  const fullSizeMedia = (media) => {
    const key = mediaKey(media.media_url_https);
    if (media.type === 'photo') {
      const m = media.media_url_https?.match(/^(https:\/\/pbs\.twimg\.com\/media\/[^.?]+)\.(\w+)/);
      return m && { url: `${m[1]}?format=${m[2]}&name=orig`, ext: m[2], key };
    }
    const best = (media.video_info?.variants ?? [])
      .filter((v) => v.content_type === 'video/mp4' && v.url)
      .reduce((a, b) => ((b.bitrate ?? 0) > (a?.bitrate ?? -1) ? b : a), null);
    return best && { url: best.url, ext: 'mp4', key };
  };
  // A post's text as shown (long posts in full, links expanded, its media
  // links removed) and its hashtags.
  const postText = (node) => {
    const note = node.note_tweet?.note_tweet_results?.result;
    let text = note?.text ?? (node.legacy?.full_text ?? '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    const entities = note?.entity_set ?? node.legacy?.entities ?? {};
    for (const u of entities.urls ?? []) if (u.url && u.expanded_url) text = text.replaceAll(u.url, u.expanded_url);
    for (const m of node.legacy?.extended_entities?.media ?? []) if (m.url) text = text.replaceAll(m.url, '');
    return { text: text.trim(), hashtags: (entities.hashtags ?? []).map((h) => h.text).filter(Boolean) };
  };

  // The rewritten x.com renders profiles and posts on its server, so their
  // data never arrives as a GraphQL response; it sits in the page's Relay
  // store, found through React's context above any rendered element.
  let relayEnvironment = null;
  const relayStore = (el) => {
    if (!relayEnvironment && el) {
      const node = pageObject(el);
      const fiberKey = Object.keys(node).find((k) => k.startsWith('__reactFiber$'));
      for (let fiber = fiberKey && node[fiberKey]; fiber; fiber = fiber.return) {
        const env = fiber.memoizedProps?.value?.environment;
        if (typeof env?.getStore === 'function') {
          relayEnvironment = env;
          break;
        }
      }
    }
    return relayEnvironment?.getStore().getSource();
  };
  // A Relay record, copied into the script's own scope (in Firefox's content
  // mode, the page's arrays don't read as arrays).
  const relayRecord = (source, id) => {
    const record = source.get(id);
    return record ? JSON.parse(JSON.stringify(record)) : record;
  };
  // A Relay record with its references followed, as plain data.
  const relayValue = (source, value, depth = 0) => {
    if (value === null || typeof value !== 'object') return value;
    if (depth > 24) return null;
    if (Array.isArray(value)) return value.map((v) => relayValue(source, v, depth));
    if (typeof value.__ref === 'string') return relayValue(source, relayRecord(source, value.__ref), depth + 1);
    if (Array.isArray(value.__refs)) return value.__refs.map((ref) => relayValue(source, relayRecord(source, ref), depth + 1));
    const out = {};
    for (const key of Object.keys(value)) if (!key.startsWith('$r:') && !key.startsWith('__')) out[key] = relayValue(source, value[key], depth + 1);
    return out;
  };
  // A post's media entry (as postMedia holds it) from the Relay store.
  const relayPostMedia = (id, el) => {
    const source = relayStore(el);
    const ref = source && relayRecord(source, `TweetResults:${id}`)?.result?.__ref;
    if (!ref) return null;
    let tweet = relayValue(source, relayRecord(source, ref));
    tweet = tweet?.tweet ?? tweet;
    const details = tweet?.details ?? {};
    const note = tweet?.note_tweet?.note_tweet_results?.result;
    // The shown part of the text, without the trailing media link.
    const range = details.display_text_range;
    let text = note?.text ?? (range ? Array.from(details.full_text ?? '').slice(range[0], range[1]).join('') : details.full_text ?? '');
    for (const u of [...(tweet?.url_entities ?? []), ...(note?.entity_set?.urls ?? [])]) {
      if (u?.url && u.expanded_url) text = text.replaceAll(u.url, u.expanded_url);
    }
    const media = tweet?.media_entities2 ?? tweet?.legacy?.extended_entities?.media ?? [];
    const items = media.map(fullSizeMedia);
    if (!items.length) return null;
    const pathOf = (url) => url?.replace(/^https?:\/\/[^/]+/, '');
    postMediaCounts.set(id, media.length);
    const last = pathOf(media.at(-1)?.expanded_url);
    if (last) postLastMedia.set(id, last);
    const entry = {
      first: pathOf(media[0]?.expanded_url),
      kinds: new Set(media.map((m) => (m?.type === 'photo' ? 'photo' : 'video'))),
      author: tweet?.core?.user_results?.result?.core?.screen_name,
      text: text.trim(),
      hashtags: (details.hashtag_entities ?? note?.entity_set?.hashtags ?? []).map((h) => h?.text).filter(Boolean),
      items,
    };
    postMedia.set(id, entry);
    return entry;
  };

  // Every post in the Relay store with media, read once each.
  const relayChecked = new Set();
  let relaySize = 0;
  const scanRelayPosts = (el) => {
    const source = relayStore(el);
    if (!source) return;
    const ids = source.getRecordIDs();
    if (ids.length === relaySize) return;
    relaySize = ids.length;
    for (const recordId of ids) {
      const id = /^TweetResults:(\d+)$/.exec(recordId)?.[1];
      if (!id && !relayChecked.has(recordId) && source.get(recordId)?.__typename === 'User') {
        // Profiles, for media-viewer-progress.
        const user = relayValue(source, relayRecord(source, recordId));
        const handle = user?.core?.screen_name;
        if (handle && user.tweet_counts) {
          relayChecked.add(recordId);
          profiles.set(handle.toLowerCase(), { mediaTweets: user.tweet_counts.media_tweets, joined: user.core.created_at_ms });
        }
      }
      if (!id || relayChecked.has(id)) continue;
      relayChecked.add(id);
      if (!postMedia.has(id)) relayPostMedia(id, el);
    }
  };

  // The rewritten x.com's router (TanStack Router), from React's props.
  let xRouter = null;
  const findXRouter = (el) => {
    if (xRouter || !el) return xRouter;
    const node = pageObject(el);
    const fiberKey = Object.keys(node).find((k) => k.startsWith('__reactFiber$'));
    for (let fiber = fiberKey && node[fiberKey]; fiber && !xRouter; fiber = fiber.return) {
      const props = fiber.memoizedProps;
      for (const candidate of [props?.router, props?.value?.router, props?.value]) {
        if (typeof candidate?.navigate === 'function' && typeof candidate.history?.replace === 'function') {
          xRouter = candidate;
          break;
        }
      }
    }
    return xRouter;
  };

  // The Media tab last shown: its URL and its list. busy while a swipe moves
  // between items, so the progress line doesn't flicker in between.
  const profileMedia = { key: '', hrefs: [], busy: false };

  // Called as (operation name, parsed response) when one of x.com's own
  // GraphQL requests succeeds; explain-rate-limit-errors wraps
  // XMLHttpRequest for them.
  const graphqlListeners = [];
  // The operation name of a GraphQL request URL: x.com/i/api/graphql/<id>/<op>,
  // or api.x.com/graphql/<id>/<op> in the rewritten x.com.
  const graphqlOp = (url) => url?.match(/^(?:https?:\/\/(?:[\w-]+\.)*(?:x|twitter)\.com)?(?:\/i\/api)?\/graphql\/[^/]+\/([^/?]+)/)?.[1];
  const notifyGraphql = (op, json) => {
    for (const listener of graphqlListeners) {
      try {
        listener(op, json);
      } catch (err) {
        console.error('[twitter-annoyances] graphql listener:', err);
      }
    }
  };

  // Profiles x.com has loaded, by lowercase handle: { mediaTweets, joined }.
  const profiles = new Map();

  // When a post was made, from its ID (a Twitter snowflake).
  const postTime = (id) => Number((BigInt(id) >> 22n) + 1288834974657n);

  // Navigate inside x.com's single-page app without a full reload.
  const spaNavigate = (path) => {
    history.pushState({}, '', path);
    firePopstate();
  };

  // Let cmd/ctrl/shift/middle clicks fall through to the real href.
  const onPlainClick = (el, handler) => {
    el.addEventListener('click', (e) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      e.preventDefault();
      e.stopPropagation();
      handler();
    });
  };

  // x.com toggles hover classes from JS, so cloned elements never get them.
  // Learn the classes by hovering a hidden native element with the same markup
  // and diffing its class lists (on it and its first child); the class names
  // depend on the theme, so they can't be hardcoded.
  const learnedHover = new WeakMap();
  const learnHoverClasses = (proxy) => {
    if (learnedHover.has(proxy)) return learnedHover.get(proxy);
    const targets = (el) => [el, el.firstElementChild];
    const before = targets(proxy).map((el) => new Set(el?.classList));
    const promise = new Promise((resolve) => {
      const finish = (result) => {
        obs.disconnect();
        clearTimeout(timer);
        proxy.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
        resolve(result);
      };
      const obs = new MutationObserver(() => {
        const added = targets(proxy).map((el, i) => [...(el?.classList ?? [])].filter((c) => !before[i].has(c)));
        if (added.some((a) => a.length)) finish(added);
      });
      obs.observe(proxy, { attributes: true, subtree: true, attributeFilter: ['class'] });
      const timer = setTimeout(() => finish(null), 1000);
      proxy.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    learnedHover.set(proxy, promise);
    return promise;
  };

  const mirrorHover = (clone, getProxy) => {
    let hovered = false;
    let classes = null;
    const apply = () => {
      if (!classes) return;
      [clone, clone.firstElementChild].forEach((el, i) => {
        for (const c of classes[i]) el?.classList.toggle(c, hovered);
      });
    };
    clone.addEventListener('mouseenter', () => {
      hovered = true;
      if (classes) return apply();
      const proxy = getProxy();
      if (proxy) learnHoverClasses(proxy).then((c) => { classes = c; apply(); });
    });
    clone.addEventListener('mouseleave', () => {
      hovered = false;
      apply();
    });
  };

  const NAV = 'header nav[role="navigation"]';

  // The rewritten x.com (rolling out from November 2026) has no test IDs; its
  // markup is matched by structure, data-* attributes and icon names instead.
  // The left rail's nav, and the "More" menu (the menu holding Settings).
  const XNAV = '[data-rail-overflow] > nav';
  const XMENU = '[data-slot="xds-menu-content"]:has(a[href="/settings"])';
  const XPROFILE_LINK = `${XNAV} > a:has(svg[data-icon="icon-person"])`;
  // The right column, the one holding the footer links.
  const XASIDE = 'aside:has(a[href$="x.com/tos"])';
  // The narrow layout's bottom tab bar (each tab in its own wrapper), and the
  // drawer opened from the avatar.
  const XBAR = 'nav[data-bottom-bar]';
  // One of its tabs, by icon (e.g. icon-home, or icon-home-fill while
  // current). Links can't mark them: while x.com shrinks the bar, its tabs
  // turn into buttons.
  const XBAR_TAB = (icon) => `${XBAR} > div:has([data-icon^="${icon}"])`;
  const XDRAWER = '[role="dialog"]:has(nav > a[href="/settings"])';
  // A rewritten-x.com icon pair (outline, and filled while active) drawn as
  // the given paths.
  const setXIcons = (el, path, activePath = path) => {
    // Icons are inline (data-icon) or, as in the drawer, drawn from x.com's
    // sprite (<use>).
    el.querySelectorAll('svg[data-icon], svg[data-ta-icon], svg:has(> use)').forEach((svg, i, all) => {
      const d = all.length > 1 && i ? activePath : path;
      if (svg.dataset.taIcon === d) return;
      svg.removeAttribute('data-icon');
      svg.dataset.taIcon = d;
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.innerHTML = `<path d="${d}"></path>`;
    });
  };
  // The X logo: an icon, or the rail's animated one, drawn as two clipped
  // strokes (clip paths with generated IDs ending -slash and -backslash).
  const X_LOGO = ':is(svg[data-icon="icon-logo-x"], svg:has(> defs > clipPath[id$="-backslash"]))';
  const GROK_ICON = ':is(svg[data-icon^="icon-logo-grok"], use[href^="#icon-logo-grok"])';

  // Add a nav link to the rewritten x.com's rail, built from a copy of the
  // Profile link. Its two icons (outline, and filled while active) get the
  // given paths. Rebuilt when x.com re-renders the rail or the label changes.
  const ensureXNavItem = ({ key, href, iconPath, activePath = iconPath, label, after }) => {
    const profile = document.querySelector(XPROFILE_LINK);
    if (!profile) return null;
    const existing = profile.parentElement.querySelector(`:scope > [data-ta-nav="${key}"]`);
    let anchor = after(profile) ?? profile;
    if (anchor === existing) anchor = existing.previousElementSibling;
    if (existing && existing.previousElementSibling === anchor && existing.getAttribute('aria-label') === label) return existing;
    existing?.remove();
    const a = profile.cloneNode(true);
    a.setAttribute('href', href);
    a.setAttribute('aria-label', label);
    a.dataset.taNav = key;
    a.classList.remove('active');
    a.removeAttribute('data-status');
    a.removeAttribute('aria-current');
    a.querySelectorAll('svg[data-icon]').forEach((svg, i) => {
      svg.removeAttribute('data-icon');
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.innerHTML = `<path d="${i ? activePath : iconPath}"></path>`;
    });
    const text = a.querySelector('[data-label]');
    if (text) {
      text.textContent = label;
      text.dataset.label = label;
    }
    onPlainClick(a, () => spaNavigate(href));
    anchor.after(a);
    return a;
  };
  // Show a rail link as x.com shows the current page's.
  const setXNavActive = (a, active) => {
    if (!a) return;
    a.classList.toggle('active', active);
    if (active) {
      setAttr(a, 'data-status', 'active');
      setAttr(a, 'aria-current', 'page');
    } else {
      a.removeAttribute('data-status');
      a.removeAttribute('aria-current');
    }
  };

  // Add a nav link built from a copy of the Profile link so it matches the
  // native items. Rebuilt when the nav switches between icon-only and labeled
  // layouts, when the label changes, or when it ends up out of place.
  const ensureNavItem = ({ testid, href, iconPath, label, after }) => {
    const profile = document.querySelector(`${NAV} > [data-testid="AppTabBar_Profile_Link"]`);
    if (!profile) return;
    const existing = profile.parentElement.querySelector(`[data-testid="${testid}"]`);
    let anchor = after(profile);
    // An anchor relative to Profile can resolve to this item itself.
    if (anchor === existing) anchor = existing.previousElementSibling;
    if (
      existing &&
      existing.previousElementSibling === anchor &&
      !!existing.textContent.trim() === !!profile.textContent.trim() &&
      existing.getAttribute('aria-label') === label
    ) return;
    existing?.remove();

    const a = profile.cloneNode(true);
    a.setAttribute('href', href);
    a.setAttribute('aria-label', label);
    a.dataset.testid = testid;
    a.querySelector('svg > g').innerHTML = `<path d="${iconPath}"></path>`;
    const text = a.querySelector('span');
    if (text) text.textContent = label;
    mirrorHover(a, () => document.querySelector(`${NAV} > a[href="/explore"]`));
    onPlainClick(a, () => spaNavigate(href));
    anchor.after(a);
  };
  const MENU_SETTINGS = '[data-testid="Dropdown"] a[data-testid="settings"]';

  const MONEY_ICON_PATH_PREFIX = 'M16.161 3.55h4.117l-1.924 6.416';
  const MONEY_BUTTON = `:is(a, button, [role="link"], [role="button"]):has(path[d^="${MONEY_ICON_PATH_PREFIX}"])`;

  // Left-nav items to move into the "More" menu, as selectors within the
  // left column's header. X Money sits in the header but outside the nav.
  const NAV_COLUMN = 'header[role="banner"]';

  const REPO_URL = 'https://github.com/nlopez/twitter-annoyances';

  // The left column while x.com lays it out with labels, which it does on
  // wide windows. Only that layout's links have a label element.
  const LABELED_NAV_COLUMN = `${NAV_COLUMN}:has(nav[role="navigation"] > a[data-testid="AppTabBar_Profile_Link"] div[dir])`;
  // The icon-only layout's compose button icon, which the labeled layout
  // doesn't render.
  const COMPOSE_ICON_SVG =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M10.938 4.5H9.9c-1.136 0-1.929 0-2.546.05-.605.05-.953.143-1.216.277-.564.288-1.023.747-1.31 1.31-.135.264-.228.612-.277 1.218C4.5 7.97 4.5 8.765 4.5 9.9v4.2c0 1.136 0 1.929.05 2.546.05.605.143.953.277 1.216.288.565.747 1.023 1.31 1.31.264.135.612.228 1.217.277.617.05 1.41.051 2.546.051h4.2c1.136 0 1.929 0 2.545-.05.606-.05.954-.143 1.217-.277.565-.288 1.023-.746 1.31-1.31.135-.264.228-.612.277-1.217.05-.617.051-1.41.051-2.546v-1.037h2V14.1c0 1.103.001 1.992-.058 2.709-.06.728-.185 1.368-.487 1.96-.48.941-1.245 1.707-2.185 2.186-.593.302-1.233.428-1.961.488-.718.058-1.606.057-2.71.057H9.9c-1.103 0-1.991.001-2.709-.058-.728-.06-1.368-.185-1.96-.487-.941-.48-1.707-1.245-2.186-2.185-.302-.593-.428-1.233-.487-1.961-.059-.718-.058-1.606-.058-2.71V9.9c0-1.103-.001-1.991.058-2.709.06-.728.185-1.368.487-1.96.48-.941 1.245-1.707 2.185-2.186.593-.302 1.233-.428 1.961-.487.718-.059 1.606-.058 2.71-.058h1.037v2z"/><path fill-rule="evenodd" d="M16.293 3.293c1.219-1.219 3.195-1.219 4.414 0 1.219 1.219 1.219 3.195 0 4.414l-5.491 5.491c-.533.533-.89.896-1.31 1.179-.356.24-.742.433-1.148.574-.478.167-.983.234-1.729.341l-2.708.387.387-2.708c.107-.746.174-1.25.34-1.729.142-.405.335-.792.575-1.148.283-.42.646-.777 1.179-1.31l5.491-5.491zm3 1.414c-.438-.438-1.148-.438-1.586 0l-5.491 5.491c-.587.587-.784.79-.934 1.013-.144.214-.26.445-.345.688-.088.254-.131.533-.248 1.354l-.01.067.068-.008c.82-.118 1.1-.161 1.354-.25.243-.084.474-.2.688-.344.223-.15.426-.347 1.013-.934l5.491-5.491c.438-.438.438-1.148 0-1.586z"/></svg>';

  // x.com's X logo, and the old Twitter bird drawn in its place.
  const X_LOGO_PATH_PREFIX = 'M21.742 21.75l-7.563-11.179';
  const BIRD_PATH =
    'M23.643 4.937c-.835.37-1.732.62-2.675.733.962-.576 1.7-1.49 2.048-2.578-.9.534-1.897.922-2.958 1.13-.85-.904-2.06-1.47-3.4-1.47-2.572 0-4.658 2.086-4.658 4.66 0 .364.042.718.12 1.06-3.873-.195-7.304-2.05-9.602-4.868-.4.69-.63 1.49-.63 2.342 0 1.616.823 3.043 2.072 3.878-.764-.025-1.482-.234-2.11-.583v.06c0 2.257 1.605 4.14 3.737 4.568-.392.106-.803.162-1.227.162-.3 0-.593-.028-.877-.082.593 1.850 2.313 3.198 4.352 3.234-1.595 1.250-3.604 1.995-5.786 1.995-.376 0-.747-.022-1.112-.065 2.062 1.323 4.510 2.093 7.140 2.093 8.570 0 13.255-7.098 13.255-13.254 0-.2-.005-.402-.014-.602.910-.658 1.700-1.477 2.323-2.410z';
  const MOVED_TO_MENU = [
    { key: 'explore', selector: 'a[href="/explore"]' },
    { key: 'chat', selector: 'a[href="/i/chat"]' },
    // X Money is matched by icon; its label is localized.
    { key: 'money', selector: MONEY_BUTTON, x: 'a[href="/i/money"]' },
    { key: 'creator-studio', selector: 'a[href="/i/jf/creators/studio"]' },
    { key: 'articles', selector: 'a[href="/compose/articles"]' },
  ];

  // Links hidden from the left nav, the "More" menu and the narrow layout's
  // drawer and tab bar, instead of being moved.
  const HIDDEN_MENU_LINKS = [
    'a[href="/i/calls"]',
    'a[href="/i/grok"]',
    'a[href^="/i/premium"]',
    'a[href="/i/verified-orgs-signup"]',
    'a[href^="https://ads.x.com/"]',
  ].join(', ');

  // The narrow layout's drawer (opened from the avatar) and the bottom tab
  // bar links that move into it. X Money is hidden everywhere already.
  const MOBILE_DRAWER = '[role="dialog"]:has(a[data-testid="settings"])';
  const MOBILE_MOVED = [{ key: 'chat', href: '/i/chat', icon: 'icon-chat' }];

  // Some localized labels only exist on particular pages (e.g. "Settings and
  // privacy" while the More menu is open), so remember them for nav items.
  const storage = {
    get(key) {
      try { return localStorage.getItem(key); } catch { return null; }
    },
    set(key, value) {
      try { localStorage.setItem(key, value); } catch {}
    },
  };
  const labelKey = (name) => `twitter-annoyances:label:${name}`;
  const rememberLabel = (name, text) => {
    if (text && text !== storage.get(labelKey(name))) storage.set(labelKey(name), text);
  };
  const learnedLabel = (name, fallback) => storage.get(labelKey(name)) || fallback;

  const GEAR_PATH =
    'M10.54 1.75h2.92l1.57 2.36c.11.17.32.25.53.21l2.53-.59 2.17 2.17-.58 2.54c-.05.2.04.41.21.53l2.36 1.57v2.92l-2.36 1.57c-.17.12-.26.33-.21.53l.58 2.54-2.17 2.17-2.53-.59c-.21-.04-.42.04-.53.21l-1.57 2.36h-2.92l-1.58-2.36c-.11-.17-.32-.25-.52-.21l-2.54.59-2.17-2.17.58-2.54c.05-.2-.03-.41-.21-.53l-2.35-1.57v-2.92L4.1 8.97c.18-.12.26-.33.21-.53L3.73 5.9 5.9 3.73l2.54.59c.2.04.41-.04.52-.21l1.58-2.36zm1.07 2l-.98 1.47C10.05 6.08 9 6.5 7.99 6.27l-1.46-.34-.6.6.33 1.46c.24 1.01-.18 2.07-1.05 2.64l-1.46.98v.78l1.46.98c.87.57 1.29 1.63 1.05 2.64l-.33 1.46.6.6 1.46-.34c1.01-.23 2.06.19 2.64 1.05l.98 1.47h.78l.97-1.47c.58-.86 1.63-1.28 2.65-1.05l1.45.34.61-.6-.34-1.46c-.23-1.01.18-2.07 1.05-2.64l1.47-.98v-.78l-1.47-.98c-.87-.57-1.28-1.63-1.05-2.64l.34-1.46-.61-.6-1.45.34c-1.02.23-2.07-.19-2.65-1.05l-.97-1.47h-.78zM12 10.5c-.83 0-1.5.67-1.5 1.5s.67 1.5 1.5 1.5c.82 0 1.5-.67 1.5-1.5s-.68-1.5-1.5-1.5zM8.5 12c0-1.93 1.56-3.5 3.5-3.5 1.93 0 3.5 1.57 3.5 3.5s-1.57 3.5-3.5 3.5c-1.94 0-3.5-1.57-3.5-3.5z';

  const HEART_PATH =
    'M16.697 5.5c-1.222-.06-2.679.51-3.89 2.16l-.805 1.09-.806-1.09C9.984 6.01 8.526 5.44 7.304 5.5c-1.243.07-2.349.78-2.91 1.91-.552 1.12-.633 2.78.479 4.82 1.074 1.97 3.257 4.27 7.129 6.61 3.87-2.34 6.052-4.64 7.126-6.61 1.111-2.04 1.03-3.7.477-4.82-.561-1.13-1.666-1.84-2.908-1.91zm4.187 7.69c-1.351 2.48-4.001 5.12-8.379 7.67l-.503.3-.504-.3c-4.379-2.55-7.029-5.19-8.382-7.67-1.36-2.5-1.41-4.86-.514-6.67.887-1.79 2.647-2.91 4.601-3.01 1.651-.09 3.368.56 4.798 2.01 1.429-1.45 3.146-2.1 4.796-2.01 1.954.1 3.714 1.22 4.601 3.01.896 1.81.846 4.17-.514 6.67z';

  const HEART_FILLED_PATH =
    'M20.884 13.19c-1.351 2.48-4.001 5.12-8.379 7.67l-.503.3-.504-.3c-4.379-2.55-7.029-5.19-8.382-7.67-1.36-2.5-1.41-4.86-.514-6.67.887-1.79 2.647-2.91 4.601-3.01 1.651-.09 3.368.56 4.798 2.01 1.429-1.45 3.146-2.1 4.796-2.01 1.954.1 3.714 1.22 4.601 3.01.896 1.81.846 4.17-.514 6.67z';

  const BOOKMARK_OUTLINE_PATH =
    'M4 4.5C4 3.12 5.119 2 6.5 2h11C18.881 2 20 3.12 20 4.5v18.44l-8-5.71-8 5.71V4.5zM6.5 4c-.276 0-.5.22-.5.5v14.56l6-4.29 6 4.29V4.5c0-.28-.224-.5-.5-.5h-11z';

  // The label element only exists in the nav's wide layout.
  const navLabel = (link) => link?.querySelector('div[dir]');

  // x.com's spring for its tab bar, as a CSS easing (from its animations).
  const X_SPRING =
    'linear(0, 0.0257 2.56%, 0.0896 5.13%, 0.1757 7.69%, 0.2725 10.26%, 0.3718 12.82%, 0.4678 15.38%, 0.5571 17.95%, 0.6376 20.51%, 0.7085 23.08%, 0.7695 25.64%, 0.8211 28.21%, 0.8639 30.77%, 0.8989 33.33%, 0.9269 35.9%, 0.9491 38.46%, 0.9662 41.03%, 0.9792 43.59%, 0.9888 46.15%, 0.9957 48.72%, 1.0005 51.28%, 1.0037 53.85%, 1.0056 56.41%, 1.0066 58.97%, 1.007 61.54%, 1.0068 64.1%, 1.0065 66.67%, 1.0059 69.23%, 1.0052 71.79%, 1.0045 74.36%, 1.0038 76.92%, 1.0032 79.49%, 1.0026 82.05%, 1.0021 84.62%, 1.0017 87.18%, 1.0013 89.74%, 1.001 92.31%, 1.0008 94.87%, 1)';
  // Shrink the narrow layout's tab bar to Likes in the corner, or restore it.
  const setXBarCollapsed = (bar, collapsed) => {
    if (bar.hasAttribute('data-ta-collapsed') === collapsed) return;
    bar.toggleAttribute('data-ta-collapsed', collapsed);
    for (const tab of bar.querySelectorAll(':scope > div:not([data-ta-tab])')) tab.inert = collapsed;
  };

  const setAttr = (el, name, value) => {
    if (el && el.getAttribute(name) !== value) el.setAttribute(name, value);
  };

  // On /i/history/likes x.com marks History as the active nav item. Show the
  // heart as active instead: filled icon and bold label on the heart, outline
  // icon and normal label on History. Originals are kept in data attributes.
  const updateLikesActiveState = () => {
    const historyLink = document.querySelector(`${NAV} > a[href="/i/history"]`);
    const heart = document.querySelector(`${NAV} > [data-testid="ta-nav-likes"]`);
    const profile = document.querySelector(`${NAV} > [data-testid="AppTabBar_Profile_Link"]`);
    if (!heart || !profile) return;
    const onLikes = location.pathname === '/i/history/likes';
    const historyPath = historyLink?.querySelector('path');
    const historyLabel = navLabel(historyLink);

    if (onLikes && historyLink) {
      if (!historyLink.hasAttribute('data-ta-orig-d')) {
        historyLink.setAttribute('data-ta-orig-d', historyPath?.getAttribute('d') ?? '');
        historyLink.setAttribute('data-ta-orig-label', historyLabel?.className ?? '');
      }
      setAttr(historyPath, 'd', BOOKMARK_OUTLINE_PATH);
      setAttr(historyLabel, 'class', navLabel(profile)?.className);
    } else if (historyLink?.hasAttribute('data-ta-orig-d')) {
      // Within /i/history x.com still thinks History is active and won't
      // redraw it, so restore it; elsewhere x.com has already redrawn it.
      if (location.pathname.startsWith('/i/history')) {
        setAttr(historyPath, 'd', historyLink.getAttribute('data-ta-orig-d'));
        setAttr(historyLabel, 'class', historyLink.getAttribute('data-ta-orig-label'));
      }
      historyLink.removeAttribute('data-ta-orig-d');
      historyLink.removeAttribute('data-ta-orig-label');
    }

    setAttr(heart.querySelector('path'), 'd', onLikes ? HEART_FILLED_PATH : HEART_PATH);
    const activeLabelClass = historyLink?.getAttribute('data-ta-orig-label');
    setAttr(navLabel(heart), 'class', onLikes && activeLabelClass ? activeLabelClass : navLabel(profile)?.className);
  };

  const GROK_ICON_PATH_PREFIX = 'M12.745 20.54l10.97-8.19';

  const isPromoted = (article) => {
    const el = pageObject(article);
    const fiberKey = Object.keys(el).find((k) => k.startsWith('__reactFiber$'));
    for (let fiber = fiberKey && el[fiberKey], i = 0; fiber && i < 40; fiber = fiber.return, i++) {
      const props = fiber.memoizedProps;
      if (props && typeof props === 'object' && 'promotedContent' in props) return !!props.promotedContent;
      // The rewritten x.com's posts.
      if (props && typeof props === 'object' && 'promotion' in props) return !!props.promotion;
    }
    if (!article.matches('[data-testid="tweet"]')) return false;
    return !article.querySelector('time');
  };

  // End of the "Ad" icon on promoted trends, accounts and Explore heroes.
  const AD_ICON_PATH_SUFFIX = '10H8.996V8h7v7z';
  // x.com's localized "Promoted" labels, as uBlock Origin's filters list them.
  const PROMOTED_LABEL =
    /Promoted|Gesponsert|Promocionado|Patrocinat|Sponsorisé|Sponsorizzato|Promowane|Promovido|Реклама|Uitgelicht|Sponsorlu|Promotert|Promoveret|Sponsrad|Mainostettu|Sponzorováno|Promovat|Ajánlott|Προωθημένο|Dipromosikan|Được quảng bá|推廣|推广|推薦|推荐|プロモーション|프로모션|ประชาสัมพันธ์|प्रचारित|বিজ্ঞাপিত|تشہیر شدہ|مُروَّج|تبلیغی|מקודם/;
  const PROMOTED_POST_LABEL = /^(?:Promoted Post|Promowany Post|Post promovat|プロモポスト)$/;

  // Requests uBlock Origin's default lists block on x.com (network errors).
  const BLOCKED_REQUESTS = [
    /^https?:\/\/([^/]+\.)?(x|twitter)\.com\/(1\.1\/(attribution|jot)|9\/measurement\/|i\/api\/1\.1\/jot|i\/csp_report|i\/jot|scribe\/|jot\.html|oct\.js)/,
    /^https?:\/\/([^/]+\.)?(x|twitter)\.com\/(i\/api\/)?1\.1\/graphql\/(app_context|error_log|user_flow)\.json/,
    /^https?:\/\/([^/]+\.)?(x|twitter)\.com\/[^?#]*\/(log\.json|videoads\/)/,
    /^https?:\/\/api\.x\.com\/live_pipeline\/events\?/,
    /^https?:\/\/(t\.e\.x\.com|ads-api\.twitter\.com)[/:]/,
    /^https?:\/\/ads\.twitter\.com[/:]/,
    /^https?:\/\/platform\.twitter\.com\/impressions\.js/,
    /^https?:\/\/abs\.twimg\.com\/responsive-web\/client-web\/loader\.HomeTimelineAdblockNotice/,
  ];
  // Requests uBlock Origin answers with an empty success instead (prevent-xhr).
  // The rewritten x.com sends them to api.x.com/1.1/ instead of x.com/i/api/1.1/.
  const STUBBED_REQUESTS = ['/1.1/flow/viewer.json', '/1.1/flow/timeline.json', '/1.1/graphql/viewer_context.json'];
  // [URL part, JSON path] pairs, mostly from uBlock Origin's json-prune rules
  // for x.com: timeline entries carrying promoted metadata are removed, and
  // so are the "Discover more" module under a post's replies and the "Who to
  // follow" modules in the home, profile and search timelines.
  const PRUNE_RULES = [
    ['/TweetDetail', 'data.threaded_conversation_with_injections_v2.instructions.[].entries.[-].entryId^=tweetdetailrelatedtweets-'],
    ['/Home', 'data.home.home_timeline_urt.instructions.[].entries.[-].entryId^=who-to-follow-'],
    ['/User', 'data.user.result.*.timeline.instructions.[].entries.[-].entryId^=who-to-follow-'],
    ['/SearchTimeline', 'data.search_by_raw_query.search_timeline.timeline.instructions.[].entries.[-].entryId^=who-to-follow-'],
    ['/Home', 'data.home.home_timeline_urt.instructions.[].entries.[-].content.itemContent.promotedMetadata'],
    ['/Home', 'data.*.home_timeline_urt.instructions.[].entries.[-].content.content.promoted_metadata'],
    ['/SearchTimeline', 'data.search_by_raw_query.search_timeline.timeline.instructions.[].entries.[-].content.itemContent.promotedMetadata'],
    ['/Search', 'data.search_by_raw_query.search_timeline.timeline.instructions.[].entries.[-].content.content.promoted_metadata'],
    ['/TweetDetail', 'data.threaded_conversation_with_injections_v2.instructions.[].entries.[-].content.items.[].item.itemContent.promotedMetadata'],
    ['/TweetDetail', 'data.threaded_conversation_with_injections_v2.instructions.[].entries.[-].content.items.[].item.content.promoted_metadata'],
    ['/UserTweets', 'data.user.result.timeline_v2.timeline.instructions.[].entries.[-].content.itemContent.promotedMetadata'],
    ['/ImmersiveMedia', 'data.immersiveMedia.timeline.instructions.[].entries.[-].content.itemContent.promotedMetadata'],
    // The rewritten x.com's timelines name the entry ID entry_id, and nest
    // promoted posts' metadata in content.content.
    ['/TweetDetail', 'data.threaded_conversation_with_injections_v2.instructions.[].entries.[-].entry_id^=tweetdetailrelatedtweets-'],
    ['/Home', 'data.home.home_timeline_urt.instructions.[].entries.[-].entry_id^=who-to-follow-'],
    ['/User', 'data.user.result.*.timeline.instructions.[].entries.[-].entry_id^=who-to-follow-'],
    ['/SearchTimeline', 'data.search_by_raw_query.search_timeline.timeline.instructions.[].entries.[-].entry_id^=who-to-follow-'],
    ['/Home', 'data.home.home_timeline_urt.instructions.[].entries.[-].content.content.promotedMetadata'],
    ['/SearchTimeline', 'data.search_by_raw_query.search_timeline.timeline.instructions.[].entries.[-].content.content.promotedMetadata'],
    ['/TweetDetail', 'data.threaded_conversation_with_injections_v2.instructions.[].entries.[-].content.items.[].item.content.promotedMetadata'],
    ['/UserTweets', 'data.user.result.timeline_v2.timeline.instructions.[].entries.[-].content.content.promotedMetadata'],
    ['/UserTweets', 'data.user.result.*.timeline.instructions.[].entries.[-].content.content.promotedMetadata'],
  ];
  // Whether a json-prune path exists in obj, removing the array elements
  // marked `[-]` that contain the rest of it. `[]` is any element, `*` any
  // key, and `key^=prefix` a string value starting with prefix.
  const prunePath = (obj, segs) => {
    if (!segs.length) return true;
    if (obj === null || typeof obj !== 'object') return false;
    const [seg, ...rest] = segs;
    if (seg.includes('^=')) {
      const [key, prefix] = seg.split('^=');
      return Object.hasOwn(obj, key) && typeof obj[key] === 'string' && obj[key].startsWith(prefix) && prunePath(obj, rest);
    }
    let found = false;
    if (seg === '[-]') {
      if (!Array.isArray(obj)) return false;
      for (let i = obj.length - 1; i >= 0; i--) {
        if (prunePath(obj[i], rest)) {
          obj.splice(i, 1);
          found = true;
        }
      }
      return found;
    }
    for (const key of seg === '[]' || seg === '*' ? Object.keys(obj) : [seg]) {
      if (Object.hasOwn(obj, key) && prunePath(obj[key], rest)) found = true;
    }
    return found;
  };

  const RETRY_ICON_PATH_PREFIX = 'M12 4c-4.418 0-8 3.58-8 8s3.582 8 8 8c3.806';

  // Latest 429 per GraphQL operation, from x.com's rate-limit headers.
  const rateLimits = new Map();

  const rateLimitText = (op, { limit, reset }) => {
    const resetMs = reset * 1000;
    const time = new Date(resetMs).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const minutes = Math.ceil((resetMs - Date.now()) / 60000);
    if (minutes <= 0) return `x.com rate limit for ${op} reset at ${time}. Retry now.`;
    const relative = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' }).format(minutes, 'minute');
    return `x.com rate limit hit: ${op} allows ${limit} requests per window.\nResets at ${time} (${relative}).`;
  };

  const updateRateLimitNotes = () => {
    const latest = [...rateLimits].sort((a, b) => b[1].at - a[1].at)[0];
    // The rewritten x.com's error box: a heading, a message and its buttons.
    for (const box of document.querySelectorAll('[role="alert"] > div:has(> h2 + p):has(> div > button)')) {
      let note = box.querySelector(':scope > [data-ta-ratelimit]');
      if (!latest) {
        note?.remove();
        continue;
      }
      if (!note) {
        const message = box.querySelector(':scope > p');
        note = message.cloneNode(true);
        note.setAttribute('data-ta-ratelimit', '');
        note.style.whiteSpace = 'pre-line';
        message.after(note);
      }
      const text = rateLimitText(...latest);
      if (note.textContent !== text) note.textContent = text;
    }
    for (const path of document.querySelectorAll(`[data-testid="primaryColumn"] button path[d^="${RETRY_ICON_PATH_PREFIX}"]`)) {
      const button = path.closest('button');
      const box = button.parentElement;
      let note = box.querySelector(':scope > [data-ta-ratelimit]');
      if (!latest) {
        note?.remove();
        continue;
      }
      if (!note) {
        // Copy the error message's element so the note matches its style.
        const message = button.previousElementSibling;
        note = message ? message.cloneNode(true) : document.createElement('div');
        note.setAttribute('data-ta-ratelimit', '');
        note.style.whiteSpace = 'pre-line';
        box.insertBefore(note, button);
      }
      const target = note.querySelector('span') ?? note;
      const text = rateLimitText(...latest);
      // Only write on change; writes trigger the MutationObserver.
      if (target.textContent !== text) target.textContent = text;
    }
  };

  // Each fix: { name, css?, init?, run? }. `css` is injected once, `init()`
  // runs at document-start, and `run(root)` runs on load and on every DOM
  // mutation batch.
  const fixes = [
    {
      // The header's X logo drawn as the old Twitter bird, in the logo's own
      // theme color (black or white), with the script's version in small text
      // vertically centered to its right, so it scrolls away with the header:
      // the narrow (mobile) top bar's centered logo, or the left nav's. The
      // bird is a CSS mask over the logo's svg, so it's there from the first
      // paint and survives x.com re-rendering the logo.
      name: 'version-badge',
      run() {
        // In the rewritten x.com, the visible X logo's parent: the narrow
        // layout's top bar or the rail.
        // (X_LOGO holds a :has(), which can't nest in another.)
        const xLogo = [...document.querySelectorAll(`a[href="/home"] ${X_LOGO}`)]
          .map((svg) => svg.closest('a'))
          .find((a) => a.getClientRects().length);
        xLogo?.parentElement.setAttribute('data-ta-badge-host', xLogo.closest('header') ? 'top' : 'rail');
        const host =
          document.querySelector('[data-testid="TopNavBar"]') ??
          document.querySelector(`${NAV_COLUMN} h1:has(> a[href="/home"])`) ??
          xLogo?.parentElement;
        if (!host) return;
        let badge = document.getElementById('ta-version-badge');
        if (badge?.parentElement === host) return;
        if (!badge) {
          const info =
            (typeof GM_info === 'object' && GM_info) || (typeof GM === 'object' && GM.info) || undefined;
          // Injected as a plain <script> (e.g. by a proxy), there is no GM_info,
          // but the tag's text still holds the metadata block.
          const version = info?.script?.version ?? scriptTagVersion ?? '?';
          badge = document.createElement('a');
          badge.id = 'ta-version-badge';
          badge.href = REPO_URL;
          badge.target = '_blank';
          badge.rel = 'noopener';
          badge.setAttribute('aria-label', `twitter-annoyances ${version} on GitHub`);
          badge.textContent = version;
          // Keep the tap from x.com's header (scroll to top, the logo link).
          for (const type of ['click', 'pointerdown', 'touchstart']) {
            badge.addEventListener(type, (e) => e.stopPropagation());
          }
        }
        host.append(badge);
      },
      css: `
        :is([data-testid="TopNavBar"], ${NAV_COLUMN} h1) svg:has(path[d^="${X_LOGO_PATH_PREFIX}"]),
        a[href="/home"] ${X_LOGO} {
          background-color: currentColor;
          -webkit-mask: url("data:image/svg+xml,${encodeURIComponent(
            `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="${BIRD_PATH}"/></svg>`,
          )}") center / contain no-repeat;
          mask: url("data:image/svg+xml,${encodeURIComponent(
            `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="${BIRD_PATH}"/></svg>`,
          )}") center / contain no-repeat;
        }
        :is([data-testid="TopNavBar"], ${NAV_COLUMN} h1) svg path[d^="${X_LOGO_PATH_PREFIX}"],
        a[href="/home"] ${X_LOGO} > * {
          visibility: hidden;
        }
        /* A link to the script's repository. The padding is a bigger tap
           target around the small text; the offsets below account for it. */
        #ta-version-badge {
          position: absolute;
          z-index: 1;
          padding: 10px 6px;
          color: rgb(113 118 123);
          font: 10px/1 -apple-system, system-ui, sans-serif;
          white-space: nowrap;
          text-decoration: none;
        }
        #ta-version-badge:hover {
          text-decoration: underline;
        }
        /* Right of the centered logo, in the avatar-and-logo row. */
        [data-testid="TopNavBar"] > #ta-version-badge {
          top: 25px;
          left: calc(50% + 12px);
          transform: translateY(-50%);
        }
        ${NAV_COLUMN} h1:has(> #ta-version-badge),
        [data-ta-badge-host]:has(> #ta-version-badge) {
          position: relative;
        }
        [data-ta-badge-host="top"] > #ta-version-badge {
          top: 50%;
          left: calc(50% + 14px);
          transform: translateY(-50%);
        }
        [data-ta-badge-host="rail"] > #ta-version-badge {
          top: calc(100% - 12px);
          left: 50%;
          transform: translateX(-50%);
        }
        /* The icon-only nav is too narrow for it beside the bird, so it goes
           under it. */
        ${NAV_COLUMN} h1 > #ta-version-badge {
          top: calc(100% - 14px);
          left: 50%;
          transform: translateX(-50%);
        }`,
    },
    {
      // The left nav as icons only at every window width, the way x.com lays
      // it out on narrower windows: the labels are hidden, the column is
      // x.com's icon-only width, and the Post button and account switcher
      // become round icons.
      name: 'icon-only-nav',
      css: `
        ${LABELED_NAV_COLUMN} > div,
        ${LABELED_NAV_COLUMN} > div > div,
        ${LABELED_NAV_COLUMN} > div > div > div {
          width: 88px !important;
        }
        ${LABELED_NAV_COLUMN} > div > div > div > div,
        ${LABELED_NAV_COLUMN} div:has(> nav),
        ${LABELED_NAV_COLUMN} nav,
        ${LABELED_NAV_COLUMN} nav > *,
        ${LABELED_NAV_COLUMN} div:has(> [data-testid="SideNav_NewTweet_Button"]) {
          align-items: center !important;
        }
        ${LABELED_NAV_COLUMN} nav > * div[dir],
        ${LABELED_NAV_COLUMN} [data-testid="SideNav_NewTweet_Button"] > div > *,
        ${LABELED_NAV_COLUMN} [data-testid="SideNav_AccountSwitcher_Button"] > div:not(:first-child) {
          display: none !important;
        }
        ${LABELED_NAV_COLUMN} [data-testid="SideNav_NewTweet_Button"] {
          width: 52px !important;
          min-height: 52px !important;
          padding: 0 !important;
        }
        ${LABELED_NAV_COLUMN} [data-testid="SideNav_NewTweet_Button"] > div {
          justify-content: center !important;
        }
        /* The rewritten x.com sizes its rail from this variable: 0 is its
           icon-only layout, 1 the labeled one. */
        [class*="[--x-sidebar-expanded:"] {
          --x-sidebar-expanded: 0 !important;
          margin-inline-start: auto !important;
        }
        /* Its slot keeps the labeled rail's width, so the main column stays
           where x.com puts it, and the rail sits at the slot's end, beside
           the main column. */
        :has(> [class*="[--x-sidebar-expanded:"]) {
          width: calc(72px + 184px * var(--x-sidebar-wide, 0)) !important;
        }
        ${LABELED_NAV_COLUMN} [data-testid="SideNav_NewTweet_Button"] > div::before {
          content: "";
          width: 24px;
          height: 24px;
          background-color: currentColor;
          -webkit-mask: url("data:image/svg+xml,${encodeURIComponent(COMPOSE_ICON_SVG)}") center / contain no-repeat;
          mask: url("data:image/svg+xml,${encodeURIComponent(COMPOSE_ICON_SVG)}") center / contain no-repeat;
        }`,
    },
    {
      // Hidden rather than removed, so the main column keeps the position and
      // width x.com gives it beside the right column.
      name: 'hide-right-column',
      css: `
        [data-testid="sidebarColumn"],
        ${XASIDE} {
          visibility: hidden !important;
        }`,
    },
    {
      name: 'hide-floating-drawers',
      css: `
        [data-testid="GrokDrawer"],
        [data-testid="chat-drawer-root"],
        [data-slot="xds-dock"] {
          display: none !important;
        }`,
    },
    {
      // Hide the nav links; the "More" menu gets copies that navigate the
      // same way. The originals stay in the DOM so their icons can be reused.
      name: 'move-nav-items-to-more-menu',
      css:
        MOVED_TO_MENU.flatMap(({ selector, x = selector }) => [`${NAV_COLUMN} ${selector}`, `${XNAV} > ${x}`]).join(',\n') +
        ' { display: none !important; }',
      run() {
        // The rewritten x.com's menu. Its items navigate by clicking the
        // hidden rail links, so x.com's router handles them as its own.
        const xSettings = document.querySelector(`${XMENU} a[href="/settings"]`);
        if (xSettings) {
          rememberLabel('settings', xSettings.textContent.trim());
          const template = xSettings.parentElement;
          const list = template.parentElement;
          if (list.querySelector('[data-ta-moved]')) return;
          list.prepend(
            ...MOVED_TO_MENU.flatMap(({ key, selector, x = selector }) => {
              const navLink = document.querySelector(`${XNAV} > ${x}`);
              if (!navLink) return [];
              const label = navLink.querySelector('[data-label]')?.textContent.trim() || navLink.getAttribute('aria-label') || key;
              const item = template.cloneNode(true);
              const a = item.querySelector('a');
              a.setAttribute('href', navLink.getAttribute('href'));
              a.dataset.taMoved = key;
              a.querySelector(':scope > div').textContent = label;
              const navSvg = navLink.querySelector('svg[data-icon]');
              if (navSvg) a.querySelector('svg').replaceWith(navSvg.cloneNode(true));
              // The menu highlights hovered items through data-highlighted,
              // which it only sets on items it rendered itself.
              a.addEventListener('pointerenter', () => a.setAttribute('data-highlighted', ''));
              a.addEventListener('pointerleave', () => a.removeAttribute('data-highlighted'));
              onPlainClick(a, () => {
                document.querySelector(`${XNAV} > button[aria-haspopup="menu"]`)?.click();
                navLink.click();
              });
              return [item];
            }),
          );
          return;
        }
        const settings = document.querySelector(MENU_SETTINGS);
        if (!settings) return;
        rememberLabel('settings', settings.textContent.trim());
        const template = settings.parentElement;
        const list = template.parentElement;
        if (list.querySelector('[data-ta-moved]')) return;

        const items = MOVED_TO_MENU.flatMap(({ key, selector }) => {
          const navLink = document.querySelector(`${NAV_COLUMN} ${selector}`);
          if (!navLink) return [];
          // The nav only renders visible text in its wide layout; otherwise
          // use its (longer) accessible name. Both are localized by x.com.
          const label = navLink.textContent.trim() || navLink.getAttribute('aria-label') || key;
          const href = navLink.getAttribute('href');
          const item = template.cloneNode(true);
          const a = item.querySelector('a');
          if (href) a.setAttribute('href', href);
          else a.removeAttribute('href');
          a.dataset.testid = `ta-menu-${key}`;
          a.dataset.taMoved = '';
          a.querySelector('span').textContent = label;
          const navSvg = navLink.querySelector('svg');
          if (navSvg) {
            const svg = a.querySelector('svg');
            svg.setAttribute('viewBox', navSvg.getAttribute('viewBox'));
            svg.replaceChildren(...[...navSvg.childNodes].map((n) => n.cloneNode(true)));
          }
          mirrorHover(a, () => document.querySelector(MENU_SETTINGS));
          onPlainClick(a, () => {
            // The More button toggles the menu; synthetic Escape doesn't close it.
            document.querySelector('[data-testid="AppTabBar_More_Menu"]')?.click();
            // Items without an href navigate from x.com's own click handler.
            if (href) spaNavigate(href);
            else navLink.click();
          });
          return [item];
        });
        list.prepend(...items);
      },
    },
    {
      // X Money buttons outside the "More" menu, such as the one next to
      // "Edit profile" (testid ownProfilePaymentsButton).
      name: 'hide-x-money-buttons',
      css: `
        ${MONEY_BUTTON}:not([data-ta-moved]),
        :is(a, button):has(svg[data-icon^="icon-xmoney"]):not([data-ta-moved]) {
          display: none !important;
        }`,
    },
    {
      // Hide "Settings and privacy" in the "More" menu and add it to the nav,
      // built from a copy of the Profile link so it matches the other items.
      name: 'settings-in-nav',
      css: `
        [data-testid="Dropdown"] div:has(> a[data-testid="settings"]),
        ${XMENU} div:has(> a[href="/settings"]) {
          display: none !important;
        }`,
      run() {
        const settings = ensureXNavItem({
          key: 'settings',
          href: '/settings',
          iconPath: GEAR_PATH,
          label: learnedLabel('settings', 'Settings and privacy'),
          after: (profile) => profile,
        });
        setXNavActive(settings, location.pathname.startsWith('/settings'));
        ensureNavItem({
          testid: 'ta-nav-settings',
          href: '/settings',
          iconPath: GEAR_PATH,
          label: learnedLabel('settings', 'Settings and privacy'),
          after: (profile) => profile,
        });
      },
    },
    {
      // Heart link to your likes (the Likes tab of the History page), placed
      // after History/Bookmarks.
      name: 'likes-in-nav',
      run() {
        const tab = document.querySelector(
          '[data-testid="primaryColumn"] [role="tab"][href="/i/history/likes"], main [role="tablist"] a[href="/i/history/likes"]',
        );
        // The rewritten x.com's tabs repeat their label in a hidden copy.
        if (tab) rememberLabel('likes', (tab.querySelector('span') ?? tab).firstChild?.textContent.trim() || tab.textContent.trim());
        const onLikes = location.pathname === '/i/history/likes';
        const heart = ensureXNavItem({
          key: 'likes',
          href: '/i/history/likes',
          iconPath: HEART_PATH,
          activePath: HEART_FILLED_PATH,
          label: learnedLabel('likes', 'Likes'),
          after: () => document.querySelector(`${XNAV} > a[href="/i/history"], ${XNAV} > a[href="/i/bookmarks"]`),
        });
        setXNavActive(heart, onLikes);
        // x.com shows History as the current page on its Likes tab too. Within
        // /i/history it won't redraw History when leaving Likes, so restore it.
        const history = document.querySelector(`${XNAV} > a[href="/i/history"]`);
        if (heart && history) {
          if (onLikes && history.classList.contains('active')) {
            history.dataset.taInactive = '';
            setXNavActive(history, false);
          } else if (!onLikes && history.hasAttribute('data-ta-inactive')) {
            delete history.dataset.taInactive;
            if (location.pathname.startsWith('/i/history')) setXNavActive(history, true);
          }
        }
        ensureNavItem({
          testid: 'ta-nav-likes',
          href: '/i/history/likes',
          iconPath: HEART_PATH,
          label: learnedLabel('likes', 'Likes'),
          after: (profile) =>
            document.querySelector(`${NAV} > a[href="/i/history"], ${NAV} > a[href="/i/bookmarks"]`) ??
            profile.previousElementSibling,
        });
        updateLikesActiveState();
      },
    },
    {
      // Narrow (mobile) layout: a bottom tab bar plus a drawer opened from the
      // avatar, instead of the left nav and its "More" menu. Chat leaves the
      // tab bar for the drawer, and Likes joins the drawer after History.
      // Search stays in the tab bar, since it is the only search box. The
      // drawer's Calls item is hidden but kept as the template for new items.
      name: 'mobile-nav',
      css: `
        [data-testid="BottomBar"] :is(${MOBILE_MOVED.map(({ href }) => `a[href="${href}"]`).join(', ')}),
        ${MOBILE_MOVED.map(({ icon }) => XBAR_TAB(icon)).join(',\n        ')} {
          display: none !important;
        }`,
      run() {
        // The rewritten x.com's drawer: Chat and Likes join it, before and
        // after History, built from copies of History.
        const xHistory = document.querySelector(`${XDRAWER} nav > a[href="/i/history"]`);
        if (xHistory && !xHistory.parentElement.querySelector(':scope > [data-ta-drawer]')) {
          const labelEl = (a) => [...a.querySelectorAll('*')].find((e) => !e.children.length && e.textContent.trim());
          const drawerLink = (key, href, label, setIcon) => {
            const a = xHistory.cloneNode(true);
            a.setAttribute('href', href);
            a.dataset.taDrawer = key;
            a.classList.remove('active');
            a.removeAttribute('data-status');
            a.removeAttribute('aria-current');
            const text = labelEl(a);
            if (text) text.textContent = label;
            setIcon(a);
            onPlainClick(a, () => spaNavigate(href));
            return a;
          };
          const moved = MOBILE_MOVED.flatMap(({ key, href, icon }) => {
            const tab = document.querySelector(XBAR_TAB(icon))?.firstElementChild;
            if (!tab) return [];
            const label = tab.getAttribute('aria-label')?.trim() || key;
            const svg = tab.querySelector('svg[data-icon]');
            return [
              drawerLink(key, href, label, (a) => {
                // The tab's icon drawn in the drawer item's own svg, which
                // carries the drawer's sizing.
                const own = a.querySelector('svg');
                if (!own || !svg) return;
                own.setAttribute('viewBox', svg.getAttribute('viewBox'));
                own.replaceChildren(...[...svg.childNodes].map((n) => n.cloneNode(true)));
              }),
            ];
          });
          xHistory.before(...moved);
          xHistory.after(drawerLink('likes', '/i/history/likes', learnedLabel('likes', 'Likes'), (a) => setXIcons(a, HEART_PATH, HEART_FILLED_PATH)));
          return;
        }
        // Each drawer link sits in its own wrapper inside the list.
        const calls = document.querySelector(`${MOBILE_DRAWER} a[href="/i/calls"]`)?.parentElement;
        const list = calls?.parentElement;
        if (!list || list.querySelector('[data-ta-drawer]')) return;
        const drawerItem = ({ key, href, label, svgFrom, iconPath }) => {
          const item = calls.cloneNode(true);
          const a = item.querySelector('a');
          a.setAttribute('href', href);
          a.dataset.testid = `ta-drawer-${key}`;
          a.dataset.taDrawer = '';
          a.querySelector('span').textContent = label;
          const svg = a.querySelector('svg');
          if (svgFrom) {
            svg.setAttribute('viewBox', svgFrom.getAttribute('viewBox'));
            svg.replaceChildren(...[...svgFrom.childNodes].map((n) => n.cloneNode(true)));
          } else {
            svg.querySelector('g').innerHTML = `<path d="${iconPath}"></path>`;
          }
          // Navigating closes the drawer.
          onPlainClick(a, () => spaNavigate(href));
          return item;
        };
        const moved = MOBILE_MOVED.flatMap(({ key, href }) => {
          const tab = document.querySelector(`[data-testid="BottomBar"] a[href="${href}"]`);
          if (!tab) return [];
          const label = tab.getAttribute('aria-label')?.trim() || tab.textContent.trim() || key;
          return [drawerItem({ key, href, label, svgFrom: tab.querySelector('svg') })];
        });
        calls.after(...moved);
        const likes = drawerItem({
          key: 'likes',
          href: '/i/history/likes',
          label: learnedLabel('likes', 'Likes'),
          iconPath: HEART_PATH,
        });
        (list.querySelector('a[href="/i/history"]')?.parentElement ?? moved.at(-1) ?? calls).after(likes);
      },
    },
    {
      // Narrow layout's bottom tab bar: add a Likes tab and order the tabs
      // Home, Notifications, Likes, Search. The tabs are the flex row's direct
      // children, so CSS order moves them without touching x.com's DOM order.
      name: 'mobile-tab-bar',
      css: `
        [data-testid="BottomBar"] nav > a[href="/home"] { order: 1; }
        [data-testid="BottomBar"] nav > a[href="/notifications"] { order: 2; }
        [data-testid="BottomBar"] nav > a[data-testid="ta-tab-likes"] { order: 3; }
        [data-testid="BottomBar"] nav > a[href="/explore"] { order: 4; }
        ${XBAR_TAB('icon-home')} { order: 1; }
        ${XBAR_TAB('icon-bell')} { order: 2; }
        ${XBAR} > [data-ta-tab="likes"] { order: 3; }
        ${XBAR_TAB('icon-search')} { order: 4; }

        /* The rewritten x.com's floating tab bar shrinks to its current tab
           in the corner while scrolling down. Likes folds away with the
           others, on x.com's spring (400ms). */
        ${XBAR} > [data-ta-tab="likes"] {
          transition: flex-grow 400ms ${X_SPRING}, opacity 400ms ${X_SPRING};
        }
        ${XBAR}:has(> div > button) > [data-ta-tab="likes"] {
          flex-grow: 0 !important;
          opacity: 0 !important;
          pointer-events: none;
        }
        /* x.com's sliding highlight behind the current tab, sized and placed
           for its own tabs; moved to the current one of the tabs shown. */
        ${XBAR}[data-ta-pill] > span > span {
          width: calc(100% / var(--ta-pill-n)) !important;
          transform: translateX(calc(var(--ta-pill-i) * 100%)) !important;
          transition: transform 400ms ${X_SPRING}, width 400ms ${X_SPRING};
        }
        /* x.com neither highlights a tab nor shrinks the bar on Likes,
           which isn't one of its pages, so do both here. */
        ${XBAR}[data-ta-on-likes] {
          transition: width 400ms ${X_SPRING}, height 400ms ${X_SPRING};
        }
        ${XBAR}[data-ta-on-likes] > span > span {
          opacity: 1 !important;
          transition: transform 400ms ${X_SPRING}, width 400ms ${X_SPRING}, opacity 400ms ${X_SPRING};
        }
        ${XBAR}[data-ta-on-likes] > div:not([data-ta-tab]) {
          transition: flex-grow 400ms ${X_SPRING}, opacity 400ms ${X_SPRING};
        }
        ${XBAR}[data-ta-collapsed] {
          width: 48px !important;
          height: 48px !important;
        }
        ${XBAR}[data-ta-collapsed] > span > span { opacity: 0 !important; }
        ${XBAR}[data-ta-collapsed] > div:not([data-ta-tab]) {
          flex-grow: 0 !important;
          opacity: 0 !important;
          pointer-events: none;
        }`,
      init() {
        // On Likes, shrink the bar while scrolling down and restore it while
        // scrolling up, as x.com does on its own pages.
        let lastY = scrollY;
        addEventListener(
          'scroll',
          () => {
            const bar = document.querySelector(`${XBAR}[data-ta-on-likes]`);
            if (bar && scrollY !== lastY) setXBarCollapsed(bar, scrollY > lastY && scrollY > 0);
            lastY = scrollY;
          },
          { passive: true },
        );
      },
      run() {
        // The rewritten x.com's tab bar.
        const wrap = document.querySelector(XBAR_TAB('icon-search'));
        if (wrap) {
          const bar = wrap.parentElement;
          let tab = bar.querySelector(':scope > [data-ta-tab="likes"]');
          // Built from Search while it's a link, not a shrunken bar's button.
          if (!tab && !wrap.querySelector(':scope > a')) return;
          if (!tab) {
            tab = wrap.cloneNode(true);
            tab.dataset.taTab = 'likes';
            const a = tab.querySelector('a');
            a.setAttribute('href', '/i/history/likes');
            a.setAttribute('aria-label', learnedLabel('likes', 'Likes'));
            // Tapping the shrunken bar opens it back up, as x.com's does.
            onPlainClick(a, () =>
              bar.hasAttribute('data-ta-collapsed') ? setXBarCollapsed(bar, false) : spaNavigate('/i/history/likes'),
            );
            wrap.after(tab);
          }
          const onLikes = location.pathname === '/i/history/likes';
          if (onLikes) setAttr(bar, 'data-ta-on-likes', '');
          else {
            bar.removeAttribute('data-ta-on-likes');
            setXBarCollapsed(bar, false);
          }
          // While x.com has shrunk the bar to its current tab (its tabs turn
          // into buttons that open it back up), keep Likes out of reach.
          tab.inert = !!bar.querySelector(':scope > div > button');
          // Place the highlight on the current tab among those shown.
          const shown = [...bar.children]
            .filter((el) => el.tagName === 'DIV' && getComputedStyle(el).display !== 'none')
            .map((el, i) => ({ el, i, order: Number(getComputedStyle(el).order) || 0 }))
            .sort((x, y) => x.order - y.order || x.i - y.i)
            .map(({ el }) => el);
          const current = onLikes ? tab : shown.find((el) => el.querySelector(':scope > a[aria-current="page"]'));
          if (current) {
            const rtl = getComputedStyle(bar).direction === 'rtl';
            bar.style.setProperty('--ta-pill-n', String(shown.length));
            bar.style.setProperty('--ta-pill-i', String(shown.indexOf(current) * (rtl ? -1 : 1)));
            setAttr(bar, 'data-ta-pill', '');
          }
          const a = tab.querySelector('a');
          setXNavActive(a, onLikes);
          const icons = a.querySelectorAll('svg[data-icon], svg[data-ta-icon]');
          if (icons.length > 1) setXIcons(a, HEART_PATH, HEART_FILLED_PATH);
          else setXIcons(a, onLikes ? HEART_FILLED_PATH : HEART_PATH);
          return;
        }
        const search = document.querySelector('[data-testid="BottomBar"] nav > a[href="/explore"]');
        if (!search) return;
        let tab = search.parentElement.querySelector('[data-testid="ta-tab-likes"]');
        if (!tab) {
          // Built from Search, which never carries an unread badge.
          tab = search.cloneNode(true);
          tab.setAttribute('href', '/i/history/likes');
          tab.setAttribute('aria-label', learnedLabel('likes', 'Likes'));
          tab.dataset.testid = 'ta-tab-likes';
          onPlainClick(tab, () => spaNavigate('/i/history/likes'));
          search.after(tab);
        }
        // Filled while on the Likes page, like the native tabs' active icons.
        const path = location.pathname === '/i/history/likes' ? HEART_FILLED_PATH : HEART_PATH;
        const g = tab.querySelector('svg > g');
        if (g.firstElementChild?.getAttribute('d') !== path) g.innerHTML = `<path d="${path}"></path>`;
      },
    },
    {
      // Calls, Grok, Premium, Business and Ads: gone from every menu, matched
      // by link since their labels are localized. Menu and drawer links sit
      // in their own wrappers, which are hidden with them.
      name: 'hide-menu-items',
      css: `
        ${NAV_COLUMN} :is(${HIDDEN_MENU_LINKS}),
        [data-testid="BottomBar"] :is(${HIDDEN_MENU_LINKS}),
        :is([data-testid="Dropdown"], ${MOBILE_DRAWER}) div:has(> :is(${HIDDEN_MENU_LINKS})),
        ${XNAV} > :is(${HIDDEN_MENU_LINKS}),
        ${XBAR} > div:has(> :is(${HIDDEN_MENU_LINKS})),
        ${XBAR_TAB('icon-logo-grok')},
        ${XDRAWER} nav > :is(${HIDDEN_MENU_LINKS}),
        [data-slot="xds-menu-content"] div:has(> :is(${HIDDEN_MENU_LINKS})),
        header[data-page-header] a[href^="/i/premium"] {
          display: none !important;
        }`,
    },
    {
      // Matched by icon, since the button's label is localized. The same icon
      // also marks "Translated from …" lines, which aren't buttons.
      // Also covers other Grok-icon buttons such as "Profile Summary" in the
      // profile header, hover card and (in the narrow layout) top bar, and
      // links into Grok such as the "Edit image" overlay on hovered photos,
      // which on a post's own page links straight to grok.com.
      name: 'hide-grok-buttons',
      css: `
        :is(article[data-testid="tweet"], [data-testid="HoverCard"]) div:has(> button path[d^="${GROK_ICON_PATH_PREFIX}"]),
        :is([data-testid="primaryColumn"], [data-testid="TopNavBar"]) button:has(path[d^="${GROK_ICON_PATH_PREFIX}"]),
        a[href^="/i/grok-redirect"],
        a[href^="https://grok.com/imagine"],
        button:has(${GROK_ICON}) {
          display: none !important;
        }`,
    },
    {
      // The "You aren't verified yet" box on your own profile has no test ID;
      // its link to the Premium sign-up page is the stable marker. Only hide
      // siblings of the profile header, never the header or posts. The
      // redesigned profile (any account's) shows it as a design-system callout;
      // hide its margin wrapper too.
      name: 'hide-profile-verify-upsell',
      css: `
        [data-testid="primaryColumn"] :has(> * [data-testid="UserName"])
          > :has(a[href="/i/premium_sign_up"]):not(:has([data-testid="UserName"], article)),
        main div:has(> [data-slot="xds-callout"] a[href="/i/premium_sign_up"]) {
          display: none !important;
        }`,
    },
    {
      // Premium upsell modals, such as "Want more people to see your reply?"
      // after posting a reply: their main action links to a Premium page.
      // Hidden so they never flash, then dismissed ("Maybe later") so x.com
      // drops its backdrop, scroll lock and focus trap.
      name: 'dismiss-premium-upsell-modal',
      css: `
        [data-base-ui-portal]:has([data-slot="xds-modal-footer-actions"] > a[href^="/i/premium"]) {
          display: none !important;
        }`,
      run() {
        const dismiss = document.querySelectorAll(
          '[data-slot="xds-modal-footer-actions"]:has(> a[href^="/i/premium"]) > button[data-slot="xds-button"]:not([data-ta-dismissed])',
        );
        for (const button of dismiss) {
          button.setAttribute('data-ta-dismissed', '');
          button.click();
        }
      },
    },
    {
      // Composer toolbar, both inline on Home and in the Post dialog.
      name: 'hide-grok-image-generation',
      css: `
        [data-testid="toolBar"] [data-testid="grokImgGen"],
        nav button:has(${GROK_ICON}) {
          display: none !important;
        }`,
    },
    {
      // Promoted posts have no test ID and their "Ad" label is localized, so
      // read React's props for the post. If that ever fails, fall back to ads
      // having no timestamp anywhere in the post.
      name: 'hide-promoted-posts',
      run() {
        for (const article of document.querySelectorAll('article:not([data-ta-checked])')) {
          article.setAttribute('data-ta-checked', '');
          if (!isPromoted(article)) continue;
          (article.closest('[data-testid="cellInnerDiv"], li') ?? article).setAttribute('data-ta-ad', '');
        }
      },
      css: `
        [data-testid="cellInnerDiv"][data-ta-ad],
        :is(li, article)[data-ta-ad] {
          display: none !important;
        }`,
    },
    {
      // The rest of the x.com ads that uBlock Origin's default lists (uBlock
      // filters and EasyList) hide: promoted trends, accounts and Explore
      // heroes (marked by the ad icon), ad placements carrying an impression
      // pixel, "Promoted Post" modules, and older layouts' ad markup.
      name: 'hide-ad-placements',
      css: `
        div[data-testid="trend"]:has(path[d$="${AD_ICON_PATH_SUFFIX}"]),
        div[data-testid="UserCell"]:has(path[d$="${AD_ICON_PATH_SUFFIX}"]),
        div[data-testid="eventHero"]:has(path[d$="${AD_ICON_PATH_SUFFIX}"]),
        a[href*="src=promoted_trend_click"],
        a[href*="src=promoted_trend_click"] + div,
        [data-testid="cellInnerDiv"] > div:has([data-testid$="-impression-pixel"]),
        div[data-testid="placementTracking"]:has(div[data-testid$="-impression-pixel"]),
        div[data-testid="cellInnerDiv"] > div > div[class] > div[class][data-testid="placementTracking"],
        div[data-testid="cellInnerDiv"] a[aria-label="Follow the action"],
        article[data-testid="tweet"] a[href^="https://linkneverdiel.com"],
        [data-ta-ad-slot],
        .promoted-account,
        .promotion,
        .stream-item-group-start[label="promoted"],
        .tweet:has(.promo),
        [id^="urt"] > ul > li:has([class*="data-ad-disclosure"]),
        [id^="urt"] > ul > li:has([target="_blank"][href*="?twclid="]),
        [id^="urt"] > ul > li[data-index]:has(.x-link + button [href="#icon-more-dots-hor"]) {
          display: none !important;
        }`,
      // Text matches CSS can't express: a trend labelled "Promoted by …",
      // and a "Promoted" section heading (the module itself for a
      // "Promoted Post" one).
      run() {
        for (const trend of document.querySelectorAll('[data-testid="trend"]:not([data-ta-ad-checked])')) {
          trend.setAttribute('data-ta-ad-checked', '');
          if (PROMOTED_LABEL.test(trend.textContent)) trend.parentElement?.setAttribute('data-ta-ad-slot', '');
        }
        for (const heading of document.querySelectorAll('h2[role="heading"]:not([data-ta-ad-checked])')) {
          heading.setAttribute('data-ta-ad-checked', '');
          if (!PROMOTED_LABEL.test(heading.textContent)) continue;
          heading.setAttribute('data-ta-ad-slot', '');
          const clamp = heading.closest('div[style^="transform"]') && heading.querySelector(':scope > div[style^="-webkit-line-clamp"] > span');
          if (clamp && PROMOTED_POST_LABEL.test(clamp.textContent.trim())) heading.parentElement?.setAttribute('data-ta-ad-slot', '');
        }
      },
    },
    {
      // The x.com request rules in uBlock Origin's default lists (uBlock
      // filters and its Privacy list, EasyList and EasyPrivacy), for browsers
      // without it. Ads (and "Discover more" and "Who to follow") are cut from timeline responses,
      // so x.com never shows or counts them; telemetry requests fail as if
      // blocked; and the viewer and flow pings get an empty reply.
      name: 'block-ad-and-tracking-requests',
      init() {
        const pruneRulesFor = (url) => PRUNE_RULES.filter(([match]) => url.includes(match)).map(([, path]) => path);
        const blocked = (url) => BLOCKED_REQUESTS.some((re) => re.test(url));
        const stubbed = (url) => STUBBED_REQUESTS.some((part) => url.includes(part));
        const absolute = (url) => {
          try {
            return new URL(String(url), location.href).href;
          } catch {
            return String(url);
          }
        };

        // A JSON body with the matching entries cut, or the body as it was.
        const pruneBody = (body, paths) => {
          try {
            const json = typeof body === 'string' ? JSON.parse(body) : JSON.parse(JSON.stringify(body));
            if (!paths.map((path) => prunePath(json, path.split('.'))).some(Boolean)) return body;
            return typeof body === 'string' ? JSON.stringify(json) : toPageObject(json);
          } catch {
            return body;
          }
        };

        const proto = pageWindow.XMLHttpRequest.prototype;
        // Another extension (such as uBlock Origin's XHR scriptlets) may have
        // replaced XMLHttpRequest with a subclass, so look up the chain.
        const getter = (name) => {
          for (let p = proto; p; p = Object.getPrototypeOf(p)) {
            const get = Object.getOwnPropertyDescriptor(p, name)?.get;
            if (get) return get;
          }
        };
        const getResponse = getter('response');
        const getResponseText = getter('responseText');
        const getReadyState = getter('readyState');
        const urls = new WeakMap();
        const { open, send } = proto;
        proto.open = toPage(function (method, url) {
          urls.set(this, absolute(url));
          return Reflect.apply(open, this, [...arguments]);
        });
        proto.send = toPage(function () {
          const url = urls.get(this) ?? '';
          const xhr = pageObject(this);
          if (blocked(url) || stubbed(url)) {
            // Finish it without sending: blocked as a network error, stubbed
            // as an empty success.
            const ok = !blocked(url);
            const props = { readyState: 4, status: ok ? 200 : 0, statusText: ok ? 'OK' : '', response: '', responseText: '', responseURL: ok ? url : '' };
            for (const [name, value] of Object.entries(props)) {
              Object.defineProperty(xhr, name, { value, configurable: true });
            }
            setTimeout(() => {
              for (const type of ['readystatechange', ok ? 'load' : 'error', 'loadend']) {
                this.dispatchEvent(new pageWindow.Event(type));
              }
            });
            return;
          }
          const paths = pruneRulesFor(url);
          if (paths.length) {
            const pruned = new Map();
            const prunedGetter = (get) =>
              toPage(function () {
                const body = Reflect.apply(get, this, []);
                if (Reflect.apply(getReadyState, this, []) !== 4) return body;
                if (!pruned.has(get)) pruned.set(get, pruneBody(body, paths));
                return pruned.get(get);
              });
            Object.defineProperty(xhr, 'response', { get: prunedGetter(getResponse), configurable: true });
            if (this.responseType === '' || this.responseType === 'text') {
              Object.defineProperty(xhr, 'responseText', { get: prunedGetter(getResponseText), configurable: true });
            }
          }
          return Reflect.apply(send, this, [...arguments]);
        });

        const fetch = pageWindow.fetch;
        pageWindow.fetch = toPage(function (input) {
          const url = absolute(typeof input === 'object' && input && 'url' in input ? input.url : input);
          if (blocked(url)) return pageWindow.Promise.reject(new pageWindow.TypeError('Failed to fetch'));
          if (stubbed(url)) return pageWindow.Promise.resolve(new pageWindow.Response(''));
          const response = Reflect.apply(fetch, pageWindow, [...arguments]);
          const op = graphqlOp(url);
          // The rewritten x.com fetches its GraphQL queries instead of using
          // XMLHttpRequest.
          if (op) {
            response.then(
              toPage((res) => {
                if (res.status === 429) {
                  rateLimits.set(op, {
                    limit: res.headers.get('x-rate-limit-limit') ?? '?',
                    reset: Number(res.headers.get('x-rate-limit-reset')),
                    at: Date.now(),
                  });
                } else if (res.ok) rateLimits.delete(op);
                if (!res.ok || !graphqlListeners.length) return;
                res
                  .clone()
                  .text()
                  .then(
                    toPage((text) => {
                      let json;
                      try {
                        json = JSON.parse(text);
                      } catch {}
                      if (json) notifyGraphql(op, json);
                    }),
                  );
              }),
              toPage(() => {}),
            );
          }
          const paths = pruneRulesFor(url);
          if (!paths.length) return response;
          return response.then(
            toPage((res) =>
              res
                .clone()
                .text()
                .then(
                  toPage((text) => {
                    const body = pruneBody(text, paths);
                    if (body === text) return res;
                    const init = new pageWindow.Object();
                    init.status = res.status;
                    init.statusText = res.statusText;
                    init.headers = res.headers;
                    return new pageWindow.Response(body, init);
                  }),
                  toPage(() => res),
                ),
            ),
          );
        });

        const navProto = pageWindow.Navigator.prototype;
        const { sendBeacon } = navProto;
        if (sendBeacon) {
          navProto.sendBeacon = toPage(function (url) {
            if (blocked(absolute(url)) || stubbed(absolute(url))) return true;
            return Reflect.apply(sendBeacon, this, [...arguments]);
          });
        }

        // Live updates (EventSource) from blocked URLs close at once, as if
        // the connection failed.
        const { EventSource } = pageWindow;
        if (EventSource) {
          const BlockableEventSource = toPage(function (url) {
            if (!new.target) return Reflect.apply(EventSource, this, [...arguments]);
            if (!blocked(absolute(url))) return Reflect.construct(EventSource, [...arguments], EventSource);
            const source = new pageWindow.EventTarget();
            const props = { url: absolute(url), readyState: 2, withCredentials: false, onopen: null, onmessage: null, onerror: null };
            for (const [name, value] of Object.entries(props)) {
              Object.defineProperty(pageObject(source), name, { value, writable: true, configurable: true });
            }
            Object.defineProperty(pageObject(source), 'close', { value: toPage(() => {}), configurable: true });
            setTimeout(() => {
              const event = new pageWindow.Event('error');
              source.dispatchEvent(event);
              const onerror = pageObject(source).onerror;
              if (typeof onerror === 'function') Reflect.apply(onerror, source, [event]);
            });
            return source;
          });
          pageObject(BlockableEventSource).prototype = EventSource.prototype;
          for (const name of ['CONNECTING', 'OPEN', 'CLOSED']) pageObject(BlockableEventSource)[name] = EventSource[name];
          pageWindow.EventSource = BlockableEventSource;
        }

        // Scripts x.com loads on demand, such as the notice it shows when it
        // thinks an ad blocker is on, fail to load as if blocked.
        const nodeProto = pageWindow.Node.prototype;
        for (const name of ['appendChild', 'insertBefore']) {
          const insert = nodeProto[name];
          nodeProto[name] = toPage(function (node) {
            if (node?.tagName === 'SCRIPT' && node.src && blocked(node.src)) {
              setTimeout(() => node.dispatchEvent(new pageWindow.Event('error')));
              return node;
            }
            return Reflect.apply(insert, this, [...arguments]);
          });
        }

        // EasyPrivacy reports the Global Privacy Control signal as off here.
        // Some browsers (such as Helium) define it as unchangeable.
        if (Object.getOwnPropertyDescriptor(navProto, 'globalPrivacyControl')?.configurable !== false) {
          Object.defineProperty(navProto, 'globalPrivacyControl', { value: false, configurable: true });
        }
      },
    },
    {
      // Share links get ?s=<client>&t=<sharer id>&a=... appended. Strip them from
      // copied/shared links and from the address bar when opening one. Runs
      // before the media fix so its address-bar cleanup isn't seen as a
      // navigation.
      name: 'strip-share-tracking-params',
      init() {
        const clean = (text) =>
          text.replace(/https:\/\/(?:x|twitter)\.com\/[^\s?#]*\?[^\s#]*/g, (link) => {
            try {
              const u = new URL(link);
              if (!/^\d+$/.test(u.searchParams.get('s') ?? '')) return link;
              // s: client and share method (20 = web, 46 = iPhone, 19 = Android).
              u.searchParams.delete('s');
              // t: opaque token tied to the sharing account, so X can attribute
              // clicks to whoever shared the link.
              u.searchParams.delete('t');
              // a: per-share token, added October 2026, that ties each click to
              // the session and moment the link was generated.
              u.searchParams.delete('a');
              return u.href;
            } catch {
              return link;
            }
          });

        const here = clean(location.href);
        if (here !== location.href) history.replaceState(history.state, '', here);

        const nav = pageWindow.navigator;
        const clip = nav.clipboard;
        if (clip?.writeText) {
          const writeText = clip.writeText;
          clip.writeText = toPage(function (text) {
            return Reflect.apply(writeText, this, [typeof text === 'string' ? clean(text) : text]);
          });
        }

        if (nav.share) {
          const share = nav.share;
          nav.share = toPage(function (data) {
            const src = pageObject(data);
            if (src && typeof src === 'object') {
              const copy = { ...src };
              for (const k of ['url', 'text']) if (typeof copy[k] === 'string') copy[k] = clean(copy[k]);
              data = toPageObject(copy);
            }
            return Reflect.apply(share, this, [data]);
          });
        }

        // Fallback path: execCommand('copy') on a selected hidden textarea.
        addEventListener(
          'copy',
          (e) => {
            const el = document.activeElement;
            const text =
              el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') && el.selectionStart != null
                ? el.value.slice(el.selectionStart, el.selectionEnd)
                : String(getSelection() ?? '');
            const cleaned = clean(text);
            if (cleaned === text || !e.clipboardData) return;
            e.clipboardData.setData('text/plain', cleaned);
            e.preventDefault();
          },
          true,
        );
      },
    },
    {
      // Make Photos the default media filter: bare /<user>/media means Photos.
      // x.com's dropdown selects Videos by navigating to that same bare URL
      // from the media page itself, so that case gets ?filter=video instead.
      name: 'profile-media-defaults-to-photos',
      init() {
        const NOT_USERS = new Set(['i', 'settings', 'compose', 'search', 'explore', 'home', 'notifications', 'messages']);
        const mediaUser = (url) => {
          const m = url.pathname.match(/^\/([^/]+)\/media\/?$/);
          return m && !NOT_USERS.has(m[1]) ? m[1] : null;
        };

        // Page loads: rewrite before x.com's router reads the URL.
        const loaded = !location.search && mediaUser(location);
        if (loaded) history.replaceState(history.state, '', `/${loaded}/media?filter=photo${location.hash}`);

        // In-app navigation. The router has already decided to render the
        // bare URL (Videos), so after switching to Photos, fire popstate to
        // make it re-read the address bar.
        const pageHistory = pageWindow.history;
        for (const method of ['pushState', 'replaceState']) {
          const original = pageHistory[method];
          pageHistory[method] = toPage(function (state, title, url) {
            let resync = false;
            if (url != null) {
              try {
                const u = new URL(String(url), location.href);
                const user = u.origin === location.origin && !u.search && mediaUser(u);
                if (user) {
                  const choosingVideos = mediaUser(location)?.toLowerCase() === user.toLowerCase();
                  url = `/${user}/media?filter=${choosingVideos ? 'video' : 'photo'}${u.hash}`;
                  resync = !choosingVideos;
                }
              } catch {}
            }
            const result = Reflect.apply(original, this, [state, title, url]);
            if (resync) setTimeout(firePopstate);
            return result;
          });
        }
      },
    },
    {
      // Swiping in the media viewer opened from a profile's Media tab moves
      // through that tab's items, not just the photos of one post. The viewer
      // replaces the grid (in the narrow layout), so the grid's order is
      // recorded while it's on screen. Each step replaces the history entry,
      // so closing the viewer still returns to the grid. Within a multi-photo
      // post x.com's own carousel handles the swipe; past its first or last
      // photo, the photo follows the finger and slides out, and the next
      // item slides in, like the carousel's own transition.
      name: 'swipe-through-profile-media',
      init() {
        // Each post's photo and video count, its last one's link, and its
        // media at full size (for save-media), from any GraphQL response that
        // includes the post: timelines, the grid's pages, and the post's
        // details when the viewer opens it.
        const pathOf = (url) => url?.replace(/^https?:\/\/[^/]+/, '');
        graphqlListeners.push((op, json) => {
          const visit = (node, depth) => {
            if (!node || typeof node !== 'object' || depth > 40) return;
            const media = node.legacy?.extended_entities?.media;
            if (typeof node.rest_id === 'string' && Array.isArray(media)) {
              postMediaCounts.set(node.rest_id, media.length);
              const last = pathOf(media.at(-1)?.expanded_url);
              if (last) postLastMedia.set(node.rest_id, last);
              const author =
                node.core?.user_results?.result?.core?.screen_name ??
                node.core?.user_results?.result?.legacy?.screen_name ??
                pathOf(media[0]?.expanded_url)?.split('/')[1];
              postMedia.set(node.rest_id, { author, ...postText(node), items: media.map(fullSizeMedia) });
            }
            for (const value of Object.values(node)) visit(value, depth + 1);
          };
          visit(json, 0);
        });

        // The grid's items, in order, from the timeline pages x.com loads for
        // it: one per post, linking to its first photo or video. (The grid
        // itself only renders tiles near the screen, so reading it leaves
        // gaps; it only fills in pages this script missed, below.) A first
        // page clears the cache and starts the list over.
        // A page with no items or no Bottom cursor is the end of the media
        // (x.com stops asking after either), which marks the list complete.
        // Such a page may hold no items to name its account, so it goes to
        // the list this timeline last added to (x.com pages through one grid
        // at a time).
        const TIMELINES = { UserPhotoTimeline: 'photo', UserVideoTimeline: 'video' };
        const lastListFor = {};
        graphqlListeners.push((op, json) => {
          if (!TIMELINES[op]) return;
          const instructions = json?.data?.user?.result?.timeline?.timeline?.instructions ?? [];
          const items = instructions.flatMap((i) => [
            ...(i.entries ?? []).flatMap((e) => e.content?.items ?? []),
            ...(i.moduleItems ?? []),
          ]);
          const hrefs = items.flatMap((it) => {
            const r = it.item?.itemContent?.tweet_results?.result;
            const path = pathOf((r?.tweet ?? r)?.legacy?.extended_entities?.media?.[0]?.expanded_url);
            return path && /^\/[^/]+\/status\/\d+\/(?:photo|video)\/\d+$/.test(path) ? [path] : [];
          });
          const list = hrefs.length ? mediaList(hrefs[0].split('/')[1], TIMELINES[op]) : lastListFor[op];
          if (!list) return;
          lastListFor[op] = list;
          if (instructions.some((i) => i.type === 'TimelineClearCache')) {
            list.length = 0;
            completeLists.delete(list);
          }
          for (const href of hrefs) if (!list.includes(href)) list.push(href);
          const more = instructions.some((i) => (i.entries ?? []).some((e) => e.content?.cursorType === 'Bottom'));
          if (!more || !items.length) completeLists.add(list);
        });

        const VIEWER = /^\/[^/]+\/status\/(\d+)\/(?:photo|video)\/(\d+)$/;
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

        // Matches x.com's carousel between photos of one post, measured: an
        // exponential settle, 1 - e^(-t/τ), with τ ≈ 95ms in the wide
        // layout's modal and 140ms in the narrow layout. (Its animation runs
        // in x.com's own code, and its carousel only holds the current post,
        // so it can't be reused.) The next post's photo only exists once it's
        // opened, so the shown one leaves quickly, at the carousel's opening
        // speed, and the new one comes in on the settle, over 5τ.
        const EASE = CSS.supports('transition-timing-function', 'linear(0, 1)')
          ? `linear(${Array.from({ length: 21 }, (_, i) => ((1 - Math.exp(-i / 4)) / (1 - Math.exp(-5))).toFixed(3)).join(', ')})`
          : 'cubic-bezier(0.15, 0.75, 0.35, 1)';
        // With reduced motion asked for, x.com's carousel switches photos
        // instantly, and so does this.
        const narrow = () =>
          !!document.querySelector('[data-testid="BottomBar"] a[href="/home"]') || !!document.querySelector(XBAR)?.getClientRects().length;
        const timing = () =>
          matchMedia('(prefers-reduced-motion: reduce)').matches
            ? { out: 0, in: 0, back: 0 }
            : narrow()
              ? { out: 120, in: 700, back: 450 }
              : { out: 90, in: 480, back: 320 };

        // The element to move: the on-screen slide's wrapper around x.com's
        // swipe-to-dismiss layer, so vertical dismissal keeps its own
        // transform. A carousel renders only the slides next to the shown
        // one, so it's found by position, not by index. Ignores a shift this
        // script applied (taShift), since x.com may reuse a slid-out element
        // for the next post.
        // In the rewritten x.com, the viewer's pager holds the shown slide.
        const shownSlide = () =>
          [
            ...[...document.querySelectorAll('[data-testid="swipe-to-dismiss"]')].map((s) => s.parentElement),
            ...document.querySelectorAll('[role="dialog"] [style*="--pager-drag-offset"] > *'),
          ]
            .find((el) => {
              const left = el.getBoundingClientRect().left - Number(el.dataset.taShift ?? 0);
              return Math.abs(left) < innerWidth / 2;
            });

        // Where a swipe in this direction goes, or null when x.com's carousel
        // still has a photo that way, or the list has nothing that way.
        const stepFor = (forward) => {
          const path = location.pathname;
          const [, id, index] = path.match(VIEWER) ?? [];
          if (!id || loading) return null;
          const n = Number(index);
          // Not known yet (its details still loading): a carousel may have
          // more photos, so leave forward swipes to it until it is.
          const count =
            postMediaCounts.get(id) ?? (document.querySelector('[aria-roledescription="carousel"]') ? Infinity : 1);
          if (forward ? n < count : n > 1) return null;
          const items = profileMedia.hrefs;
          // The post's first or last item, so a multi-photo post is crossed
          // in one step.
          const at = forward
            ? items.findLastIndex((h) => h.match(VIEWER)?.[1] === id)
            : items.findIndex((h) => h.match(VIEWER)?.[1] === id);
          if (at < 0) return null;
          let next = items[at + (forward ? 1 : -1)];
          // Back into a multi-photo post lands on its last photo, as its own
          // carousel would.
          if (next && !forward) next = postLastMedia.get(next.match(VIEWER)?.[1]) ?? next;
          // Past the last loaded item, load more of the grid first, unless
          // it's the Media tab's last item.
          if (!next && !(forward && at === items.length - 1 && !completeLists.has(items))) return null;
          const slide = shownSlide();
          return slide && { path, at, next, forward, slide };
        };

        // Moves el x pixels sideways (0 clears), over ms with the given
        // easing. x.com's carousel moves a photo by its pane's width.
        const place = (el, px, ms = 0, easing = EASE) => {
          el.style.transition = ms ? `transform ${ms}ms ${easing}` : 'none';
          el.style.transform = px ? `translateX(${px}px)` : '';
          if (px) el.dataset.taShift = String(px);
          else delete el.dataset.taShift;
        };
        const paneWidth = (el) => el.getBoundingClientRect().width || innerWidth;

        let drag = null;
        addEventListener('touchstart', (e) => {
          drag =
            e.touches.length === 1 && VIEWER.test(location.pathname) && (visualViewport?.scale ?? 1) <= 1
              ? { x: e.touches[0].clientX, y: e.touches[0].clientY, t: e.timeStamp, step: undefined }
              : null;
        }, { passive: true, capture: true });

        addEventListener('touchmove', (e) => {
          if (!drag) return;
          if (e.touches.length > 1) {
            // Pinch zoom.
            if (drag.step) place(drag.step.slide, 0, timing().back);
            drag = null;
            return;
          }
          const dx = e.touches[0].clientX - drag.x;
          const dy = e.touches[0].clientY - drag.y;
          if (drag.step === undefined) {
            // Decide once whether this is a horizontal swipe that's ours.
            if (Math.abs(dx) > 10 && Math.abs(dx) > 1.5 * Math.abs(dy)) drag.step = stepFor(dx < 0);
            else if (Math.abs(dy) > 10) drag.step = null;
          }
          // Follow the finger, but not back past the start.
          if (drag.step) place(drag.step.slide, drag.step.forward ? Math.min(dx, 0) : Math.max(dx, 0));
        }, { passive: true, capture: true });

        addEventListener('touchend', (e) => {
          const step = drag?.step;
          if (!step) {
            drag = null;
            return;
          }
          const dx = e.changedTouches[0].clientX - drag.x;
          const fast = Math.abs(dx) / Math.max(e.timeStamp - drag.t, 1) > 0.4;
          drag = null;
          if ((step.forward ? dx > -60 : dx < 60) && !(fast && Math.abs(dx) > 20)) {
            place(step.slide, 0, timing().back); // not far enough: back into place
            return;
          }
          advance(step);
        }, { passive: true, capture: true });

        addEventListener('touchcancel', () => {
          if (drag?.step) place(drag.step.slide, 0, timing().back);
          drag = null;
        }, { passive: true, capture: true });

        // Keeps x.com's history state, which in the wide layout records the
        // page behind the viewer's modal, so closing it still returns there.
        // The rewritten x.com shows the viewer as a route masked over the
        // grid: its real location is the grid's, with the item in an @modal
        // parameter, kept in the history state. Stepping rewrites both and
        // tells x.com's router. Its last viewer state is kept, to reopen the
        // viewer after a trip to the grid.
        let xViewerState = null;
        const xGo = (href) => {
          const router = findXRouter(document.querySelector('[role="dialog"]') ?? document.body.firstElementChild);
          if (!router) return false;
          if (history.state?.__tempLocation?.search?.includes('%40modal=')) xViewerState = JSON.parse(JSON.stringify(history.state));
          const [, id] = href.match(VIEWER) ?? [];
          let path = href;
          let state = {};
          if (id) {
            if (!xViewerState) return false;
            state = JSON.parse(JSON.stringify(xViewerState));
            const temp = state.__tempLocation;
            const params = new URLSearchParams(temp.search);
            params.set('@modal', href);
            temp.search = temp.searchStr = `?${params}`;
            temp.href = temp.pathname + temp.search;
            const filter = params.get('filter');
            temp.publicHref = path = filter ? `${href}?filter=${filter}` : href;
            for (const s of [state, temp.state ?? {}]) {
              delete s.mediaViewerPreview;
              s.mediaViewerRevealedRestId = id;
            }
          }
          Reflect.apply(pageObject(router.history).replace, pageObject(router.history), [path, toPageObject(state)]);
          return true;
        };
        const go = (href, state = history.state) => {
          if (VIEWER.test(location.pathname) && document.querySelector('[data-slot="xds-modal-surface"]') && xGo(href)) return;
          if (xViewerState && xGo(href)) return;
          history.replaceState(state, '', href);
          firePopstate();
        };

        // Slide out, open the next item (loading more first if needed), and
        // slide its photo in from the other side once it renders.
        const advance = async ({ path, at, next, forward, slide }) => {
          profileMedia.busy = true;
          const ms = timing();
          const width = paneWidth(slide);
          try {
            // Without motion, the shown photo stays until the next replaces it.
            if (ms.out) {
              place(slide, forward ? -width : width, ms.out, 'linear');
              await wait(ms.out);
            }
            // The viewer's history state, kept through a trip to the grid.
            const viewerState = history.state;
            const target = next ?? (await loadMore(path, at));
            const media = (el) => {
              const m = el?.querySelector('img, video');
              return m && (m.currentSrc || m.src || m.poster);
            };
            const outgoing = media(slide);
            go(target, viewerState);
            let incoming;
            for (let waited = 0; waited < 2000; waited += 50) {
              // The new post's slide, once rendered: another element, or the
              // same one (reused) showing other media.
              const shown = location.pathname === target && shownSlide();
              if (shown && (shown !== slide || media(shown) !== outgoing)) incoming = shown;
              if (incoming) break;
              await wait(50);
            }
            // x.com may reuse the slid-out element for the new item.
            if (incoming !== slide) place(slide, 0);
            document.getElementById('ta-media-loading')?.remove();
            if (!incoming || !ms.in) return;
            // From the side it would come from (or, back where it started,
            // the side it left by).
            const from = (target === path) === forward ? -1 : 1;
            place(incoming, from * paneWidth(incoming));
            incoming.getBoundingClientRect(); // start from there
            place(incoming, 0, ms.in);
            await wait(ms.in);
            incoming.style.transition = '';
          } finally {
            profileMedia.busy = false;
            this.updateStepButtons?.();
          }
        };

        // The narrow layout unmounts the grid behind the viewer, so briefly
        // return to it under a cover, scroll it to the bottom until x.com
        // loads more items, and return the next one. If nothing more loads
        // (the end of the media), return where the swipe started.
        let loading = false;
        const loadMore = async (from, at) => {
          loading = true;
          const cover = document.createElement('div');
          cover.id = 'ta-media-loading';
          cover.textContent = '…';
          document.body.append(cover);
          const list = profileMedia.hrefs;
          const known = list.length;
          try {
            go(profileMedia.key, {});
            await wait(100);
            // Like someone scrolling: stop just short of the bottom, then
            // creep down until x.com fetches one more page. Jumping straight
            // to the bottom leaves blank space that makes it fetch page after
            // page. Opening the next item then unmounts the grid, which stops
            // any further fetching.
            scrollTo(0, document.documentElement.scrollHeight - 2 * innerHeight);
            for (let waited = 0; waited < 8000 && list.length === known && !completeLists.has(list); waited += 300) {
              await wait(300);
              if (list.length === known) scrollBy(0, innerHeight / 2);
            }
            // Nothing more after waiting: treat it as the end, so the next
            // step stops here instead of trying again.
            if (list.length === known) completeLists.add(list);
            return list[at + 1] ?? from;
          } finally {
            // The cover comes off when the next item slides in (advance).
            loading = false;
          }
        };

        // Keyboards and mice (the wide layout): the arrow keys, and arrow
        // buttons like the carousel's own, step past a post's first or last
        // photo the same way. Inside a post, x.com's own keys and buttons
        // still move between its photos.
        addEventListener('keydown', (e) => {
          if ((e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
          if (!VIEWER.test(location.pathname) || profileMedia.busy) return;
          if (e.target instanceof Element && e.target.closest('input, textarea, [contenteditable="true"]')) return;
          const step = stepFor(e.key === 'ArrowRight');
          if (!step) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          advance(step);
        }, true);

        const ARROW = 'M12.957 4.54L20.414 12l-7.457 7.46-1.414-1.42L16.586 13H3v-2h13.586l-5.043-5.04 1.414-1.42z';
        const buttons = [true, false].map((forward) => {
          const b = document.createElement('div');
          b.className = `ta-media-step ${forward ? 'ta-next' : 'ta-prev'}`;
          b.setAttribute('role', 'button');
          b.setAttribute('aria-label', forward ? 'Next post' : 'Previous post');
          b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ARROW}"></path></svg>`;
          b.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            const step = !profileMedia.busy && stepFor(forward);
            if (step) advance(step);
          });
          return { forward, b };
        });
        // Placed over the shown photo, where the carousel's own buttons go;
        // only at its edges, so they never sit on top of x.com's.
        this.updateStepButtons = () => {
          const slide = VIEWER.test(location.pathname) && !profileMedia.busy && shownSlide();
          for (const { forward, b } of buttons) {
            const show = slide && matchMedia('(hover: hover)').matches && stepFor(forward);
            if (!show) {
              b.remove();
              continue;
            }
            const r = slide.getBoundingClientRect();
            b.style.top = `${r.top + r.height / 2 - 17}px`;
            b.style.left = forward ? `${r.right - 12 - 34}px` : `${r.left + 12}px`;
            if (!b.isConnected) document.body.append(b);
          }
        };
      },
      css: `
        #ta-media-loading {
          position: fixed;
          inset: 0;
          z-index: 2147483647;
          display: flex;
          align-items: center;
          justify-content: center;
          background: #000;
          color: rgb(113 118 123);
          font: 24px/1 -apple-system, system-ui, sans-serif;
        }
        .ta-media-step {
          position: fixed;
          z-index: 2147483646;
          width: 34px;
          height: 34px;
          border-radius: 50%;
          display: flex;
          align-items: center;
          justify-content: center;
          cursor: pointer;
          background: rgb(15 20 25 / 0.75);
          backdrop-filter: blur(4px);
        }
        .ta-media-step:hover {
          background: rgb(39 44 48 / 0.75);
        }
        .ta-media-step svg {
          width: 20px;
          height: 20px;
          fill: #fff;
        }
        .ta-media-step.ta-prev svg {
          transform: scaleX(-1);
        }`,
      run() {
        this.updateStepButtons?.();
        const m = location.pathname.match(/^\/([^/]+)\/media$/);
        if (!m) return;
        profileMedia.key = location.pathname + location.search;
        const list = (profileMedia.hrefs = mediaList(m[1], new URLSearchParams(location.search).get('filter')));
        // Pages x.com loaded before this script was injected (possible in
        // Firefox's content mode) never reach the listener above. Fill them
        // in from the tiles on screen, in their order: before the first
        // known tile, after the known tile above them, or at the end when no
        // tile on screen is known.
        const filter = new URLSearchParams(location.search).get('filter') === 'video' ? 'video' : 'photo';
        // The rewritten x.com renders the tab's first page on its server, so
        // its items come from its Relay store, in post order (newest first).
        const grid = document.querySelector('main a[href*="/status/"], [data-testid="primaryColumn"] a[href*="/status/"]');
        if (grid && !grid.closest('[data-testid="primaryColumn"]')) {
          scanRelayPosts(grid);
          const handle = m[1].toLowerCase();
          let added = false;
          for (const entry of postMedia.values()) {
            if (entry.author?.toLowerCase() !== handle || !entry.kinds?.has(filter) || !entry.first || list.includes(entry.first)) continue;
            list.push(entry.first);
            added = true;
          }
          const idOf = (href) => BigInt(href.match(/\/status\/(\d+)/)?.[1] ?? 0);
          if (added) list.sort((a, b) => (idOf(b) > idOf(a) ? 1 : idOf(b) < idOf(a) ? -1 : 0));
        }
        const onScreen = [...document.querySelectorAll('[data-testid="primaryColumn"] a[href*="/status/"], main a[href*="/status/"]')]
          .filter((a) => !a.closest('article'))
          .map((a) => a.getAttribute('href'))
          .filter((href) => /\/status\/\d+\/(?:photo|video)\/\d+$/.test(href));
        if (onScreen.every((href) => list.includes(href))) return;
        const firstKnown = onScreen.findIndex((href) => list.includes(href));
        let after = firstKnown < 0 ? list.length - 1 : list.indexOf(onScreen[firstKnown]) - 1;
        for (const href of onScreen) {
          const i = list.indexOf(href);
          if (i >= 0) after = i;
          else list.splice(++after, 0, href);
        }
      },
    },
    {
      // A thin line along the top of the media viewer's action bar (reply,
      // repost, like…), when opened from a profile's Media tab, showing how
      // far back in the profile's history the shown post is: from the newest
      // post in the tab (empty) to the day they joined (full). With it, the
      // item's place in the tab out of the profile's posts with media (photos
      // and videos together, so on one filter it stops short): below the bar
      // where there's a home indicator strip, otherwise above the line. Both
      // read from the profile x.com loads. Kept in the action bar so it never
      // covers the photo.
      name: 'media-viewer-progress',
      init() {
        graphqlListeners.push((op, json) => {
          if (op !== 'UserByScreenName') return;
          const user = json?.data?.user?.result;
          const handle = user?.core?.screen_name;
          if (!handle) return;
          profiles.set(handle.toLowerCase(), {
            mediaTweets: user.tweet_counts?.media_tweets,
            joined: Date.parse(user.core.created_at),
          });
        });
      },
      run() {
        const id = location.pathname.match(/^\/([^/]+)\/status\/(\d+)\/(?:photo|video)\/\d+$/)?.[2];
        const items = profileMedia.hrefs;
        const at = id ? items.findIndex((h) => h.includes(`/status/${id}/`)) : -1;
        if (at >= 0 && !profiles.has(profileMedia.key.split('/')[1]?.toLowerCase())) scanRelayPosts(document.querySelector('[role="dialog"]'));
        const profile = profiles.get(profileMedia.key.split('/')[1]?.toLowerCase());
        if (at < 0 || !profile || Number.isNaN(profile.joined)) {
          // Kept through a swipe, which passes through moments without a
          // viewer (loading more briefly shows the grid); otherwise removed
          // after a moment, so a stray in-between render can't flicker it.
          if (this.bar?.isConnected && !profileMedia.busy && !this.removal) {
            this.removal = setTimeout(() => {
              this.removal = null;
              if (!profileMedia.busy) this.bar?.remove();
            }, 600);
          }
          return;
        }
        clearTimeout(this.removal);
        this.removal = null;

        // The viewer's action bar: the bottom group holding Reply, widened
        // to the row around it that spans the photo's pane (the whole screen
        // in the narrow layout; the photo side of the wide layout's modal).
        const group = [...document.querySelectorAll('[role="group"]')].find(
          (g) =>
            g.querySelector('[data-testid="reply"], [data-engagement-action="reply"]') &&
            !g.closest('article') &&
            g.getBoundingClientRect().top > innerHeight / 2,
        );
        const pane =
          document.querySelector('[data-testid="swipe-to-dismiss"]')?.parentElement ??
          document.querySelector('[role="dialog"] [style*="--pager-drag-offset"]');
        const paneWidth = Math.min(pane?.getBoundingClientRect().width || innerWidth, innerWidth);
        let host = group;
        while (host && host.getBoundingClientRect().width < paneWidth - 1) host = host.parentElement;
        if (!host) return;

        // One element for the viewer's whole life, moved into whichever
        // action bar x.com renders, so it never restarts or blinks.
        const fresh = !this.bar;
        if (fresh) {
          this.bar = document.createElement('div');
          this.bar.id = 'ta-media-progress';
          this.bar.setAttribute('aria-hidden', 'true');
          this.bar.innerHTML = '<div class="ta-fill"></div><div class="ta-count"></div>';
          // The count goes in the home indicator strip below the bar when
          // there is one (12px or more), otherwise just above the line.
          const probe = document.createElement('div');
          probe.style.cssText = 'position:fixed;visibility:hidden;height:env(safe-area-inset-bottom)';
          document.body.append(probe);
          this.bar.classList.toggle('ta-count-below', probe.getBoundingClientRect().height >= 12);
          probe.remove();
        }
        const bar = this.bar;
        if (bar.parentElement !== host) {
          host.append(bar);
          const below = group.getBoundingClientRect().bottom - host.getBoundingClientRect().top + 6;
          bar.style.setProperty('--ta-below-icons', `${below}px`);
        }
        const newest = postTime(items[0].match(/\/status\/(\d+)\//)[1]);
        const span = newest - profile.joined;
        const back = span > 0 ? (newest - postTime(id)) / span : 0;
        const fill = bar.querySelector('.ta-fill');
        const width = `${Math.min(Math.max(back, 0), 1) * 100}%`;
        if (fill.style.width !== width) {
          // A new line starts at its place instead of growing from nothing.
          if (fresh) fill.style.transition = 'none';
          fill.style.width = width;
          if (fresh) {
            fill.getBoundingClientRect();
            fill.style.transition = '';
          }
        }
        // Posts are counted, so a multi-photo post adds which of its photos.
        const index = location.pathname.match(/\/(\d+)$/)[1];
        const photos = postMediaCounts.get(id) ?? 1;
        const count = bar.querySelector('.ta-count');
        const text = `${(at + 1).toLocaleString()}${photos > 1 ? ` (${index}/${photos})` : ''} / ${
          profile.mediaTweets?.toLocaleString() ?? '?'
        }`;
        if (count.textContent !== text) count.textContent = text;
      },
      css: `
        #ta-media-progress {
          position: absolute;
          top: 0;
          left: 0;
          right: 0;
          height: 2px;
          pointer-events: none;
          background: rgb(255 255 255 / 0.15);
        }
        #ta-media-progress .ta-fill {
          height: 100%;
          background: rgb(29 155 240);
          transition: width 220ms ease-out;
        }
        #ta-media-progress .ta-count {
          position: absolute;
          bottom: 4px;
          left: 50%;
          transform: translateX(-50%);
          color: rgb(255 255 255 / 0.55);
          font: 10px/1 -apple-system, system-ui, sans-serif;
          white-space: nowrap;
        }
        #ta-media-progress.ta-count-below .ta-count {
          bottom: auto;
          top: var(--ta-below-icons);
        }`,
    },
    {
      // In an iOS home screen web app, WebKit blurs the page under the status
      // bar unless a fixed or sticky element at least 90% of the viewport
      // wide is at the top centre, in which case it paints that element's
      // colour behind the status bar instead. x.com's narrow layout has such
      // a top bar; its wide layout's widest top element is the main column's
      // header, which is too narrow. So add a full-width strip in the page's
      // background colour, declared but not painted (background-clip: text),
      // that taps pass through. (Rules, with WebKit source links:
      // https://github.com/rexdotsh/ios-pwa-top-blur.) On iPad WebKit keeps a
      // hard edge regardless, but the strip makes it the page's colour.
      name: 'web-app-top-edge',
      run() {
        const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
        const narrow =
          !!document.querySelector('[data-testid="BottomBar"] a[href="/home"]') ||
          !!document.querySelector(XBAR)?.getClientRects().length;
        let strip = document.getElementById('ta-top-edge');
        if (!standalone || narrow) {
          strip?.remove();
          return;
        }
        if (!strip) {
          strip = document.createElement('div');
          strip.id = 'ta-top-edge';
          strip.setAttribute('aria-hidden', 'true');
          document.body.append(strip);
        }
        let color = getComputedStyle(document.body).backgroundColor;
        // The rewritten x.com paints its background on <html>.
        if (/rgba\(.*, 0\)$|transparent/.test(color)) color = getComputedStyle(document.documentElement).backgroundColor;
        if (strip.style.backgroundColor !== color) strip.style.backgroundColor = color;
      },
      css: `
        #ta-top-edge {
          position: fixed;
          top: 0;
          left: 0;
          right: 0;
          height: 11px;
          z-index: 2147483647;
          pointer-events: none;
          -webkit-background-clip: text;
          background-clip: text;
        }`,
    },
    {
      // Space a post's and the media viewer's action bar buttons evenly. x.com
      // stretches Reply, Repost, Like and Views and packs the rest (Bookmark,
      // Share, and Save from save-media) at the end.
      name: 'even-action-bars',
      css: `
        [role="group"]:has(> * [data-testid="reply"]):not(:has([role="group"])) {
          justify-content: space-between !important;
        }
        [role="group"]:has(> * [data-testid="reply"]):not(:has([role="group"])) > * {
          flex: 0 0 auto !important;
          margin-left: 0 !important;
          margin-right: 0 !important;
        }
        /* The rewritten x.com's post bars, whose trailing buttons (Bookmark,
           Share, Save) share one wrapper, which joins the row. */
        [role="group"]:has(> [data-engagement-action="reply"]) {
          justify-content: space-between !important;
        }
        [role="group"]:has(> [data-engagement-action="reply"]) > * {
          flex: 0 0 auto !important;
        }
        [role="group"]:has(> [data-engagement-action="reply"]) > :not([data-engagement-action]),
        [role="group"]:has(> [data-engagement-action="reply"]) > :not([data-engagement-action]) > div {
          display: contents !important;
        }`,
    },
    {
      // Expands long posts ("Show more") and collapsed reply threads ("Show
      // replies") in place, as if clicked. "Show probable spam" stays
      // collapsed: it lacks the three-dot thread line "Show replies" has.
      name: 'auto-expand',
      run() {
        const buttons = document.querySelectorAll(
          [
            // The rewritten x.com's "Show more": the only text-only button
            // carrying a lang attribute.
            'button[type="button"][lang]:not(:has(*))',
            'button[data-testid="tweet-text-show-more-link"]',
            'button[data-navigation-stop]:has(span.size-0\\.5 + span.size-0\\.5 + span.size-0\\.5)',
          ]
            .map((s) => `${s}:not([data-ta-expanded])`)
            .join(', '),
        );
        for (const button of buttons) {
          button.setAttribute('data-ta-expanded', '');
          button.click();
        }
      },
    },
    {
      // A Save button before Share in the action bar of posts with photos or
      // videos, and in the media viewer's: saves them at full size (photos
      // at their original size, videos and GIFs as their best MP4). A post's
      // button saves all its media; the viewer's saves the one shown. On
      // touch devices it opens the share sheet (so iOS offers Save to
      // Photos); otherwise it downloads the files.
      name: 'save-media',
      init() {
        const DOWNLOAD_PATH = 'M11 3h2v10.586l3.793-3.793 1.414 1.414L12 17.414l-6.207-6.207 1.414-1.414L11 13.586V3zM4 19h16v2H4v-2z';
        const CHECK_PATH = 'M9.64 18.952l-5.55-4.861 1.317-1.504 3.951 3.459 8.459-10.948L19.4 6.32 9.64 18.952z';
        const VIEWER = /^\/[^/]+\/status\/(\d+)\/(?:photo|video)\/(\d+)$/;
        const origOf = (img) => {
          const m = img?.src.match(/^(https:\/\/pbs\.twimg\.com\/media\/[^?]+)\?.*format=(\w+)/);
          return m && { url: `${m[1]}?format=${m[2]}&name=orig`, ext: m[2] };
        };

        // A post's account and ID, from its timestamp's link
        // (/account/status/id).
        const permalinkOf = (article) =>
          (
            [...article.querySelectorAll('a[href*="/status/"]')].find((a) => a.querySelector('time')) ??
            // The rewritten x.com's timestamp link, which has a tooltip.
            [...article.querySelectorAll('a[data-base-ui-tooltip-trigger][href*="/status/"]')].find((a) =>
              /^\/[^/]+\/status\/\d+$/.test(a.getAttribute('href')),
            )
          )
            ?.getAttribute('href')
            .match(/^\/([^/]+)\/status\/(\d+)/);
        const postIdOf = (article) => permalinkOf(article)?.[2];

        // What a button saves: from x.com's data when it has been seen, or
        // else the post's photos on the page (videos need the data).
        const itemsFor = (button) => {
          const viewer = button.closest('[data-ta-save-scope="viewer"]');
          const article = button.closest('article');
          const [, viewerId, index] = location.pathname.match(VIEWER) ?? [];
          const id = viewer ? viewerId : article && postIdOf(article);
          if (!id) return null;
          const known = postMedia.get(id) ?? relayPostMedia(id, article ?? button);
          let items;
          if (viewer) {
            // The shown photo or video; the photo on screen if x.com's data
            // hasn't arrived yet.
            const shown = [
              ...document.querySelectorAll(
                '[data-testid="swipe-to-dismiss"] img[src*="pbs.twimg.com/media/"], [role="dialog"] [role="listitem"]:not([inert]) img[src*="pbs.twimg.com/media/"]',
              ),
            ].find(
              (img) => Math.abs(img.getBoundingClientRect().left + img.getBoundingClientRect().width / 2 - innerWidth / 2) < innerWidth / 2,
            );
            items = [known?.items[Number(index) - 1] ?? origOf(shown)].filter(Boolean);
          } else {
            items = known?.items.filter(Boolean) ?? [];
            if (!items.length) {
              items = [...article.querySelectorAll('[data-testid="tweetPhoto"] img, img[src^="https://pbs.twimg.com/media/"]')]
                .map(origOf)
                .filter(Boolean);
            }
          }
          // The viewer's URL starts with the post's account; a post in a
          // timeline names it in its own link.
          const author = known?.author ?? (viewer ? location.pathname.split('/')[1] : permalinkOf(article)?.[1]);
          const shownText = article?.querySelector('[data-testid="tweetText"], div[dir="auto"][lang]')?.innerText.trim() ?? '';
          const text = known?.text ?? shownText;
          const hashtags = known?.hashtags ?? [...shownText.matchAll(/#([\p{L}\p{N}_]+)/gu)].map((m) => m[1]);
          return items.length ? { id, author, text, hashtags, items } : null;
        };

        // Original photos are sometimes only available as PNG, or capped at
        // 4096px; try those in turn.
        // Fetches one item and stamps it with the post's details: in its own
        // metadata (what photo apps date and caption it by), and its time as
        // the File's lastModified (which some save targets keep).
        const fetchFile = async ({ url, ext }, name, meta) => {
          const { posted } = meta;
          const tries = ext === 'mp4' ? [url] : [url, url.replace(/format=\w+/, 'format=png'), url.replace(/name=orig/, 'name=4096x4096')];
          for (const tryUrl of tries) {
            const res = await fetch(tryUrl, { credentials: 'omit' });
            if (!res.ok) continue;
            const bytes = new Uint8Array(await res.arrayBuffer());
            const type = res.headers.get('content-type')?.split(';')[0] || (ext === 'mp4' ? 'video/mp4' : `image/${ext}`);
            const fileExt = type.split('/')[1]?.replace('jpeg', 'jpg') ?? ext;
            const stamped =
              type === 'image/jpeg'
                ? withJpegMeta(bytes, meta)
                : type === 'image/png'
                  ? withPngMeta(bytes, meta)
                  : type === 'video/mp4'
                    ? withMp4Meta(bytes, meta)
                    : bytes;
            return new File([stamped], `${name}.${fileExt}`, { type, lastModified: posted.getTime() });
          }
          throw new Error(`couldn't fetch ${url}`);
        };

        // "YYYY:MM:DD HH:MM:SS" and "+HH:MM" in local time, as EXIF wants.
        const pad = (n) => String(n).padStart(2, '0');
        const exifDate = (d) =>
          `${d.getFullYear()}:${pad(d.getMonth() + 1)}:${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
        const exifOffset = (d) => {
          const m = -d.getTimezoneOffset();
          return `${m < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(m) / 60))}:${pad(Math.abs(m) % 60)}`;
        };

        // An EXIF TIFF block with the post's time: IFD0 DateTime; Exif
        // DateTimeOriginal, CreateDate and OffsetTimeOriginal.
        const exifTiff = (posted) => {
          const date = new TextEncoder().encode(`${exifDate(posted)}\0`); // 20 bytes
          const offset = new TextEncoder().encode(`${exifOffset(posted)}\0`); // 7 bytes
          const tiff = new DataView(new ArrayBuffer(8 + 30 + 42 + date.length + offset.length));
          const u8 = new Uint8Array(tiff.buffer);
          let o = 0;
          const u16 = (v) => (tiff.setUint16(o, v, true), (o += 2));
          const u32 = (v) => (tiff.setUint32(o, v, true), (o += 4));
          const entry = (tag, type, count, value) => (u16(tag), u16(type), u32(count), u32(value));
          const dateAt = 8 + 30 + 42;
          const offsetAt = dateAt + date.length;
          u16(0x4949), u16(42), u32(8); // little-endian TIFF, IFD0 at 8
          u16(2), entry(0x0132, 2, date.length, dateAt), entry(0x8769, 4, 1, 8 + 30), u32(0); // IFD0
          u16(3), entry(0x9003, 2, date.length, dateAt), entry(0x9004, 2, date.length, dateAt);
          entry(0x9011, 2, offset.length, offsetAt), u32(0); // Exif IFD
          u8.set(date, dateAt);
          u8.set(offset, offsetAt);
          return u8;
        };

        // An XMP packet with what Apple Photos and other apps read: the
        // title (dc:title), caption (dc:description), keywords (dc:subject),
        // the post's URL (dc:source) and the posted time.
        const xmpPacket = ({ posted, title, caption, keywords, source }) => {
          const esc = (t) =>
            t
              .replace(/[^\t\n\r -퟿-�\u{10000}-\u{10FFFF}]/gu, '')
              .replace(/&/g, '&amp;')
              .replace(/</g, '&lt;')
              .replace(/>/g, '&gt;');
          const alt = (t) => `<rdf:Alt><rdf:li xml:lang="x-default">${esc(t)}</rdf:li></rdf:Alt>`;
          const [day, time] = exifDate(posted).split(' ');
          const iso = `${day.replaceAll(':', '-')}T${time}${exifOffset(posted)}`;
          return utf8(
            '<?xpacket begin="﻿" id="W5M0MpCehiHzreSzNTczkc9d"?>' +
              '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">' +
              '<rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/">' +
              `<dc:title>${alt(title)}</dc:title>` +
              `<dc:description>${alt(caption)}</dc:description>` +
              `<dc:subject><rdf:Bag>${keywords.map((k) => `<rdf:li>${esc(k)}</rdf:li>`).join('')}</rdf:Bag></dc:subject>` +
              `<dc:source>${esc(source)}</dc:source>` +
              `<xmp:CreateDate>${iso}</xmp:CreateDate>` +
              `<photoshop:DateCreated>${iso}</photoshop:DateCreated>` +
              '</rdf:Description></rdf:RDF></x:xmpmeta><?xpacket end="w"?>',
          );
        };

        const utf8 = (t) => new TextEncoder().encode(t);
        const concat = (...parts) => {
          const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
          let o = 0;
          for (const p of parts) out.set(p, o), (o += p.length);
          return out;
        };

        // Adds EXIF and XMP APP1 segments to a JPEG that has neither (x.com
        // strips metadata), after its JFIF header if it has one.
        const withJpegMeta = (jpeg, meta) => {
          if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return jpeg;
          let at = 2;
          for (let p = 2; p + 4 < jpeg.length && jpeg[p] === 0xff; ) {
            const marker = jpeg[p + 1];
            const len = (jpeg[p + 2] << 8) | jpeg[p + 3];
            if (marker === 0xe1) return jpeg; // already has Exif/XMP
            if (marker !== 0xe0) break;
            p += 2 + len;
            at = p;
          }
          // A segment's length (2 bytes, counting itself) caps it at 64 KB.
          const app1 = (...body) => {
            const length = 2 + body.reduce((n, p) => n + p.length, 0);
            return length > 0xffff ? new Uint8Array() : concat(new Uint8Array([0xff, 0xe1, length >> 8, length & 0xff]), ...body);
          };
          return concat(
            jpeg.subarray(0, at),
            app1(utf8('Exif\0\0'), exifTiff(meta.posted)),
            app1(utf8('http://ns.adobe.com/xap/1.0/\0'), xmpPacket(meta)),
            jpeg.subarray(at),
          );
        };

        const crcTable = Array.from({ length: 256 }, (_, n) => {
          for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
          return n >>> 0;
        });
        const crc32 = (bytes) => {
          let c = 0xffffffff;
          for (const b of bytes) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
          return (c ^ 0xffffffff) >>> 0;
        };
        const pngChunk = (type, data) => {
          const typed = concat(utf8(type), data);
          const out = new Uint8Array(8 + data.length + 4);
          const view = new DataView(out.buffer);
          view.setUint32(0, data.length);
          out.set(typed, 4);
          view.setUint32(8 + data.length, crc32(typed));
          return out;
        };

        // Adds the same EXIF (an eXIf chunk) and XMP (an iTXt chunk) to a
        // PNG that has no EXIF, right after its IHDR header.
        const withPngMeta = (png, meta) => {
          if ([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].some((b, i) => png[i] !== b)) return png;
          const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
          const type = (p) => String.fromCharCode(png[p + 4], png[p + 5], png[p + 6], png[p + 7]);
          for (let p = 8; p + 8 <= png.length; p += 12 + view.getUint32(p)) {
            if (type(p) === 'eXIf') return png;
            if (type(p) === 'IDAT') break;
          }
          const afterIhdr = 8 + 12 + view.getUint32(8);
          return concat(
            png.subarray(0, afterIhdr),
            pngChunk('eXIf', exifTiff(meta.posted)),
            // Keyword, then empty compression flag, method, language and
            // translated keyword.
            pngChunk('iTXt', concat(utf8('XML:com.adobe.xmp\0\0\0\0\0'), xmpPacket(meta))),
            png.subarray(afterIhdr),
          );
        };

        // A QuickTime metadata box (moov/meta with "mdta" keys), the movie
        // equivalent of the photos' XMP that Apple Photos reads: title,
        // description (the caption) and comma-separated keywords.
        const mp4MetaBox = ({ title, caption, keywords }) => {
          const box = (type, ...body) => {
            const out = concat(new Uint8Array(8), ...body);
            new DataView(out.buffer).setUint32(0, out.length);
            out.set(utf8(type), 4);
            return out;
          };
          const u32 = (...values) => {
            const out = new Uint8Array(values.length * 4);
            values.forEach((v, i) => new DataView(out.buffer).setUint32(i * 4, v));
            return out;
          };
          const items = [
            ['com.apple.quicktime.title', title],
            ['com.apple.quicktime.description', caption],
            ['com.apple.quicktime.keywords', keywords.join(',')],
          ];
          return box(
            'meta',
            // version and flags, predefined, handler type, reserved, empty name
            box('hdlr', u32(0, 0), utf8('mdta'), u32(0, 0, 0), new Uint8Array(1)),
            box('keys', u32(0, items.length), ...items.map(([key]) => box('mdta', utf8(key)))),
            box(
              'ilst',
              // Each item is a box typed by its key's 1-based index, holding a
              // UTF-8 (type 1) value with no locale.
              ...items.map(([, value], i) => {
                const item = box('    ', box('data', u32(1, 0), utf8(value)));
                new DataView(item.buffer).setUint32(4, i + 1);
                return item;
              }),
            ),
          );
        };

        // Sets the creation and modification times (seconds since 1904, UTC)
        // of an MP4's movie, track and media headers, and adds its metadata
        // box at the end of moov (unless it has one). Chunk offsets (stco,
        // co64) past moov's end move by the box's size, for files that put
        // moov before their media data.
        const withMp4Meta = (mp4, meta) => {
          const view = new DataView(mp4.buffer, mp4.byteOffset, mp4.byteLength);
          const seconds = Math.floor(meta.posted.getTime() / 1000) + 2082844800;
          const type = (p) => String.fromCharCode(mp4[p + 4], mp4[p + 5], mp4[p + 6], mp4[p + 7]);
          let moov = null;
          let hasMeta = false;
          const chunkOffsets = [];
          const walk = (start, end, parent) => {
            for (let p = start; p + 8 <= end; ) {
              let size = view.getUint32(p);
              let header = 8;
              if (size === 1) {
                size = Number(view.getBigUint64(p + 8));
                header = 16;
              } else if (size === 0) size = end - p;
              if (size < header || p + size > end) return;
              const box = type(p);
              if (box === 'moov') moov ??= { at: p, size, header };
              if (box === 'meta' && parent === 'moov') hasMeta = true;
              if (['moov', 'trak', 'mdia', 'minf', 'stbl'].includes(box)) walk(p + header, p + size, box);
              else if (box === 'mvhd' || box === 'tkhd' || box === 'mdhd') {
                const fields = p + header + 4; // after version and flags
                if (mp4[p + header] === 1) {
                  view.setBigUint64(fields, BigInt(seconds));
                  view.setBigUint64(fields + 8, BigInt(seconds));
                } else {
                  view.setUint32(fields, seconds);
                  view.setUint32(fields + 4, seconds);
                }
              } else if (box === 'stco' || box === 'co64') {
                chunkOffsets.push({ wide: box === 'co64', at: p + header + 8, count: view.getUint32(p + header + 4) });
              }
              p += size;
            }
          };
          walk(0, mp4.length, null);
          if (!moov || hasMeta) return mp4;
          const added = mp4MetaBox(meta);
          const moovEnd = moov.at + moov.size;
          for (const { wide, at, count } of chunkOffsets) {
            for (let i = 0; i < count; i++) {
              if (wide) {
                const offset = view.getBigUint64(at + i * 8);
                if (offset >= moovEnd) view.setBigUint64(at + i * 8, offset + BigInt(added.length));
              } else {
                const offset = view.getUint32(at + i * 4);
                if (offset >= moovEnd) {
                  if (offset + added.length > 0xffffffff) return mp4;
                  view.setUint32(at + i * 4, offset + added.length);
                }
              }
            }
          }
          if (moov.header === 16) view.setBigUint64(moov.at + 8, BigInt(moov.size + added.length));
          else view.setUint32(moov.at, moov.size + added.length);
          return concat(mp4.subarray(0, moovEnd), added, mp4.subarray(moovEnd));
        };

        const setIcon = (button, path, state) => {
          button.dataset.taState = state;
          const g = button.querySelector('svg > g');
          if (g) g.innerHTML = `<path d="${path}"></path>`;
          else {
            // The rewritten x.com draws its icons from a sprite (<use>).
            const svg = button.querySelector('svg');
            svg.setAttribute('viewBox', '0 0 24 24');
            svg.innerHTML = `<path d="${path}"></path>`;
          }
        };

        // The media saved so far, by key, in every tab.
        const SAVED_KEY = 'twitter-annoyances:saved-media';
        const loadSaved = () => new Set(storage.get(SAVED_KEY)?.split(' ').filter(Boolean));
        let saved = loadSaved();
        const markSaved = (keys) => {
          saved = loadSaved();
          for (const key of keys) saved.add(key);
          storage.set(SAVED_KEY, [...saved].join(' '));
          this.paintSaved();
        };
        addEventListener('storage', (e) => {
          if (e.key !== SAVED_KEY) return;
          saved = loadSaved();
          this.paintSaved();
        });

        // The rounded box that clips a frame's photo (a post's media box),
        // if any.
        const clips = new WeakMap();
        const clipOf = (frame) => {
          if (!clips.has(frame)) {
            let el = frame;
            for (let depth = 0; el && depth < 12 && el.tagName !== 'ARTICLE'; depth++, el = el.parentElement) {
              const cs = getComputedStyle(el);
              if (cs.overflow !== 'visible' && parseFloat(cs.borderTopLeftRadius) + parseFloat(cs.borderBottomRightRadius) > 0) break;
            }
            clips.set(frame, el && el.tagName !== 'ARTICLE' ? el : null);
          }
          return clips.get(frame);
        };

        // Fits a frame to the part of the photo its clipping box shows (in
        // Firefox the photo can reach past it by a pixel or two), rounding
        // the corners it shares with that box, so the frame keeps its width
        // all round.
        const fitFrame = (frame) => {
          const box = frame.getBoundingClientRect();
          const clip = clipOf(frame);
          if (!box.width || !clip) return;
          const cs = getComputedStyle(clip);
          const r = clip.getBoundingClientRect();
          const px = (v) => parseFloat(v) || 0;
          // How far the frame reaches past the box's inside on each side
          // (top, right, bottom, left); negative when it stops short.
          const reach = [
            r.top + px(cs.borderTopWidth) - box.top,
            box.right - (r.right - px(cs.borderRightWidth)),
            box.bottom - (r.bottom - px(cs.borderBottomWidth)),
            r.left + px(cs.borderLeftWidth) - box.left,
          ];
          const meets = reach.map((d) => d > -1.5);
          const corners = [
            [cs.borderTopLeftRadius, 0, 3],
            [cs.borderTopRightRadius, 0, 1],
            [cs.borderBottomRightRadius, 2, 1],
            [cs.borderBottomLeftRadius, 2, 3],
          ];
          const radius = corners
            .map(([r, a, b]) => (meets[a] && meets[b] ? Math.max(0, px(r) - px(cs.borderTopWidth)) : 0))
            .map((r) => `${r}px`)
            .join(' ');
          const inset = reach.map((d) => `${Math.max(0, d)}px`).join(' ');
          if (frame.style.getPropertyValue('--ta-saved-radius') !== radius) frame.style.setProperty('--ta-saved-radius', radius);
          if (frame.style.getPropertyValue('--ta-saved-inset') !== inset) frame.style.setProperty('--ta-saved-inset', inset);
        };

        // Saved photos and videos get a green frame wherever x.com shows
        // them, and a Save button turns green once all it saves is saved.
        this.paintSaved = () => {
          for (const media of document.querySelectorAll('img[src*="/media/"], img[src*="video_thumb/"], video')) {
            const key = mediaKey(media.poster || media.src);
            const frame = media.parentElement;
            if (!key || !frame) continue;
            const isSaved = saved.has(key);
            if (frame.hasAttribute('data-ta-saved') !== isSaved) frame.toggleAttribute('data-ta-saved', isSaved);
            if (isSaved) fitFrame(frame);
          }
          for (const button of document.querySelectorAll('[data-testid="ta-save"]')) {
            const keys = itemsFor(button)?.items.map((item) => item.key ?? mediaKey(item.url)) ?? [];
            const allSaved = keys.length > 0 && keys.every((key) => saved.has(key));
            if (button.hasAttribute('data-ta-all-saved') !== allSaved) button.toggleAttribute('data-ta-all-saved', allSaved);
          }
        };

        // Likes the post a Save button belongs to with its bar's Like button
        // (absent when the post is already liked). Saving can outlast the
        // post's stay on the page; then its bar is found again by its ID.
        const likePost = (button, id) => {
          const bar = button.isConnected
            ? button.closest('[role="group"]')
            : [...document.querySelectorAll('[data-testid="ta-save"]')].find((b) => itemsFor(b)?.id === id)?.closest('[role="group"]');
          bar?.querySelector('[data-testid="like"], [data-engagement-action="like"] button[aria-pressed="false"]')?.click();
        };

        // Files fetched for a share that the browser refused (the tap's
        // permission ran out while fetching): the next tap shares them.
        const ready = new WeakMap();
        const share = async (button, files, onSaved) => {
          try {
            await navigator.share({ files });
            ready.delete(button);
            onSaved();
            setIcon(button, CHECK_PATH, 'done');
          } catch (err) {
            if (err.name === 'NotAllowedError') {
              ready.set(button, { files, onSaved });
              setIcon(button, DOWNLOAD_PATH, 'ready');
              return;
            }
            ready.delete(button);
            setIcon(button, DOWNLOAD_PATH, err.name === 'AbortError' ? 'idle' : 'error');
            return;
          }
          setTimeout(() => setIcon(button, DOWNLOAD_PATH, 'idle'), 1500);
        };

        const save = async (button) => {
          if (button.dataset.taState === 'busy') return;
          const pending = ready.get(button);
          if (pending) return share(button, pending.files, pending.onSaved);
          const what = itemsFor(button);
          if (!what) {
            setIcon(button, DOWNLOAD_PATH, 'error');
            return;
          }
          // Saving media for the first time likes its post; saving it again
          // leaves the post as it is.
          const keys = what.items.map((item) => item.key ?? mediaKey(item.url)).filter(Boolean);
          const firstSave = keys.some((key) => !saved.has(key));
          const onSaved = () => {
            if (firstSave) likePost(button, what.id);
            markSaved(keys);
          };
          setIcon(button, DOWNLOAD_PATH, 'busy');
          try {
            // "[twitter] account—YYYY.MM.DD—postid—mediaid", the date in
            // local time and the media ID being the file's name on x.com's
            // CDN.
            const posted = new Date(postTime(what.id));
            const date = `${posted.getFullYear()}.${pad(posted.getMonth() + 1)}.${pad(posted.getDate())}`;
            const source = `https://x.com/${what.author}/status/${what.id}`;
            const keywords = ['twitter', what.author];
            for (const tag of what.hashtags) {
              if (!keywords.some((k) => k.toLowerCase() === tag.toLowerCase())) keywords.push(tag);
            }
            const caption = what.text ? `${what.text}\n\n${source}` : source;
            // The title repeats the file name, since saving to Photos on a
            // phone renames the file.
            const fetched = await Promise.all(
              what.items.map((item) => {
                const mediaId = new URL(item.url).pathname.split('/').pop().replace(/\.\w+$/, '');
                const name = `[twitter] ${what.author}—${date}—${what.id}—${mediaId}`;
                return fetchFile(item, name, { posted, title: name, caption, keywords, source });
              }),
            );
            if (matchMedia('(pointer: coarse)').matches && navigator.canShare?.({ files: fetched })) {
              return share(button, fetched, onSaved);
            }
            for (const file of fetched) {
              const a = document.createElement('a');
              a.href = URL.createObjectURL(file);
              a.download = file.name;
              document.body.append(a);
              a.click();
              a.remove();
              setTimeout(() => URL.revokeObjectURL(a.href), 30000);
            }
            onSaved();
            setIcon(button, CHECK_PATH, 'done');
            setTimeout(() => setIcon(button, DOWNLOAD_PATH, 'idle'), 1500);
          } catch (err) {
            console.error('[twitter-annoyances] save:', err);
            setIcon(button, DOWNLOAD_PATH, 'error');
          }
        };

        // A copy of the bar's Share button, its last button (its look,
        // x.com's styling), without x.com's menu behavior. Inserted just
        // before Share's own wrapper, which some bars group with Bookmark.
        const shareItemIn = (group) => {
          // The rewritten x.com's Share button, inserted before as it is.
          const share = group?.querySelector('button[data-engagement-action="share"], [data-engagement-action="share"]:has(> button)');
          if (share) return share;
          let el = [...group.querySelectorAll('button:not([data-testid="ta-save"])')].at(-1);
          if (!el?.querySelector('svg > g')) return null;
          while (el.parentElement !== group && el.parentElement.children.length === 1) el = el.parentElement;
          return el;
        };
        // x.com renders some buttons (Bookmark) after the bar first appears,
        // placing them just before Share, so put Save back in its place.
        this.keepBeforeShare = (item) => {
          const shareItem = shareItemIn(item.closest('[role="group"]'));
          if (shareItem && item.nextElementSibling !== shareItem) shareItem.before(item);
        };
        this.addButton = (group, scope) => {
          const shareItem = shareItemIn(group);
          if (!shareItem) return;
          let item = shareItem.cloneNode(true);
          if (item.matches('button')) {
            const wrap = document.createElement('span');
            wrap.style.display = 'contents';
            wrap.append(item);
            item = wrap;
          }
          const button = item.querySelector('button');
          for (const attr of ['aria-expanded', 'aria-haspopup', 'data-engagement-action', 'data-slot', 'id', 'data-base-ui-tooltip-trigger']) {
            button.removeAttribute(attr);
          }
          item.removeAttribute('data-engagement-action');
          button.setAttribute('aria-label', 'Save media');
          button.dataset.testid = 'ta-save';
          item.dataset.taSaveScope = scope;
          setIcon(button, DOWNLOAD_PATH, 'idle');
          button.addEventListener('click', (e) => {
            e.preventDefault();
            e.stopPropagation();
            save(button);
          });
          shareItem.before(item);
        };

        // D saves, like clicking Save: the media viewer's item, else the post
        // x.com's j/k keys have focused, else a post page's own post. Not
        // as the second key of x.com's g + d and a + d shortcuts.
        let lastKey = { key: '', at: 0 };
        addEventListener('keydown', (e) => {
          const previous = lastKey;
          lastKey = { key: e.key, at: e.timeStamp };
          if (e.key !== 'd' || e.repeat || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
          if (e.target instanceof Element && e.target.closest('input, textarea, [contenteditable="true"]')) return;
          if ((previous.key === 'g' || previous.key === 'a') && e.timeStamp - previous.at < 1500) return;
          const [, viewerId] = location.pathname.match(VIEWER) ?? [];
          const postId = location.pathname.match(/^\/[^/]+\/status\/(\d+)$/)?.[1];
          const article =
            document.activeElement?.closest('article') ??
            (postId && [...document.querySelectorAll('article')].find((a) => postIdOf(a) === postId));
          const button = viewerId
            ? document.querySelector('[data-ta-save-scope="viewer"] [data-testid="ta-save"]')
            : article?.querySelector('[data-testid="ta-save"]');
          if (!button) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          save(button);
        }, true);

        // Only posts with something to save: media x.com's data describes,
        // or photos on the page. (A live broadcast shows a video player but
        // has no file.)
        this.saveable = (article) => {
          const id = postIdOf(article);
          return (
            !!postMedia.get(id)?.items.some(Boolean) ||
            !!article.querySelector('[data-testid="tweetPhoto"] img[src*="pbs.twimg.com/media/"]') ||
            (!article.matches('[data-testid="tweet"]') && !!relayPostMedia(id, article)?.items.some(Boolean))
          );
        };
      },
      run() {
        // Action bars only: a group holding Reply and no other group. (The
        // wide layout's media modal is itself a group around everything.)
        const BAR = '[role="group"]:has([data-testid="reply"], [data-engagement-action="reply"]):not(:has([role="group"]))';
        const POST_WITH_MEDIA =
          'article[data-testid="tweet"]:has([data-testid="tweetPhoto"], [data-testid="videoPlayer"], [data-testid="videoComponent"]), ' +
          'article:not([data-testid]):has(img[src^="https://pbs.twimg.com/"]:is([src*="/media/"], [src*="video_thumb/"]), video)';
        for (const group of document.querySelectorAll(`:is(${POST_WITH_MEDIA}) ${BAR}:not(:has([data-testid="ta-save"]))`)) {
          if (this.saveable(group.closest('article'))) this.addButton(group, 'post');
        }
        // The media viewer's own bar (not inside a post).
        if (/\/status\/\d+\/(?:photo|video)\/\d+$/.test(location.pathname)) {
          for (const group of document.querySelectorAll(`${BAR}:not(:has([data-testid="ta-save"]))`)) {
            if (!group.closest('article') && group.getBoundingClientRect().top > innerHeight / 2) this.addButton(group, 'viewer');
          }
        }
        for (const item of document.querySelectorAll('[data-ta-save-scope]')) this.keepBeforeShare(item);
        this.paintSaved();
        // The D shortcut in x.com's keyboard shortcuts dialog (?), after
        // Share post (s): a copy of that row.
        if (location.pathname === '/i/keyboard_shortcuts' && !document.querySelector('[data-ta-shortcut]')) {
          const share = [...document.querySelectorAll('[role="dialog"] [role="row"]')].find(
            (row) => row.children[1]?.textContent.trim() === 's',
          );
          if (share?.children[1].firstElementChild) {
            const row = share.cloneNode(true);
            row.dataset.taShortcut = '';
            (row.children[0].querySelector('span') ?? row.children[0]).textContent = 'Save media';
            row.children[1].firstElementChild.textContent = 'd';
            share.after(row);
          }
        }
      },
      css: `
        [data-testid="ta-save"][data-ta-state="busy"] {
          opacity: 0.5;
          pointer-events: none;
        }
        [data-testid="ta-save"][data-ta-state="ready"] svg {
          color: rgb(29 155 240);
        }
        /* Above the photo or the playing video; x.com positions their boxes. */
        [data-ta-saved]::after {
          content: '';
          position: absolute;
          inset: var(--ta-saved-inset, 0);
          z-index: 1;
          border-radius: var(--ta-saved-radius, 0);
          box-shadow: inset 0 0 0 3px rgb(0 186 124);
          pointer-events: none;
        }
        [data-testid="ta-save"][data-ta-all-saved][data-ta-state="idle"] svg,
        [data-testid="ta-save"][data-ta-state="done"] svg {
          color: rgb(0 186 124);
        }
        [data-testid="ta-save"][data-ta-state="error"] svg {
          color: rgb(244 33 46);
        }`,
    },
    {
      // x.com shows only "Something went wrong" when it rate-limits a request.
      // Add when the limit resets, next to the Retry button.
      name: 'explain-rate-limit-errors',
      init() {
        const urls = new WeakMap();
        const proto = pageWindow.XMLHttpRequest.prototype;
        const { open, send } = proto;
        proto.open = toPage(function (method, url) {
          urls.set(this, String(url));
          return Reflect.apply(open, this, [...arguments]);
        });
        proto.send = toPage(function () {
          this.addEventListener('loadend', () => {
            const op = graphqlOp(urls.get(this));
            if (!op) return;
            if (this.status === 200 && graphqlListeners.length) {
              // Parsed here, in the script's own scope (in Firefox's content
              // mode, objects from the page's scope are only partly readable).
              let json;
              try {
                json = JSON.parse(this.responseType === 'json' ? JSON.stringify(this.response) : this.responseText);
              } catch {}
              if (json) notifyGraphql(op, json);
            }
            if (this.status === 429) {
              rateLimits.set(op, {
                limit: this.getResponseHeader('x-rate-limit-limit') ?? '?',
                reset: Number(this.getResponseHeader('x-rate-limit-reset')),
                at: Date.now(),
              });
            } else if (this.status >= 200 && this.status < 300) {
              rateLimits.delete(op);
            }
          });
          return Reflect.apply(send, this, [...arguments]);
        });
        // Keep the countdown current while a note is showing.
        setInterval(() => rateLimits.size && updateRateLimitNotes(), 15000);
      },
      run: updateRateLimitNotes,
    },
  ];

  // One fix failing to start shouldn't stop the others.
  for (const f of fixes) {
    try {
      f.init?.();
    } catch (err) {
      console.error(`[twitter-annoyances] ${f.name}:`, err);
    }
  }

  const styleText = fixes.filter((f) => f.css).map((f) => `/* ${f.name} */\n${f.css}`).join('\n');
  if (styleText) {
    const style = document.createElement('style');
    style.dataset.twitterAnnoyances = '';
    style.textContent = styleText;
    // At document-start, even <html> may not exist yet.
    if (document.documentElement) {
      document.documentElement.appendChild(style);
    } else {
      new MutationObserver((_, obs) => {
        if (!document.documentElement) return;
        obs.disconnect();
        document.documentElement.appendChild(style);
      }).observe(document, { childList: true });
    }
  }

  const runners = fixes.filter((f) => f.run);
  if (!runners.length) return;

  const runAll = () => {
    for (const f of runners) {
      try {
        f.run(document);
      } catch (err) {
        console.error(`[twitter-annoyances] ${f.name}:`, err);
      }
    }
  };

  let scheduled = false;
  const schedule = () => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      runAll();
    });
  };

  const start = () => {
    runAll();
    new MutationObserver(schedule).observe(document.body, { childList: true, subtree: true });
  };

  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
})();

