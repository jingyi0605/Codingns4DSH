# spec023 - Custom Agent Roles and Delegation Integration

This specification defines the **Custom Agent Roles** (`agentRoles`) module for `Codingns4DSH`, inspired by `BytePioneer-AI/codex-host` and natively tailored to `dsh-codingns`'s capability boundaries, external CLI adapters, delegation pipeline, and native DSH Agent Team.

## Documents

- [requirements.md](./requirements.md): Business goals, scope boundaries (Phase 1 + Phase 2), functional requirements, and non-functional requirements.
- [design.md](./design.md): Data model, file-backed `RoleStore`, built-in/uploaded/AI-generated avatars, prompt-injection lifecycle, delegation (`@role` / `/delegate`) and Team `spawn` integration, and Client UI architecture.
- [tasks.md](./tasks.md): Executable phased task checklist with file paths, dependencies, and verification commands.
- [docs/README.md](./docs/README.md): Supplementary notes directory.

## Key Design Decisions

1. **Declarative File-Backed Storage**: Global Markdown files with YAML frontmatter under `${CODINGNS4DSH_STATE_DIR || ~/.config/codingns4dsh}/roles/<slug>.md`, atomic temp+rename writes, malformed-file isolation, 120ms debounced directory watching, and one-time localized seeding (`.initialized.json`) of 3 editable/deletable default roles (`lead`, `reviewer`, `researcher`).
2. **Three Avatar Sources**:
   - **Built-in Avatars**: Original packaged vector SVG avatars in `assets/role-avatars/` served via `HostConnectionFetch` (`/api/codingns/roles/avatar/builtin/<id>.svg`).
   - **Custom Image Upload**: PNG / JPEG / WebP up to 2 MiB with magic-byte validation, saved under `${stateDir}/role-avatars/<uuid>.<ext>` and served with `Content-Security-Policy: sandbox; default-src 'none'` and `X-Content-Type-Options: nosniff`.
   - **AI Direct Avatar Generation**: Uses DSH's native `llm.text` capability (`createNativeLlmTextAdapter`) to generate an original role portrait/emblem SVG from the role's name, description, accent color, and optional style prompt; strictly sanitized by a Host whitelist sanitizer before saving as `custom:<uuid>.svg` and always rendered via `<img>`.
3. **Immutable `roleSnapshot` & Clean Prompt Injection**:
   - Sessions store an immutable `roleSnapshot` (`{ slug, name, avatar, accentColor }`) so later edits or deletions never break historical sessions.
   - Native DSH (`adapterId: 'dsh'`) sessions inject role instructions via `session.prompt-assembly` (including subagent/Team sessions).
   - External CLI sessions pass `roleInstructions` to `codex-driver.ts` (`developerInstructions`) or prepend `<codingns_role ...>` once on Turn 1 (tracked via `roleInstructionsDelivered`) without polluting subsequent turns or user bubbles.
4. **Full Phase 1 + Phase 2 Scope**:
   - Composer Agent picker with a top **Roles** section (pre-filling adapter/provider/model/effort/serviceTier without mutating global adapter preferences).
   - Dedicated **Role Management** (`角色管理`) section in DSH Settings (`settings.section`, `order: 32`, directly below `凭据管理`) with badge gallery, usage guide, adapter filter, two-pane live-preview editor modal, avatar upload, AI avatar generator, and localized AI prompt copy helpers (does not occupy main sidebar vertical space).
   - Sidebar session rows display `roleSnapshot` avatars when bound.
   - Lightweight `@role` / `/delegate` carrier `v3` rewrite + child session dispatch and native DSH Team `spawn({ role })` integration.
