# tsoroban site

The landing page for tsoroban. Static files only: no framework, no backend, no build step for the
markup. The compiler itself is bundled for the browser and loads lazily.

## Run it locally

```bash
cd site
python3 -m http.server 8766 --bind 127.0.0.1
# open http://127.0.0.1:8766/index.html
```

## Sections

1. **Hero / compiler sandbox** (`#top`): the headline, lede, buttons and facts are centered and
   large, and the compiler window spans the full 1280 px below them at a fixed height (see `Compact
   view` below). With `Full file` both panels show the whole file: they grow with the content and wrap long lines (no inner scroll, no clipped lines). The TS pane
   is the textarea layered over a `<pre>`; each TS line is a block `.tl` with its number as
   `::before`, so the gutter follows wrapped lines. Tabs `token.ts`, `sep41.ts`, `escrow.ts`, `staking.ts`;
   editable TypeScript; generated Rust with its line map (hover a mapped Rust line: it turns
   oxide, its TS block gets `.hit`, the footer reads `Rust 65 is TypeScript 33`; click selects that
   TS line and scrolls it into view); live recompile on edit; `Copy Rust`. Errors and warnings show
   in a panel under the editor (`#ide-diags`); while the source has errors the Rust is dimmed
   (`.stale`), copy is disabled and the footer says `not compiled`. The toolbar (tabs, state) and
   the footer stick to the viewport edges while the window is on screen, so the state, the `line
   map` counter and `Copy Rust` stay visible inside a long file. `Compact view` (bar button) caps
   the panels at 440 px (300 px on phones) with their own scroll; it is the default, so a hovered Rust line and its
   TS source are on screen together, and the button then reads `Full file`. Both panes open on the
   first mapped function (not at the file header), and in compact view hovering a mapped Rust line
   scrolls the TS pane to its source line without moving the page; the scroll lands on a line
   boundary and is recomputed once the web fonts are in, because they change the wrap points. The
   first paint uses `assets/data.js` (precompiled), the compiler loads on idle or on first
   interaction.
2. **Security** (`#security`): *"It catches contracts that can be drained."* Three real cases — open
   setter (`TSB101`), withdraw without debit (`TSB103`), credit written back (`TSB103`) — compiled
   live by the same `checkSource` the CLI uses.
3. **Three ways in** (`#build`): TypeScript, Rust and agents; real command output and a real
   generated snippet (`// L50` markers come from `emitRust`).
4. **Testnet** (`#testnet`): the nine verified deployments parsed from the README table (id, wasm
   size, sha256), each id linking to stellar.expert.
5. **Install** (`#install`): `npm install -g @zero-two-labs/tsoroban`, then `init`, `check`, `test`;
   links to the npm page and the language reference; notes `npx @zero-two-labs/tsoroban`.
6. Footer: version, license, repository.

## Files

```
index.html            the page
og.html               source of the 1200x630 share card
assets/site.css       tokens, layout, syntax colors, responsive rules
assets/app.js         sandbox, line map, live compile, security cases, ledger table
assets/data.js        GENERATED: examples (TS, Rust, line map) + testnet rows from README
assets/compiler.js    GENERATED: the real compiler bundled for the browser (3.5 MB, 1.06 MB gzip)
assets/fonts.css      @font-face for the three self-hosted variable fonts (latin)
assets/fonts/*.woff2  Bricolage Grotesque, Instrument Sans, JetBrains Mono (139 KB total)
assets/og.png         rendered share card (1200x630)
assets/demo.mp4       copy of docs/demo.mp4, played by the hero link
assets/favicon.svg    the "T." mark on ink (declared as image/svg+xml)
build-data.mjs        node site/build-data.mjs    -> assets/data.js (needs `npm run build` in the repo)
build-compiler.mjs    node site/build-compiler.mjs -> assets/compiler.js (esbuild via npx)
shims/                node:fs / node:path / node:crypto stubs for the browser bundle
Dockerfile            nginx image for Dokploy
nginx.conf            static server config: gzip, cache, security headers, CSP, /healthz
docker/40-site-url.sh entrypoint hook: rewrites the canonical origin when SITE_URL differs
PLAN.md               the design direction (type, palette, composition)
```

## Deploy with Dokploy

Dokploy builds a Dockerfile per application and puts Traefik (with Let's Encrypt) in front.

1. **Create → Application** for this repository.
2. Provider: **Dockerfile**.
   - Build path: `site`
   - Dockerfile path: `site/Dockerfile`
   - Port: `80`
3. **Environment**: optional. `index.html` ships the production origin
   (`https://tsoroban.zerotwolabs.xyz`) in `og:url`, `og:image` and the canonical link. Set
   `SITE_URL=https://other-domain.tld` only to serve on another origin: the entrypoint rewrites
   those three at boot (idempotent; no rebuild needed).
4. **Domains**: add the domain, pick the certificate provider (Let's Encrypt), container port `80`.
5. **Health check**: HTTP `/healthz` → 200 `ok`.
6. Deploy. The first build uploads the image (~4 MB of static files; `compiler.js` is 3.5 MB, gzip
   on the wire ~1 MB).

The image copies only `index.html` and `assets/`, so `og.html`, the build scripts, `PLAN.md` and
`README.md` never reach the server. `nginx.conf` sets a CSP that allows only same-origin scripts,
styles and fonts (there is no inline script or style in `index.html`), no-cache for the page and
for `/assets/` so a deploy is picked up at once, 30-day cache only for `/assets/fonts/` (stable
names, never edited), gzip for text assets, and the usual `nosniff` / `frame-ancestors` /
`referrer` headers. Assets referenced from `index.html` and `app.js` carry a `?v=N` cache-buster (`site.css` is at `?v=5`, `demo.mp4` at `?v=6`): bump that number
when `site.css`, `app.js`, `data.js`, `fonts.css` or `compiler.js` change, so browsers holding the
old 30-day copy fetch the new one.

## How it works

- `assets/compiler.js` is the repository's own `checkSource` + `emitRust` (from `dist/`) bundled
  with esbuild as `window.TsorobanCompiler`. Compiling `examples/token` in the browser produced the
  same sha256 as Node in the test session (82 ms).
- `emitRust().lineMap` (`{ rustLine: tsLine }`) tags the `// L32` comment lines. `spreadLineMap`
  in `app.js` hands each tag down to the block under it (until a blank line, a dedent or `Ok(())`),
  so hovering the code maps back too: token 19 tags -> 38 mapped lines (of 117), and so on.
- `tabButtons` picks `.tab[data-example]` only, so `#ide-toggle` (which shares `.tab` for its look)
  is not given `tabindex="-1"` and stays reachable with Tab.
- The textarea and the `<pre>` share font, size, line height, padding and `white-space: pre-wrap;
  overflow-wrap: anywhere`; the textarea takes `height: 100%` of the `<pre>`, so both heights and
  wrap points match exactly (measured: 1224 px each at 1440). `.hl .tl` blocks carry the line
  numbers, so there is no separate gutter to keep in sync.
- Editor diagnostics reuse `renderDiagnostic` (the same `.diag` markup as the security section).
- The ledger table reads `DATA.contracts`, which `build-data.mjs` parses from the README table and
  fails loudly if it cannot read every row or there are fewer than nine.
- The security cases are plain strings in `app.js`, compiled on demand; the diagnostic text is not
  copied, it is produced by the compiler at runtime.

## Motion

No library, all in `app.js` and the `motion` block of `site.css`. With `prefers-reduced-motion`
nothing moves by itself; the tour can still be started by hand and then jumps without smooth scroll.

- **Line map tour**: once a fifth of the panes is on screen (so it starts on 1440x900 and
  1366x768 without scrolling), the window walks its own line map, one TypeScript line every 1.7 s
  (`.hot` on the Rust block, `.hit` on its source, both panes scroll).
  One pass. Hovering waits; a click, a touch or focus on the code stops it. `Play tour` / `Pause
  tour` in the footer replays or stops it; it is disabled while the source has errors.
- **Compile glow** (`.fresh`): after an edit, the Rust lines that changed glow once and the pane
  goes to the first one. Renumbered `// L` tags do not count as changes.
- **Tab switch** (`.enter`): the lines on screen come in one after another.
- Below 760 px the footer becomes a 2x2 grid (precompiled / line map, Play tour / Copy Rust) so the
  two buttons share a row.
- **Terminals** (`.type`): commands are typed and output follows, once, on entering the screen.
- **Entrance** (`rise`): hero on load, each block once on entering the screen. Nothing waits hidden:
  the page is complete without scroll, without JavaScript and in a full-page capture.

## Regenerating

```bash
npm run build                      # in the repo root: refreshes dist/ (compiler bundle source)
node site/build-data.mjs           # examples + testnet rows -> assets/data.js
node site/build-compiler.mjs       # dist/ compiler -> assets/compiler.js (npx esbuild)
cp docs/demo.mp4 site/assets/demo.mp4   # after re-rendering the demo: the site serves its own copy
```

`og.html` is rendered at 1200x630 with headless Chromium (`--window-size=1200,630 --screenshot`)
into `assets/og.png`.

## Verified

- Editor with a broken source (`requireAuthx()`): panel shows `TSB009 error, line 50` and
  `TSB100 warning, line 49`, `1 error` chip, footer `not compiled`, `.rust.stale`, copy disabled;
  fixing it clears all of it (`ok`, `compiled in 136 ms`), checked at 1440 and 390 without overflow
  with the panel open.
- Default (compact) at 1440: panels 440 px, page 4275 px; `Full file` gives TS 1224 px / Rust
  3104 px (117 lines wrapped to 155) and a 6939 px page; back to compact 4275 px. At 1024 / 768 /
  390 / 320 the page starts compact (5065 / 5073 / 7032 / 7510 px), panels 300 px on phones, no
  horizontal overflow anywhere; `h1` 84 px (2 lines) at 1440, 63.5 px at 1024, 41.6 px at 390/320.
- Panes open on Rust 62 / TS 32 (first mapped function), scrolled to both 147 px from the pane top
  (one third of 440). Hovering Rust 95 gives `Rust 95 is TypeScript 50`: the TS pane scrolls from
  512 to 784 with the page untouched (`scrollY` 0); the hit block sits at 228 px inside the 440 px
  pane. The compact scroll snaps to a 20 px line grid so the first visible row is not cut.
- Motion (with the page visible; a hidden tab gets no IntersectionObserver callbacks): the tour
  starts by itself at 1440x900, 1024x768 and 1366x768 (`Pause tour`, two Rust lines `.hot`,
  `Rust 64 is TypeScript 33`), advances every 1.7 s, waits while the pointer is over the panes,
  stops on pointerdown in the code and on `Full file`. Editing `amount < 0n` -> `amount < 5n`
  glows exactly one Rust line (`.fresh`, line 77); inserting a blank TS line glows none. Switching
  tabs adds `.enter` to 32 lines. Scrolling to the doors adds `.type` to the 3 terminals (16
  `.ln` rows, text complete). With `prefers-reduced-motion: reduce`: no auto tour, no `.ln`,
  no `.rise`, h1 animation `none`, stage opacity 1; `Play tour` still works.
- Hover `// L39` block -> `Rust 79 is TypeScript 40`: `.rl.hot` and `.tl[data-line="40"].hit`;
  click focuses the textarea with the caret on line 40; toolbar and footer stick (`barTop 0`,
  `footBottom == innerHeight`).
- Hover on Rust code (not only on `// L` comments) turns on the TS hit band and the gutter line
  (`#ts-hit.on`, `.gl.hit` = 47 on `mint`).
- 1440, 1024, 820, 768, 390 and 320 px: no horizontal overflow (`scrollWidth <= innerWidth`).
- Real Tab navigation keeps a visible focus ring; `prefers-reduced-motion` disables transitions.
- Contrast AA for text and code tokens (faint is 4.85:1 on panels; aqua 9.6:1; oxide 6.3:1).
- Tap targets >= 44 px on mobile (text links in paragraphs excepted); in-page nav links collapse to
  the repository link below 760 px so the top bar fits.
- `ai-slop-master` scan: 20/100 before the new sections; rerun after every change
  (`python3 <skill>/scripts/slop_scan.py <copy of site with index.html + css>`).
- Fonts are self-hosted; the page makes no third-party request.

## Not done yet

- The compiler bundle is 3.5 MB (1.06 MB gzip). A trimmed build (only `check`/`emit`) would shrink
  it, or the live editor could stay disabled on slow connections.
- On iOS, focusing the 12.5 px editor textarea may zoom the page; a 16 px mobile editor size or a
  separate "edit" mode would avoid it.
- The share card was not previewed in any social network; the tags are absolute now.
