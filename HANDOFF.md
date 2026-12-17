# Handoff — 2026-12-17 arena → main plan

Repository: `f0uri/GitBuild`
Pull request: #1 — Merge `arena/be02a44f-gitbuild` into `main`
Status: **NOT MERGED — stopped before merge (see Blocker). No force push. No Worker deploy.**

This file documents every GitHub / Cloudflare **settings** change made during this work, not just code changes. It lives on `arena/be02a44f-gitbuild` (PR #1 head) and will land on `main` only when PR #1 is merged.

## Safety branches (GitHub)

Created before opening PR #1:

- `backup/main-2026-12-17` — from `main` at `a570e62` (0 ahead / 0 behind `main` at creation).
- `archive/arena-worker-2026-12-17` — from `arena/be02a44f-gitbuild` at `51c620b`, preserving the pre-fix arena tip. Later fix commits were added to `arena/be02a44f-gitbuild` itself, not to the archive branch.

## GitHub settings changes

### Branch ruleset (new)

- Created 2026-12-17 after a GitHub sudo / confirm-access verification as `@f0uri`.
- Name: **Protect main release branch**
- Ruleset ID: `29842073` — https://github.com/f0uri/GitBuild/settings/rules/29842073
- Enforcement: **Active**
- Target: Include **Default branch** — applies to 1 target: `main`
- Bypass list: empty (no bypass actors added)
- Rules enabled:
  - Restrict deletions
  - Block force pushes
  - Require a pull request before merging (required approvals: 0; allowed merge methods: Merge, Squash, Rebase)
- Before this, the repository had no branch protection rules / rulesets.
- Practical effect: direct pushes, force pushes and deletion of `main` are blocked; changes to `main` must go through a pull request. This makes `main` the single protected release branch referenced by the Android workflow gate below.

### Other GitHub settings

- No repository visibility, collaborator, team, webhook, secret, variable, environment, Actions permission, Pages, or default-branch settings were changed.
- No signing secrets were created, moved, rotated, or revealed. Existing Android signing secrets remain wherever they were already configured; the workflow now only *exposes* them to non-PR runs on `main` (see code changes).
- Pull request #1 was created (`arena/be02a44f-gitbuild` → `main`). Creating a PR is listed here for completeness; it is not a settings change.

## Cloudflare settings changes

- **None.** No Cloudflare dashboard settings were changed.
- **No Worker was deployed.** The deployed Worker was not touched, and no `wrangler deploy` / Cloudflare deploy workflow was run by this work.
- No KV namespaces, routes, domains, secrets, variables, or bindings were created or modified.
- Note for whoever resolves the merge: arena `cloudflare/wrangler.toml` still contains a placeholder KV namespace ID (`REPLACE_WITH_KV_NAMESPACE_ID`), while `main` `cloudflare/wrangler.toml` contains a real KV namespace ID. Do not deploy the arena Worker config as-is.

## Code changes on PR #1 head (`arena/be02a44f-gitbuild`)

### 1. Android signing/publishing restricted to `main`

Commit `ce465f5` — `ci(android): restrict signing/publishing to main, debug elsewhere`
File: `.github/workflows/android.yml`

- Release signing key preparation, release build, APK signature verification, and GitHub Release publishing now require a non-PR run on `refs/heads/main`.
- Every other branch and every pull request builds **debug only** (`assembleDebug`) and uploads a `GitBuild-debug-apk` artifact.
- Signing secret env values are empty unless the run is a non-PR run on `main`, so branch/PR builds never receive signing credentials.
- Top-level / build-job permissions are `contents: read`. `contents: write` exists only in the separate `publish` job, which is gated to non-PR `main` and downloads the `GitBuild-release-apk` artifact.
- Verification: Actions run `50130075951` (android #33, commit `ce465f5`, branch `arena/be02a44f-gitbuild`) succeeded with `assembleDebug`, artifact `GitBuild-debug-apk`, and the `publish` job **skipped**. Android run #34 (`cd63afb`) also succeeded debug-only.
- Not verified by a live release: the `main` publish path was not exercised, because merging to `main` was stopped (see Blocker) and publishing a signed release was not part of this step.

### 2. Base64 repo-editor corruption fix

Commits `cd63afb` (`fix(ui): decode base64 repo files before editing, preserve unchanged bytes`) and `3256f6c` (`test(ui): cover base64 repo-editor decode round-trip`)
Files: `index.html`, `test/repo-editor-base64.test.mjs`

- Bug: Worker `GET /github/file` returns base64 content, but the arena UI loaded `res.data.content` into the editor as plain text and re-encoded it on save, double-encoding/corrupting files.
- Fix: `decodeBase64Bytes` / `decodeRepoFileContent` decode base64 → bytes → UTF-8 text (fatal on binary/non-UTF-8, so the text editor refuses instead of lossy-editing). The editor shows decoded text and remembers `originalText` + `originalBase64`.

- Test-contract update on the integration branch: `test/ui-requirements.test.mjs` assertions that expected arena-Worker-only internals (ZIP extract/commit helpers, `/github/source`, autofix fix IDs, session-refresh headers/codes) were updated to the deployed ~52KB Worker contract (`zipExtract`, contents API, `/github/rebuild`, inline autofix fixes, `SESSION_TTL_SECONDS = 30 * 24 * 3600`, `Authorization`). The Worker itself was not changed. This was done after PR #2 build showed 35 pass / 5 fail for those arena-only assertions.
- Unchanged save reuses the original base64 exactly, preserving bytes unchanged (including BOM / CRLF cases). Edited text is encoded once via the existing `encodeRepoTextBase64`.
- Verification: `build` workflow run for `3256f6c` succeeded (`npm test`, including the new round-trip tests for Arabic/UTF-8 + CRLF, BOM preservation via original base64, and binary refusal). `build` runs for `ce465f5` and `cd63afb` also succeeded.

## Merge status / blocker

PR #1 conflicts (GitHub):

- `README.md` — resolution rule: arena version
- `app-icon.png` — resolution rule: arena version
- `cloudflare/src/index.js` — resolution rule: **deployed 52KB Worker version, NOT arena**
- `cloudflare/wrangler.toml` — resolution rule: **deployed 52KB Worker version, NOT arena**
- `gitbuild-design.html` — resolution rule: keep `main` (not currently a conflict; it exists on `main` and is not modified by arena, so a correct merge keeps the `main` version)

Why the merge was stopped:

- GitHub PR #1 states: “This branch has conflicts that must be resolved. Use the command line to resolve conflicts before continuing.” The web conflict editor is unavailable for these conflicts (“These conflicts are too complex to resolve in the web editor”).
- Neither branch contains a 52KB `cloudflare/src/index.js` that can be verified as the deployed version:
  - `main`: 159 lines / 6.36 KB (activation Worker only)
  - `arena/be02a44f-gitbuild`: 2,121 lines / 91.7 KB
  - Earlier arena history checked was also not 52KB (for example 46.4 KB, then 67.7 KB).
- Therefore the web editor cannot guarantee that the resolved `cloudflare/src/index.js` + `cloudflare/wrangler.toml` are the deployed 52KB version. Per the approved plan, work stopped **before merge** rather than resolving those files to either the arena version or the small `main` version and calling it the deployed version.
- `main` was not changed by this work. No force push was used anywhere.

## What remains to finish the merge (command line / owner decision)

1. Obtain the exact deployed Worker source + `wrangler.toml` (52KB version) from Cloudflare / the owner, with a way to verify identity (size/hash/version). Do not guess it from arena or `main`.
2. Resolve PR #1 conflicts locally: README/icon from arena, `gitbuild-design.html` from `main`, `cloudflare/src/index.js` + `cloudflare/wrangler.toml` from the verified deployed version.
3. Re-run tests (`npm test`) and confirm the Android workflow still gates signing/publishing to `main` only.
4. Merge PR #1 through the PR (now required by the `main` ruleset). Expect the push to `main` to trigger the Android release signing/publishing path — that is the protected release branch behavior.
5. Deploy the Worker only as a separate, explicit step after verifying `wrangler.toml` bindings/secrets. This handoff did not deploy anything.


## Update — integration branch extraction (2026-12-17)

- Created `integration/merge-resolved-2026-12-17` from `main` (`a570e62`).
- The owner then provided a ZIP containing the 48-file resolved tree (deployed ~52KB Worker, workflow/base64 fixes, this HANDOFF). GitHub web upload does not extract ZIPs, so, with explicit approval, a temporary branch-scoped workflow was used:
  - ZIP committed to the integration branch only, then `.github/workflows/unzip-merge-temp.yml` was added on that branch only (push-triggered only for `integration/merge-resolved-2026-12-17`, `contents: write` for that job only).
  - Actions run `50139145227` extracted the ZIP (asserted 48 files, no symlinks, key files present), deleted the ZIP and the temporary workflow itself, and committed the resolved tree as `github-actions[bot]` in `6f2d8a7`.
  - The temporary workflow no longer exists in the tree. No other Actions settings were changed.
- Verified on the integration branch before PR: `cloudflare/src/index.js` is 1,057 lines / 50.6 KB (the deployed ~52KB Worker, not arena 91.7 KB and not main 6.36 KB); `gitbuild-design.html` is unchanged from `main`; README/icon, Android workflow gate, base64 fix, and HANDOFF are present from the resolved tree.
- Cloudflare settings: still none changed. No Worker deploy was performed at any point.
- Next step in this update: open a PR from `integration/merge-resolved-2026-12-17` to `main`, merge it normally through the PR (required by the main ruleset), close PR #1 as superseded, and verify `main` plus workflow health. Merging to `main` is expected to trigger the Android release signing/publishing path because `main` is the protected release branch.

## Final update — merged (2026-12-17)

- PR #2 merged `integration/merge-resolved-2026-12-17` into `main` normally at 20:55 UTC; merge commit `3547fd2`. No force push.
- PR #1 was closed unmerged as superseded by PR #2. Safety branches `backup/main-2026-12-17` (`a570e62`) and `archive/arena-worker-2026-12-17` (`51c620b`) remain, as do `arena/be02a44f-gitbuild` and the integration branch.
- Final integration fixes: test assertions matched to the deployed ~52KB Worker contract (Worker code unchanged), and `build.yml` skips Cloudflare `npm ci` / Worker `npm test` when `cloudflare/package.json` is absent (resolved tree ships only `cloudflare/src/` + `wrangler.toml`).
- Verification: PR build run `50152741268` and Android PR run `50152741200` passed (Android debug-only, publish skipped); post-merge `main` build #53 passed and Android run `50155497672` on `main` built the signed release and published `apk-v44` (versionName 1.2.42, versionCode 44), as expected for the protected release branch.
- `main` now contains the resolved tree: README/icon from arena, `gitbuild-design.html` kept from `main`, deployed Worker at `cloudflare/src/index.js` (1,057 lines / 50.6 KB, not arena), Android signing/publishing restricted to `main`, and the base64 repo-editor fix.
- GitHub settings: the only settings change remains the active `Protect main release branch` ruleset (ID `29842073`) documented above. Cloudflare settings: none changed. No Worker deploy was performed at any point.
