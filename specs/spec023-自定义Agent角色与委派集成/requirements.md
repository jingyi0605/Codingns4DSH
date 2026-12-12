# Requirements - Custom Agent Roles and Delegation Integration

Status: Approved

## Overview

Users frequently reuse the same agent personas (such as Lead Engineer, Adversarial Code Reviewer, Researcher, Frontend Designer, or Security Auditor) across workspaces, standalone chats, delegated subtasks, and DSH Agent Teams. Today, `dsh-codingns` only lets users select raw adapters (`dsh`, `codex`, `claude-code`, etc.) and manually retype persona instructions every session.

This specification introduces a first-class **Custom Agent Roles** (`agentRoles`) module that layers reusable persona identity, visual avatars (built-in, uploaded, or AI-generated), execution presets (`adapterId`, optional `providerId`, `modelId`, `effortId`, `serviceTierId`), and arbitrarily long Markdown instructions on top of all supported DSH native and external CLI adapters.

## Glossary

- **System**: The `Codingns4DSH` plugin (Host + Client).
- **Role (`AgentRole`)**: A global, reusable persona stored as a Markdown file with YAML frontmatter (`<slug>.md`).
- **Role Snapshot (`SessionRoleSnapshot`)**: An immutable subset (`slug`, `name`, `avatar`, `accentColor`) copied onto a session record at creation time.
- **Role Store**: The Host-side file persistence, validation, seeding, and directory-watching service under `${stateDir}/roles/`.
- **AI Avatar Generator**: The Host-side service that generates a strictly sanitized vector SVG avatar from role metadata via `llm.text`.

## Scope

### In Scope (Phase 1 + Phase 2)

- Declarative global Role storage (`<slug>.md`), atomic write, malformed-file tolerance, hot reload, and one-time localized seeding.
- Built-in SVG avatar set (`assets/role-avatars/`), custom PNG/JPEG/WebP upload (<= 2 MiB, magic-byte checked), and AI direct SVG avatar generation via `llm.text` with strict Host sanitization.
- Host `agentRoles` feature module, `roles/*` RPC namespace, and `HostConnectionFetch` avatar routes.
- Session creation & prompt injection for native DSH (`session.prompt-assembly`, including subagents/teammates) and external CLI adapters (`developerInstructions` for Codex; Turn-1-only `<codingns_role>` prefix for other drivers), plus immutable `roleSnapshot` persistence.
- Composer Agent picker **Roles** section, sidebar **Roles** gallery & live-preview editor drawer, and sidebar session row role avatars.
- Lightweight `@role` / `/delegate` carrier v3, Host delegation mention rewrite, subagent bridge dispatch by `role`, and native Team `spawn` with `role`.

### Out of Scope (Deferred to Phase 3)

- Remote curated role registry (`roles-catalog.json`), multi-CDN mirroring, and anonymous like counters.
- Remote PeerHost role proxying across machines.
- Standalone offline CLI (`bin/codingns-role.mjs`).

## Functional Requirements

### Requirement 1: Declarative Global Role Storage and Hot Reload

**User Story:** As a developer, I want roles stored as readable Markdown files with YAML frontmatter so I can edit them via UI, text editor, or AI agents without risking data corruption.

#### Acceptance Criteria

1. WHEN a user saves a role THEN System SHALL write `${stateDir}/roles/<slug>.md` atomically using a temporary file and rename, preserving exact frontmatter metadata and arbitrarily long Markdown instructions.
2. WHEN one `.md` file in `${stateDir}/roles/` has invalid frontmatter or missing required fields THEN System SHALL skip the malformed file, record a diagnostic warning, and still return all valid roles.
3. WHEN the roles directory is initialized for the first time with no `.initialized.json` marker THEN System SHALL seed 3 editable/deletable built-in roles (`lead`, `reviewer`, `researcher`) localized to `zh`/`en` and write `.initialized.json`; subsequent restarts MUST NOT resurrect deleted or edited defaults.
4. WHEN a role file is created, modified, or deleted on disk or via RPC THEN System SHALL debounce file events and emit a `roles/changed` update so open UI surfaces refresh cleanly.

### Requirement 2: Built-in, Uploaded, and AI-Generated Avatars

**User Story:** As a user creating specialized roles, I want to choose from built-in avatars, upload my own image, or generate a role avatar directly with AI.

#### Acceptance Criteria

1. WHEN a user opens the role editor THEN System SHALL provide a curated built-in avatar gallery (`builtin:<id>`) bundled with the package and served via Host HTTP routes with `X-Content-Type-Options: nosniff`.
2. WHEN a user uploads a custom avatar image THEN System SHALL validate the 2 MiB size cap and PNG/JPEG/WebP magic bytes, save it under `${stateDir}/role-avatars/<uuid>.<ext>`, and serve it with `Content-Security-Policy: sandbox; default-src 'none'` and `X-Content-Type-Options: nosniff`.
3. WHEN a user triggers AI avatar generation with role name/description/accent color and optional style prompt THEN System SHALL call the Host's configured native `llm.text` model, extract and strictly sanitize the SVG (allowing only safe geometry/gradient tags and attributes, stripping scripts, event handlers, foreignObject, and external URLs), persist it as `custom:<uuid>.svg`, and return the avatar identifier.
4. WHEN no native `llm.text` model is available or generation returns invalid/unsafe output THEN System SHALL return a structured error without modifying existing role files or avatars.

### Requirement 3: Session Binding, Precedence, and Clean Prompt Injection

**User Story:** As a user starting a session from a role, I want the role's adapter/model defaults and persona instructions applied cleanly without cluttering my chat messages or mutating past sessions when I later edit the role.

#### Acceptance Criteria

1. WHEN a user selects a role for a new session THEN System SHALL pre-fill `adapterId`, optional `providerId`, `modelId`, `effortId`, and `serviceTierId` without overwriting global `agentAdapterPreferences`, while honoring explicit per-session overrides (`explicit > role > adapter default`).
2. WHEN a native DSH (`adapterId: 'dsh'`) session bound to a role runs (including delegated subagents and Team teammates) THEN System SHALL inject the role's Markdown instructions as a dedicated section via `session.prompt-assembly`.
3. WHEN an external CLI session bound to a role runs its first turn THEN System SHALL deliver role instructions via `developerInstructions` (for Codex) or a Turn-1-only `<codingns_role slug="..." name="...">...</codingns_role>` prefix (for other drivers), mark `roleInstructionsDelivered: true`, and MUST NOT re-inject on subsequent turns or resume.
4. WHEN a session is bound to a role THEN System SHALL persist an immutable `roleSnapshot` (`slug`, `name`, `avatar`, `accentColor`) on the session record so later role edits or deletions do not break existing sessions.

### Requirement 4: Client Roles Gallery, Live-Preview Editor, Picker, and Session Badges

**User Story:** As a user, I want a dedicated Roles page to manage role cards and pick roles side-by-side with agents in the composer.

#### Acceptance Criteria

1. WHEN `agentRoles` is installed THEN System SHALL register a dedicated **Role Management** (`角色管理`) section in DSH Settings directly below **Credentials** (`凭据管理`, without occupying main sidebar vertical space), displaying role badge cards with search, adapter filter, usage guide, create, edit, duplicate, delete, and copy-AI-prompt actions in localized Chinese and English.
2. WHEN a user opens the role editor THEN System SHALL render a two-pane inspector with a live badge preview, built-in avatar grid, custom upload button, AI avatar generator controls, 6 accent color choices, execution adapter/model/effort/service-tier selectors, and Markdown instructions editor.
3. WHEN a user opens the composer Agent selector THEN System SHALL display a **Roles** group above raw Agents (with search filtering when total items > 8).
4. WHEN a session has a `roleSnapshot` THEN System SHALL render the role's avatar in the workspace sidebar session row, falling back to the adapter icon when no role is bound.

### Requirement 5: Lightweight `@role` Delegation and Native Team `spawn`

**User Story:** As a user orchestrating multiple agents, I want to mention `@Role` in delegation or let a Team Lead spawn teammates by role slug without bloating the parent conversation context.

#### Acceptance Criteria

1. WHEN a user opens `@` or `/delegate` in the composer THEN System SHALL list Roles above raw Agents and insert a lightweight v3 delegation carrier containing `roleSlug` (not the full role instructions).
2. WHEN the Host rewrites a parent message containing a role delegation carrier THEN System SHALL include only the role's short description and `roleSlug` in the parent instruction and authorize that role target for the turn.
3. WHEN a child session is dispatched via `agent_subagent`, `/delegate`, or Team `spawn` with a `role` slug THEN System SHALL resolve the role on Host, apply `explicit override > role > default` precedence, freeze `roleSnapshot` on the child session, and deliver the role's full instructions to the child session.
4. WHEN existing v1/v2 delegation carriers or role-less sessions are used THEN System SHALL preserve 100% backwards compatibility.

## Non-Functional Requirements

- **Performance**: Role listing reads cached/watched state in < 20ms; avatar HTTP routes validate filenames in O(1) without directory traversal.
- **Security**: Strict slug regex (`/^[a-z0-9][a-z0-9-]{0,63}$/`), strict avatar filename whitelist (`/^[a-zA-Z0-9_-]{1,64}\.(png|jpg|jpeg|webp|svg)$/`), SVG whitelist sanitizer, sandboxed CSP headers, and `<img>`-only rendering on Client.
- **Compatibility**: Follows `FeatureRegistry` + `DshCapabilityId` rules (`AGENTS.md`); no DSH version `if` branches in business code; all optional DSH capabilities degrade gracefully.
