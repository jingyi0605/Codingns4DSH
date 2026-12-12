# Tasks - Custom Agent Roles and Delegation Integration

Status: Completed (Phase 1 + Phase 2)

## Status Legend

- `TODO`: Not started
- `IN_PROGRESS`: Actively being implemented
- `DONE`: Completed and verified (`[x]`)

---

## Phase 1: Contracts, Built-in Avatars, Host Store, AI Avatar Generator, and Prompt Injection

- [x] 1.1 Shared contracts and built-in role SVG avatars
  - Status: DONE
  - What this step does: Define `src/shared/contracts/agent-role.ts`, extend session/delegation/team contracts with optional role fields, add 12 original built-in SVG avatars under `assets/role-avatars/`, and include `assets/role-avatars/**` in `package.json`.
  - What you will see when done: Typed role contracts, slug/avatar validators, and packaged built-in role SVG icons.
  - Depends on: None
  - Read first: `requirements.md` Req 1–3, `design.md` §3.1
  - Main files:
    - `src/shared/contracts/agent-role.ts`
    - `src/shared/contracts/cli-adapter.ts`
    - `src/shared/contracts/agent-team.ts`
    - `src/shared/delegation-carrier.ts`
    - `src/shared/delegation-instruction.ts`
    - `assets/role-avatars/*.svg`
    - `package.json`
  - Explicitly out of scope: Remote catalog schemas or PeerHost routes.
  - Done criteria:
    1. All role contracts compile with strict TypeScript.
    2. Existing v1/v2 delegation carriers and session configs remain 100% compatible.
  - Verification: `pnpm run typecheck`

- [x] 1.2 Host RoleStore, frontmatter parser, SVG sanitizer, AI avatar generator, and HTTP avatar routes
  - Status: DONE
  - What this step does: Implement file-backed `RoleStore` (atomic writes, malformed-file skip, one-time localized seeding, `fs.watch` hot reload), custom avatar upload validation, `llm.text`-based AI SVG avatar generation with strict whitelist sanitization, `AgentRoleService`, and Host `agentRoles` feature module (`roles/*` RPC + `/api/codingns/roles/avatar/*` routes).
  - What you will see when done: Roles can be listed, fetched, saved, deleted, uploaded with custom images, and assigned AI-generated SVG avatars via Host RPC and HTTP routes.
  - Depends on: 1.1
  - Read first: `requirements.md` Req 1–2, `design.md` §2.2, §3.2, §3.5
  - Main files:
    - `src/host/roles/frontmatter.ts`
    - `src/host/roles/store.ts`
    - `src/host/roles/svg-sanitizer.ts`
    - `src/host/roles/avatar-generator.ts`
    - `src/host/roles/avatar-assets.ts`
    - `src/host/roles/service.ts`
    - `src/host/features/agent-roles.ts`
    - `src/host/features/types.ts`
    - `src/host/features/index.ts`
    - `src/host/index.ts`
  - Explicitly out of scope: Client UI components.
  - Done criteria:
    1. Unit tests verify atomic save/reload, malformed file tolerance, one-time seeding, upload validation, SVG sanitization, and AI avatar generation with fake `llm.text`.
  - Verification: `pnpm run typecheck` and `tests/agent-roles-host.spec.ts`

- [x] 1.3 Session prompt injection, immutable `roleSnapshot`, delegation rewrite/dispatch, and Team `spawn`
  - Status: DONE
  - What this step does: Support `includeSubagents` in `session-prompt-adapter.ts`, inject native DSH role instructions via `session.prompt-assembly`, inject external CLI role instructions (`developerInstructions` for Codex; Turn-1 `<codingns_role>` prefix for others), persist immutable `roleSnapshot` in `CodingNsCliSessionStore`, extend `@role` delegation rewrite/authorization/dispatch, and add optional `role` to Team `spawn`.
  - What you will see when done: Sessions, delegated subagents, and Team teammates created from a role receive role defaults, full instructions once/cleanly, and immutable role snapshots.
  - Depends on: 1.2
  - Read first: `requirements.md` Req 3 & 5, `design.md` §3.3, §3.4
  - Main files:
    - `src/dsh-capabilities/host/session-prompt-adapter.ts`
    - `src/host/cli-adapters/session-store.ts`
    - `src/host/cli-adapters/registry.ts`
    - `src/host/cli-adapters/feature.ts`
    - `src/host/cli-adapters/codex-driver.ts`
    - `src/host/cli-adapters/delegation-mention-rewrite.ts`
    - `src/host/cli-adapters/delegation-authorization.ts`
    - `src/host/cli-adapters/delegate-dispatch.ts`
    - `src/host/cli-adapters/native-team-subagent.ts`
    - `src/host/cli-bridge/dispatch.ts`
    - `src/host/cli-bridge/team-dispatch.ts`
  - Explicitly out of scope: Remote PeerHost delegation.
  - Done criteria:
    1. Native DSH root and subagent sessions receive role instructions via `session.prompt-assembly`.
    2. External CLI sessions inject instructions only once and preserve `roleSnapshot`.
    3. `@role` delegation and Team `spawn({ role })` resolve role config with `explicit > role > default`.
  - Verification: `pnpm run typecheck` and `tests/agent-roles-runtime.spec.ts`

---

## Phase 2: Client Roles Gallery, Live-Preview Editor, Composer Picker, `@role` Menu, and Session Badges

- [x] 2.1 Client Roles state store, sidebar global panel, badge gallery, and two-pane live-preview editor drawer
  - Status: DONE
  - What this step does: Build the Client Roles API/store, badge card component, two-pane live-preview editor drawer (built-in avatar grid, custom upload, AI avatar generator, accent colors, adapter/model/effort/service-tier config, Markdown editor, copy AI create/optimize prompts), Roles gallery page, client i18n keys (`zh-CN` & `en-US`), and register `agentRolesFeature` in `CLIENT_FEATURES`.
  - What you will see when done: A **Roles** entry in the global sidebar (or management panel fallback) opening the badge gallery and live-preview role editor.
  - Depends on: 1.2
  - Read first: `requirements.md` Req 4, `design.md` §2.1, §2.2
  - Main files:
    - `src/client/roles/api.ts`
    - `src/client/roles/store.ts`
    - `src/client/roles/role-badge-card.ts`
    - `src/client/roles/role-editor-drawer.ts`
    - `src/client/roles/roles-page.ts`
    - `src/client/features/agent-roles.ts`
    - `src/client/features/index.ts`
    - `src/client/locales/agentRoles.ts`
    - `src/client/locale.ts`
  - Explicitly out of scope: Remote catalog tab.
  - Done criteria:
    1. Gallery supports create, edit, duplicate, delete, start session, and copy AI prompts.
    2. Editor supports built-in avatars, custom image upload, and AI avatar generation with live preview.
    3. `pnpm run i18n:check` passes.
  - Verification: `pnpm run typecheck`, `pnpm run i18n:check`, and `tests/agent-roles-client.spec.ts`

- [x] 2.2 Composer Agent picker Roles section, `@role` / `/delegate` picker, and workspace session row role avatars
  - Status: DONE
  - What this step does: Add a top **Roles** group (with search when total items > 8) to the composer Agent picker in `cli-slots.ts`, surface Roles above Agents in `@` / `/delegate` (`delegate-command.ts`, `delegate-plan.ts`, `delegate-ui-dom.ts`), propagate `roleSnapshot` through `session-adapter-cache.ts`, and render role avatars on workspace sidebar rows in `workspace-session-logo-dom.ts`.
  - What you will see when done: Users can start a session directly from a Role in the composer, delegate via `@Role` or `/delegate`, and see role avatars in the workspace session list.
  - Depends on: 1.3, 2.1
  - Read first: `requirements.md` Req 4 & 5, `design.md` §2.1
  - Main files:
    - `src/client/cli-slots.ts`
    - `src/client/session-adapter-cache.ts`
    - `src/client/workspace-session-logo-dom.ts`
    - `src/client/delegate-plan.ts`
    - `src/client/delegate-command.ts`
    - `src/client/delegate-ui-dom.ts`
  - Explicitly out of scope: Desktop-specific private patches.
  - Done criteria:
    1. Selecting a Role in composer pre-fills adapter/model/effort/serviceTier and persists `roleSlug` + `roleSnapshot` without mutating global adapter preferences.
    2. `@Role` inserts a v3 carrier and renders its avatar chip.
    3. Sidebar session rows display `roleSnapshot` avatar and fall back cleanly to adapter icons.
  - Verification: Full verification suite (`pnpm run typecheck`, `pnpm run version:check`, `pnpm run capability:check`, `pnpm run i18n:check`, `pnpm test`).
