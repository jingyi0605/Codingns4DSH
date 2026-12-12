# Design - Custom Agent Roles and Delegation Integration

Status: Approved

## 1. Overview

### 1.1 Goals

- Provide a file-backed, hot-reloading **Custom Agent Roles** subsystem cleanly separated into `shared/`, `host/`, and `client/` layers.
- Support three avatar modes: packaged built-in SVGs, validated user image uploads (PNG/JPEG/WebP), and Host-sanitized AI-generated SVG avatars via `llm.text`.
- Deliver role instructions cleanly across both native DSH sessions (`session.prompt-assembly`) and external CLI adapters (`developerInstructions` / Turn-1 `<codingns_role>` prefix) while freezing an immutable `roleSnapshot` per session.
- Integrate seamlessly with the composer Agent picker, sidebar Roles global panel, sidebar session row logos, `@role` / `/delegate` workflows, and native DSH Agent Team `spawn`.

### 1.2 Requirements Coverage

- `requirements.md` Requirements 1–5 and Non-Functional Requirements.

### 1.3 Technical Constraints

- Runtime: Node.js >= 24.9.0, TypeScript ESM (`"type": "module"`), React 19 client bundle via `tsdown`.
- Dependencies: Zero new npm packages required (implement strict YAML frontmatter parser/serializer + SVG sanitizer + atomic writes using Node built-ins).
- DSH Compatibility: Use existing capability boundaries (`session.prompt-assembly`, `llm.text`, `sidebar.global-panel`, `subagent.continuable`, `agent-team.*`); never scatter DSH version checks in business modules.

## 2. Architecture

### 2.1 System Structure

```
[Client UI]
  ├── Sidebar Global Panel: Roles Gallery + Two-Pane Editor Drawer (src/client/roles/)
  ├── Composer Agent Picker: Roles group above raw Agents (src/client/cli-slots.ts)
  ├── Composer @ / /delegate: Role options -> v3 carrier (src/client/delegate-command.ts)
  └── Workspace Session Rows: Role avatar badge (src/client/workspace-session-logo-dom.ts)
          │ RPC: roles/*, cli/*  &  HTTP: /api/codingns/roles/avatar/*
          ▼
[Host Runtime]
  ├── Feature: agentRoles (src/host/features/agent-roles.ts)
  │     ├── RoleStore (src/host/roles/store.ts) -> ${stateDir}/roles/<slug>.md
  │     ├── AvatarStore & HTTP routes (src/host/roles/avatar-assets.ts)
  │     └── AI SVG Avatar Generator (src/host/roles/avatar-generator.ts -> llm.text)
  ├── Feature: cliAdapters (src/host/cli-adapters/feature.ts)
  │     ├── Native DSH prompt assembly (session.prompt-assembly, incl. subagents)
  │     ├── External CLI Turn-1 role injection + codex developerInstructions
  │     └── Delegation rewrite & dispatch (delegation-mention-rewrite.ts, dispatch.ts)
  └── Team Dispatcher (src/host/cli-bridge/team-dispatch.ts) -> spawn({ role })
```

### 2.2 Module Responsibilities

| Module | Responsibility |
| --- | --- |
| `src/shared/contracts/agent-role.ts` | Schemas, constants, slug/avatar validation, `AgentRole`, `SessionRoleSnapshot`, RPC payloads, avatar URL helpers |
| `src/host/roles/frontmatter.ts` | Safe YAML frontmatter parse & stringify for role `.md` files (no external `yaml` package needed) |
| `src/host/roles/store.ts` | Atomic read/write/delete, malformed-file tolerance, one-time localized seeding, `fs.watch` hot reload |
| `src/host/roles/svg-sanitizer.ts` | Whitelist-only SVG sanitizer + size check for AI-generated avatars |
| `src/host/roles/avatar-generator.ts` | Uses `NativeLlmTextAdapter` (`llm.text`) to generate role SVG portraits and persist validated `custom:<uuid>.svg` |
| `src/host/roles/avatar-assets.ts` | Serves `/api/codingns/roles/avatar/builtin/<id>.svg` and `/api/codingns/roles/avatar/custom/<file>` via `HostConnectionFetch` |
| `src/host/roles/service.ts` | High-level `AgentRoleService` facade exposed on `CodingNsHostServices.agentRoles` |
| `src/host/features/agent-roles.ts` | Host `FeatureModule` registering `roles/*` RPC namespace, avatar HTTP routes, and watcher lifecycle |
| `src/client/roles/` | Client role cache (`store.ts`), API client (`api.ts`), gallery (`roles-page.ts`), editor drawer (`role-editor-drawer.ts`), badge card (`role-badge-card.ts`) |
| `src/client/features/agent-roles.ts` | Client `FeatureModule` registering `sidebar.global-panel` (with `ManagementPanelHost` fallback) |

## 3. Components and Interfaces

### 3.1 Data Structures

#### 3.1.1 `AgentRole` & `SessionRoleSnapshot` (`src/shared/contracts/agent-role.ts`)

| Field | Type | Required | Constraints / Notes |
| --- | --- | --- | --- |
| `slug` | `string` | Yes | `/^[a-z0-9][a-z0-9-]{0,63}$/u`, unique filename stem |
| `name` | `string` | Yes | Non-empty trimmed string (<= 80 chars) |
| `description` | `string` | Yes | Short summary (<= 500 chars), used in cards and parent delegation hints |
| `avatar` | `RoleAvatar` | Yes | `builtin:<id>` or `custom:<safe-filename>` |
| `accentColor` | `RoleAccentColor` | Yes | `'stone' \| 'rose' \| 'mist' \| 'sage' \| 'amber' \| 'aqua'` |
| `adapterId` | `string` | Yes | `'dsh'` or any external CLI adapter ID |
| `providerId` | `string` | No | Optional native DSH provider ID (only meaningful when `adapterId === 'dsh'`) |
| `modelId` | `string` | No | Optional model ID (<= 512 chars, no control chars) |
| `effortId` | `string` | No | Optional reasoning effort ID |
| `serviceTierId` | `string` | No | Optional service tier ID (`'priority'`, `'default'`, etc.) |
| `instructions` | `string` | Yes | Markdown body (<= 100,000 chars) |
| `updatedAt` | `string` | Yes | ISO-8601 timestamp |

`SessionRoleSnapshot`: `{ readonly slug: string; readonly name: string; readonly avatar: RoleAvatar; readonly accentColor: RoleAccentColor }`.

#### 3.1.2 Session Record Extensions (`src/shared/contracts/cli-adapter.ts`)

Add optional fields to `CodingNsCliSessionConfig`:
- `roleSlug?: string`
- `roleSnapshot?: SessionRoleSnapshot`
- `roleInstructionsDelivered?: boolean`

Add optional field to `CodingNsSessionAdapterBinding`:
- `roleSnapshot?: SessionRoleSnapshot`

Add optional field to `CodingNsCliTurnInput`:
- `roleInstructions?: string`

#### 3.1.3 Delegation Carrier v3 (`src/shared/delegation-carrier.ts`)

Preserve v1 (`<!--codingns:delegate:v1:adapterId:label-->`) and v2 (`<!--codingns:delegate:v2:adapterId:modelId:label-->`).
Add v3 for role mentions:
- `<!--codingns:delegate:v3:role:encodeURIComponent(roleSlug):encodeURIComponent(label)-->`
- `DelegationCarrier` gains optional `readonly roleSlug?: string` (`version: 1 | 2 | 3`, where v3 has `adapterId: ''` until Host resolves the role).

### 3.2 Host RPC Surface (`roles/*`)

- `roles/list` -> `{ roles: readonly AgentRole[]; diagnostics: readonly RoleFileDiagnostic[]; directory: string; revision: number }`
- `roles/get` (`{ slug }`) -> `{ role: AgentRole | null }`
- `roles/save` (`SaveAgentRoleInput`) -> `{ role: AgentRole }`
- `roles/delete` (`{ slug }`) -> `{ deleted: boolean }`
- `roles/avatar/upload` (`{ filename: string; dataBase64: string }`) -> `{ avatar: CustomRoleAvatar; url: string }`
- `roles/avatar/generate` (`{ name: string; description?: string; accentColor: RoleAccentColor; stylePrompt?: string; model?: NativeLlmModel }`) -> `{ avatar: CustomRoleAvatar; url: string }`

HTTP routes via `HostConnectionFetch`:
- `GET/HEAD /api/codingns/roles/avatar/builtin/<id>.svg` (strict whitelist from `BUILTIN_ROLE_AVATAR_IDS`, `Cache-Control: private, max-age=3600`, `X-Content-Type-Options: nosniff`)
- `GET/HEAD /api/codingns/roles/avatar/custom/<filename>` (strict regex validation, `Content-Security-Policy: sandbox; default-src 'none'`, `X-Content-Type-Options: nosniff`)

### 3.3 Prompt Injection & `session.prompt-assembly` Fix

1. **`src/dsh-capabilities/host/session-prompt-adapter.ts`**:
   - Add optional `{ readonly includeSubagents?: boolean }` parameter to `SessionPromptAdapter.install(transform, options?)` (default `false` so `session-prompt-translation.ts` keeps exact existing behavior!).
   - Role prompt assembly calls `adapter.install(transform, { includeSubagents: true })` so root sessions, delegated subagents, and Team teammates bound to native DSH (`adapterId: 'dsh'`) all receive their role instructions cleanly as a dedicated `{ name: 'codingns-role', text: formatRoleInstructions(role) }` section.
2. **External CLI Adapters (`src/host/cli-adapters/feature.ts`)**:
   - When `config.roleSlug` is set and `config.roleInstructionsDelivered !== true`:
     - Resolve `role = agentRoles.get(config.roleSlug)`.
     - Freeze `roleSnapshot` on the session record if not already frozen.
     - For `codex`: pass `roleInstructions: formatRoleInstructions(role)` in `CodingNsCliTurnInput`, appended to `developerInstructions` in `codex-driver.ts`.
     - For all other external adapters: prepend `formatRoleInstructions(role)` before `effectiveUserPrompt` on Turn 1 (`!hasBoundProviderSession && !turnInput.peerInput && !turnInput.stepContinuation`).
     - Persist `roleInstructionsDelivered: true` once the turn is admitted.

### 3.4 Delegation & Team `spawn` Resolution

1. **`delegation-mention-rewrite.ts`**:
   - Accepts optional `resolveRole?: (slug: string) => AgentRole | undefined`.
   - When a v3 role carrier is found, resolves the role, validates its bound `adapterId` is installed and enabled, authorizes `(adapterId, modelId, roleSlug, effortId, serviceTierId)` in `delegation-authorization.ts`, and emits a concise parent instruction line: `- role:${role.slug} (${role.name}, adapter: ${role.adapterId}, summary: ${role.description})`.
2. **`dispatch.ts` & `delegate-dispatch.ts`**:
   - Accepts optional `role?: string` on bridge/delegate requests.
   - Resolves role config with precedence `explicit request > role config > adapter default`, passes `{ modelId, effortId, serviceTierId, roleSlug, roleSnapshot }` through `enqueueTeamSubagentSelection` into `prepareContinuable` (external) and directly onto the native `dsh` child session record.
3. **`agent-team.ts` & `team-dispatch.ts`**:
   - Adds optional `role: { type: 'string', description: 'Optional CodingNS role slug; fills adapter, model, effort, and role instructions.' }` to `teamToolSchema`.
   - In `CodingNsTeamDispatcher.spawn()`, if `input.role` is specified, resolves the role via `agentRoles.get(roleSlug)`, applies `explicit input > role config`, binds `roleSlug` + `roleSnapshot` onto the spawned teammate (both native `dsh` via `nativeCreations` and external via `enqueueTeamSubagentSelection`).

### 3.5 AI Avatar Generator Security (`svg-sanitizer.ts`)

- Accepts raw LLM output, strips optional markdown code fences, extracts `<svg ...>...</svg>`.
- Validates size <= 64 KiB and rejects `<script`, `<foreignObject`, `<iframe`, `<object`, `<embed`, `<image`, `<use`, `<style`, `<animate`, `on[a-z]+=`, `javascript:`, `vbscript:`, `data:`, `http:`, `https:`.
- Re-parses tags against a strict allowlist (`svg`, `g`, `path`, `circle`, `ellipse`, `rect`, `polygon`, `polyline`, `line`, `defs`, `linearGradient`, `radialGradient`, `stop`, `clipPath`, `title`) and attribute allowlist (geometry, colors, `viewBox`, `fill`, `stroke`, `opacity`, `transform`, `id`, `clip-path="url(#...)"`, `fill="url(#...)"`), guaranteeing safe output.
