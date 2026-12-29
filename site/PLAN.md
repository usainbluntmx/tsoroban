# tsoroban site — direction plan (mock 01: hero + security)

**Page kind.** Software (compiler / devtool). **Material that leads:** the compiler itself running
(TypeScript → Rust with its line map) and the verified on-chain data. No screenshots, no photos.

**Audience.** (1) TypeScript and Rust developers who are not on Stellar yet, (2) Stellar developers
who ship Soroban today, (3) people wiring agents (MCP / LSP).

**Job of the page.** Show in five seconds that tsoroban is a real compiler with a real output and
let the visitor compile something before installing anything.

**Surface.** Decide / Learn. Hero is allowed; the hero *is* the product running.

**Colors (named, 6 + 2 neutrals).**
- `--ink` #0d1416 — page background (blue-green black, not #000)
- `--surface` #152024 · `--line` #26383c — panels and borders
- `--paper` #eae4d6 — foreground; `--muted` #94a5a0 — secondary text
- `--ts` #6fd3e8 — TypeScript side (Stellar aqua family)
- `--rust` #e2894d — Rust side (oxide orange)
- `--warn` #e8b34b — diagnostics; `--ok` #8bd29a — clean compile

**Type.** Display: Bricolage Grotesque 600/700, tracking −0.03em, lines 1.0–1.1. UI/body:
Instrument Sans 400/500/600, 17 px / 1.55. Code and data: JetBrains Mono 12.5–14 px.
No Inter, no serif, no mono as costume (mono is only code, hashes, test and compile facts).

**Scale.** h1 clamp(2.5rem, 5vw, 4.25rem) · h2 clamp(1.9rem, 3vw, 2.75rem) · lede 1.125rem ·
mono 13px/1.6. Body measure ≤ 62ch.

**Layout (1440).**
```
┌ top bar ─ brand ───────────────────── Language  Security  GitHub ┐
│ h1 (5 cols)                         │ ide window (7 cols)        │
│ lede                                │  tabs        state ok      │
│ [Edit the example]  [Read source]   │  TS editor │ Rust output   │
│ 704 compiler tests, 188 Rust…       │  compile ms │ line map      │
└─────────────────────────────────────┴────────────────────────────┘
┌ h2 + case toggles (5 cols) │ code + diagnostics (7 cols)          ┐  (id=security)
└ footer ─ MIT · repo ──────────────────────────────────────────────┘
```
**390.** Single column: top bar, h1, lede, actions, ide stacked (editor on top of Rust, both
scroll), security stacked. No horizontal overflow inside any panel.

**Principles.** One primary action per viewport. Every figure comes from the repo (704, 188, 10).
Motion only on compile (sweep + line map); no scroll reveals.

**The one risk.** A 3.5 MB compiler in the page. Answer: first paint uses precompiled `data.js`
(33 kB); `compiler.js` loads lazily the moment someone edits or opens the security panel (idle).

**What this page won't do.** No centered hero, no three equal cards, no icons as decoration, no
emoji, no gradients, no glass, no `href="#"`, no invented metrics, no `npx tsoroban` (the package
is not on npm yet; the CTA is the repository).
