# Zora's browser

Issue #298. Zora has its own Chromium, driven by the `browser_*` tools. It
works with any provider, including the Ollama default: pages come back as
plain text with numbered links, buttons and fields, so a text-only open model
can read and navigate.

## What runs freely, what asks, what never happens

Rich's rule (2026-11-28): reading and browsing run freely; anything that acts
as him or is hard to undo asks; passwords and moving money never.

| Zora does | Result |
|---|---|
| Open a page, read it, scroll, go back, screenshot | Runs (`browse`, 10) |
| Follow a link, search (a GET form, a search box + Enter) | Runs (`browse`, 10) |
| Type into a field, tick a box, pick a drop-down option, open a menu or tab | Runs (`browser_input`, 15) |
| Click any other labelled button ("Load more", "Close", "Accept cookies") | Runs, logged (`browser_click`, 25) |
| Post a form, press Enter in a field that is not a search box, click a button labelled submit / confirm / place order / save / subscribe / sign up / allow / install…, or an icon-only button | Asks (`browser_submit`, 75) |
| Click a button labelled send / post / reply / share | Asks (`send_message`, 80) |
| Click a button labelled delete / trash | Asks (`remote_delete`, 85) |
| Click buy / pay / checkout, or type into a card or bank field | Asks (`payment`, 90) |
| Type into a password or one-time-code field | Never (`credential_entry`, human-only) |
| Act (anything beyond reading) on an account's security pages: password, 2FA, recovery, API keys, tokens | Never (`credential_change`, human-only, per ADR-010) |
| Click wire / withdraw / transfer funds / trade | Never (`money_movement`, human-only) |

"Asks" means the approval prompt goes to Slack or Signal like any other
flagged action, with a line saying exactly what will happen, for example
`What: click "Place order" on www.example.com`. Scores are the defaults in
`[actions.scores]` and can be changed in `policy.toml`.

The rules live in `src/tools/browser/classify.ts`. They judge the element's
attributes (tag, role, type, form method, href, field name, autocomplete) as
recorded when the page was read. Labels are page text, so they are only ever
used to make a call stricter.

## Why web pages cannot talk Zora into things

Web pages are untrusted input, as channel text is. Zora's channel design runs
untrusted text through a quarantined model so it never reaches the privileged
loop; that does not work for browsing, because the model has to see the page
to navigate it. The browser takes the rest of the design instead:

- **The gate does not depend on the model.** Whether a click asks is decided
  by `classify.ts` from the element, in the PreToolUse chain. A page that
  persuades the model to click "Delete account" still meets the approval gate.
- **Fail closed between check and click.** The chain records its verdict for
  the element; the tool refuses to act without one (a call path that skipped
  the chain) or when the live element no longer classifies the same way (the
  page swapped it).
- **Fenced content.** Each page read is wrapped in markers carrying a random
  nonce, so a page cannot close the fence early, and known injection phrasing is
  marked by prompt defence.
- **Labels in approval prompts are sanitised**: one line, no markdown, and any
  `ZORA-XXXX`-shaped text masked, so a page cannot fake a token or a reply.

Known limits: a site's own JavaScript can do anything when *any* element is
clicked, and a page can lie about its own elements. Both only affect that site;
the controls above are about Zora not being steered into acting as Rich
somewhere it should not.

### When the task drifts

Under `drift_blocking_mode = "strict"`, a call that strays from the task's
goal is denied unless it only reads. For the browser, reading the current
page, scrolling, going back and following a link (or other unasked click) on
a page Zora read all still run. Opening a URL is different: the model writes
the URL, and the query, the path or a subdomain of a site an attacker runs can
carry out whatever Zora has read. So on a drifting task `browser_open` runs
unasked only when the URL is a link on a page Zora already read, or its site
is named in the task (`example.com` or `www.example.com`). Any other open asks
in Slack or Signal and shows the full URL; with no approval channel it is
denied.

## Network rules

The browser runs on Rich's Mac, inside his network. Chromium sends every
connection (navigation, each redirect hop, frames, images, fetches,
websockets) through a local egress proxy, `src/tools/browser/egress-proxy.ts`,
which resolves the host, refuses private addresses, and connects to the
address it checked, so DNS rebinding has nothing to swap. Requests are also
checked up front by `src/tools/browser/url-policy.ts` for a clear reason. The
rules:

- Only `http`/`https` (plus inline `data:`/`blob:`). No `file:`, `chrome:` or
  `javascript:` URLs.
- No localhost, private ranges, link-local (cloud metadata), CGNAT/Tailscale,
  `.local`/`.lan`/`.internal` or single-label names, and no public name that
  resolves to one of those, or does not resolve at all. This keeps pages away from Zora's own dashboard and
  the LAN. `[browser] allow_private_hosts` opens named hosts on purpose.
- `[browser] blocked_domains` for anything else. `policy.toml`'s `[network]
  denied_domains` is added to it, and `denied_domains = ["*"]` (the locked
  preset) turns the browser off.
- Downloads are off, service workers are blocked (their requests would bypass
  the checks), file pickers are ignored, and JavaScript dialogs are dismissed
  (dismissing a "Are you sure?" is the answer that changes nothing).

## Signing Zora in to a site

Zora never types passwords. To let it use a site that needs an account, sign
it in yourself, once, on Zora's own profile:

```bash
zora-agent browser login https://example.com
```

A window opens on `~/.zora/browser/profile`. Sign in, close the window, and
Zora uses that session from then on. Your everyday Chrome profile is never
read or changed. If Zora is using the browser at that moment, the command says
the profile is busy; it frees itself after `idle_close_minutes` (default 10).

## Setup

The browser needs Google Chrome (already on most Macs) or Playwright's
Chromium:

```bash
npx playwright install chromium   # only if Chrome is not installed
```

Optional `[browser]` settings are in `docs/configuration.md`. The tools are on
by default; the browser process starts only when a tool is called.

### Using it from Slack or Signal

The `trusted_admin` and `trusted_user` roles get every browser tool without
listing it (#318); risky clicks still ask. Any other role gets only the tools its
capability set lists, so add the browser there in
`~/.zora/config/channel-policy.toml`:

```toml
[capability_sets.trusted_admin]
tools = [
  # …the tools already there…
  "browser_open", "browser_read", "browser_click", "browser_type",
  "browser_select", "browser_scroll", "browser_back", "browser_screenshot",
  "browser_close",
]
```

List only the read tools (`browser_open`, `browser_read`, `browser_scroll`,
`browser_back`) for a role that should look but never click.

## Tools

| Tool | Arguments |
|---|---|
| `browser_open` | `url` |
| `browser_read` | — |
| `browser_click` | `ref` (the number in `[12 link "Pricing"]`) |
| `browser_type` | `ref`, `text`, `submit` (press Enter) |
| `browser_select` | `ref`, `option` (visible text) |
| `browser_scroll` | `direction` (`down`/`up`) |
| `browser_back` | — |
| `browser_screenshot` | — (saves a PNG under `~/.zora/workspace/browser/`) |
| `browser_close` | — |

There is one tab, and calls run one at a time. Zora tools do not receive a job
id, so separate tabs per task would need one threaded through first.

## Computer use (desktop control): assessed, not built

Rich asked for "probably computer use too". It is not built in this change.
What it would take on this stack:

- **Mechanics are easy.** `screencapture -x` for screenshots and a small
  CGEvent helper (or `cliclick`) for mouse and keys, after granting the Zora
  daemon Screen Recording and Accessibility permission in System Settings.
- **The models are the gap.** Driving a desktop from screenshots needs a vision
  model that can turn "click Send" into screen coordinates. Ollama has
  vision-language models (the Qwen VL family) and GUI-agent models exist as
  community builds, but they are far less dependable at this than at reading
  text. The Claude API's computer-use tool works well, but it would run on the
  frontier backup's metered credit for every screenshot, against the
  Ollama-first direction.
- **The safety model does not carry over.** The browser can ask before "Place
  order" because the DOM says what a button is. Pixels do not, and a
  screenshot also shows whatever else is on the screen (Messages, a password
  manager). A sound version would drive apps through the macOS accessibility
  tree (roles and titles, like the DOM) rather than coordinates, for a named
  allowlist of apps, with the same classify-then-verify gate as the browser.

Recommendation: most of what Rich would use desktop control for is a web app,
which the browser now covers. If a native app comes up that has no web or
connector route, build the accessibility-tree version for that app first.
Tracked in #301.
