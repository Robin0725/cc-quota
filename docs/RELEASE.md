# Release guide

The current source version is CC Quota 0.5.15. The package manifest, package lock, Tauri manifest,
Cargo manifest, and a release tag must match exactly.

## Validation

CI enforces every command below except `npm run build`, on both `push` and `pull_request`, so a
failing check blocks the merge rather than waiting to be noticed here. Run them locally anyway to
avoid a round trip through CI.

```bash
npm ci
npm run check:version
npm test
npm run build
cargo fmt --manifest-path src-tauri/Cargo.toml --all -- --check
cargo test --manifest-path src-tauri/Cargo.toml
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets --all-features -- -D warnings
```

For a tagged build, `npm run check:version -- v0.5.15` must also pass.

## Maintainer machine install (G-023)

On the maintainer's Mac, install a local build **only** through `npm run install:local` (it hands the bundle to
`~/Documents/工具间/tools/ccquota-装机.sh`, which re-signs with the fixed local certificate, verifies it, and keeps a
rollback zip). Never `cp`/`ditto` the bundle into `/Applications` or run `codesign --sign -` on it: an ad-hoc signature
changes identity every build and macOS will re-ask for Accessibility/Documents permissions over and over.
Quit CC Quota normally first (the installer refuses while it runs). `npm run check:installed` fails if the installed app is
ad-hoc; it also runs automatically after every `npm run tauri …`.

## Distribution boundary

The workflow builds `cc-macos-universal-unsigned.zip`. It creates a draft GitHub Release so a maintainer can inspect the artifact before publishing it. The app is not signed with an Apple Developer ID and is not notarized, so Gatekeeper may warn or block it.

The transparent WebView uses Tauri `macOSPrivateApi`; distribute through GitHub Releases or directly, not through the Mac App Store.

Never include credentials, local config, `node_modules`, `dist`, `src-tauri/target`, personal screenshots, or local app bundles in a source release.
