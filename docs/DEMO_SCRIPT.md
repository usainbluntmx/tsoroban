# Demo video — docs/demo.mp4 (1:41, generated and narrated)

`docs/demo.mp4` (1280x720, H.264 + AAC, ~1:41) is a narrated tour rendered from the repository's
own commands, wasm hashes, contract ids and test counts with `scripts/render-demo-video.py`. It is
**not** a screen recording; a live recording is optional and described at the bottom.

## Sections and narration

1. **overview** — title, `soroban-sdk 30.1.0`, `wasm32v1-none`, repo link.
   "Soroban smart contracts are Rust only. TypeScript is the largest developer pool, and the
   language AI agents write best. tsoroban compiles a small, explicitly typed TypeScript subset
   into auditable Rust for Stellar Soroban."
2. **examples/token/token.ts** — the token contract source.
   "A contract is one TypeScript file: explicit types, explicit storage, explicit authorization,
   explicit errors. No floating point, no hidden runtime. This token compiles to a normal soroban
   SDK contract."
3. **check · build** — `tsoroban check` → `ok`; `tsoroban build` → 3,254 B wasm and its sha256.
   "The CLI checks the subset rules with stable diagnostics, then emits Rust and builds the wasm
   with the official Stellar toolchain: rustc, soroban-sdk 30.1.0, wasm target v1-none. The result
   is a regular Soroban contract."
4. **out/token/src/lib.rs** — rustfmt-formatted generated Rust (`tsoroban fmt`) with `// L39` line
   markers.
   "The generated Rust is deterministic and tracked by golden files. A line map links every
   generated line back to its TypeScript origin, so a Rust reviewer can audit the output line by
   line. Cross-contract clients, payload enums, vectors and typed results all map to plain soroban
   SDK code."
5. **generated Rust tests** — `tsoroban test examples/notes/notes.ts` → 38 passed; totals per
   example (6·11·9·21·25·13·38·13·21 = 157).
   "tsoroban test writes host unit tests next to the generated contract, behind cfg test so the
   wasm is untouched, and runs cargo test on them. One hundred fifty-seven tests pass across the
   nine examples."
6. **Stellar testnet deployments** — contract ids and sizes; the notes `switch` over `Result` /
   `InvokeError` with the observed error codes (#3/#4/#5).
   "Nine examples are deployed to Stellar testnet, and the hash reported on chain matches the
   local wasm every time. The notes contract switches over a typed result: insufficient balance,
   bad amount and abort each map to its own error code instead of trapping."
7. **demo · agents · thanks** — `bash scripts/demo-fresh.sh`, MCP server (8 tools), LSP server, CLI
   commands, test counts, repo link.
   "A typed TypeScript client generated from the contract spec releases a funded escrow on chain.
   For agents, an MCP server with eight tools writes, checks, builds, tests and deploys contracts,
   and a minimal LSP server publishes diagnostics to editors. Everything is public: compiler,
   examples, tests and CI. Thanks for watching, and go build."

## How to regenerate

The narration clips (TTS, one per section) are not stored in the repository. They were generated
with `edge-tts --voice en-US-AndrewNeural --rate=+5%`, trimmed of trailing silence, normalised
(48 kHz mono Ogg/Vorbis, `silenceremove` + `volume=5dB` + `alimiter`) and kept in a directory as
vo1.ogg … vo7.ogg; pass it with `--voices`:

```bash
python3 scripts/render-demo-video.py --voices /path/to/voices --out docs/demo.mp4
python3 scripts/render-demo-video.py --voices /path/to/voices --out /tmp/section3.mp4 --preview 3
```

The script needs Pillow, ffmpeg, ffprobe and the DejaVu fonts. Update the numbers in `SECTIONS`
(the source of truth is the README deployment table and the test output) before re-rendering.

## Recording it live (optional)

Record the terminal at a large font size, run `tsoroban check`, `tsoroban build --print-rust`,
`tsoroban test`, `tsoroban deploy …`, `bash scripts/demo-fresh.sh` and `tsoroban doctor`, and keep
the browser on the GitHub repository in a second tab. `docs/demo.gif` (`docs/demo-transcript.txt`)
is a real captured run of `npm run demo`.

## Rules

- Never show a secret key or a seed phrase on screen. `npm run demo` reads the key from the local
  Stellar CLI keystore and never prints it.
- Show real output only: the numbers in the video come from the README table and real test runs.
