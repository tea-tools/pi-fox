# Technical decision log

Decisions that shaped this repo and would otherwise only survive as folklore —
dependency adoptions, compatibility calls, deliberate non-changes.

The CHANGELOG says *what* shipped. This file says *why*, so the next person
(often future-us) doesn't relitigate a call that already has an answer.

Newest first. One entry per decision: **Context / Decision / Rationale /
Consequences**.

---

## 2026-08-10 — Adopt pi SDK 0.84.1 in the lockfile

### Context

pi-fox declares the SDK as `peerDependencies: "*"`, so the version this repo is
actually built and tested against is whatever `package-lock.json` froze.
It froze `@earendil-works/pi-coding-agent` and `@earendil-works/pi-ai` at
**0.82.1** (typebox 1.1.38), while npm `latest` had moved to **0.84.1**.

That gap mattered for two reasons. pi ships breaking changes in *minor*
versions — 0.83.0 removed seven TypeBox APIs, 0.84.0 lists twelve breaking
changes — and with a `"*"` peer range every user installs whatever pi they
happen to have, not what we tested. And 0.82.1's dependency tree pulled
`brace-expansion@5.0.7` and `undici@8.5.0`, which `npm audit` flagged with three
high-severity advisories (GHSA-mh99-v99m-4gvg, GHSA-rgw5-rvv9-x895, and the
undici set). We carried no local mitigation for any of them: no `overrides`, no
`resolutions`, no patch file — the only occurrence of `brace-expansion` in the
whole worktree was the transitive lockfile entry.

The weekly `sdk-check` job exists to *detect* this drift, and deliberately does
not adopt the newest pi, because adoption is a decision. This is that decision.

### Decision

Refresh `package-lock.json` so the peer tree resolves to pi **0.84.1**. Leave
the `"*"` peer range in `package.json` alone. Ship **no source changes**, and
remove no workaround, because there was nothing to change or remove.

### Rationale

Every one of 0.84.0's breaking changes lands on API surface pi-fox does not
touch: model-registry and header transforms, OAuth `refreshToken(credentials,
signal)`, provider refresh `context.publish()`, JSON/RPC `message_update` event
shape, and the v4 lane-based `Session`/`SessionStorage`/`SessionRepo` rewrite
plus `FileSystem.renameFile()` — all of which concern harness embedders and
model-provider extensions. pi-fox uses `registerTool`, `registerCommand`,
`on("session_start"|"session_shutdown")`, `ctx.ui.*`, `AgentToolResult`,
`StringEnum`, and typebox `Type`. Diffing the extension type surface
(`dist/core/extensions/types.d.ts`) between 0.82.1 and 0.84.1 removed exactly
three lines, all in the custom-model-provider and OAuth blocks. The one
`@deprecated` marker in 0.84.1's extension types is `oauth.usesCallbackServer`,
which this repo never sets — so there is no deprecation to migrate off.

Keeping the peer range at `"*"` preserves `sdk-check`'s whole premise: it
installs `@latest` over the lockfile and type-checks, which only works while the
range stays open.

The brace-expansion advisory is fixed upstream in the 0.84 tree (5.0.9), so the
right move was to inherit the fix rather than pin a transitive dependency we
don't own.

### Consequences

- `npm audit` reports **0 vulnerabilities**, down from 4 (3 high). Verified by
  `npm ls brace-expansion --all` → 5.0.9 and `undici` → 8.9.0.
- The suite (85 tests) and `npx tsc --noEmit --skipLibCheck` both pass against
  0.84.1; all six `sdk-check` steps were run locally and are green.
- Top-level `typebox` resolves to 1.3.11 while pi pins 1.3.7. Both are 1.3.x and
  TypeBox registers its kind symbols via the global symbol registry, so schemas
  cross the copy boundary fine — but it is a divergence worth watching if schema
  validation ever misbehaves.
- The regenerated lockfile also moved `vite` 8.1.5 → 8.2.1 (transitive of
  vitest), which now prints a config-loader warning about `vitest.config.ts`
  using ESM syntax under `"type": "commonjs"`. Cosmetic; the run exits 0. Fixing
  it means renaming the config to `.mts`, left for a separate change.
- Users still install whatever pi they have. This pins what *we* test, not what
  they run.
