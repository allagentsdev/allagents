# Show untracked resources and reinstall selected skills

A user inspecting a workspace should be able to see a skill installed by another tool, understand which clients see it, and choose to reinstall it through AllAgents. The same inventory should show hooks and instructions. Vercel's [skills list implementation](https://github.com/vercel-labs/skills/blob/main/src/list.ts) uses the label `untracked` for a discovered skill without a matching lock entry.

## 1. Build a read-only inventory

Resolve the selected project, user or profile destinations through the existing client path logic. Enumerate recognized resources in those destinations. Start with skill directories containing SKILL.md, supported hook declarations and client-recognized instruction files. Read hook declarations as data. Limit discovery to documented client locations.

Return each resource's kind, display name, scope, path, visible clients and `trackingStatus` (`tracked` or `untracked`). Derive the status from AllAgents ownership evidence for that destination using the [sync state](../../src/core/sync-state.ts) and applicable profile records. A foreign lock entry can suggest a source. A matching name, a profile reference, or the presence of an AllAgents-owned parent directory alone cannot establish ownership. If ownership data is unreadable, surface the diagnostic and disable adoption there until resolved.

Keep discovery and identity specific to each resource kind. A skill comprises a directory, an instruction can be a file, and an individual hook can live inside a shared settings file. Report tracking at the granularity the client integration can prove. Group paths that resolve to the same resource within scope and retain their client aliases. Keep independent same-name copies distinct.

## 2. Expose it through the CLI and TUI

Use the inventory in the installed-resource view. Label externally discovered rows `untracked` and show kind, location and scope in details. Keep skill list focused on skills. Offer the broader inventory through the TUI and a proposed `allagents resource list` command with structured JSON, leaving existing JSON and redirected-output contracts intact. Enumerating resources must leave workspace, sync state and client files untouched.

## 3. Reinstall an explicitly selected skill

Offer **Reinstall with AllAgents** on an untracked skill. Prefill a source when a foreign lock entry identifies it, otherwise ask the user to choose one. Resolve the exact skill and preview the source, target scope, affected client paths and full directory differences, including local-only files. Explain when another installer still records the skill. Preserve its lock file.

Use the [skill add workflow](../../src/cli/commands/plugin-skills.ts) after explicit confirmation. Recheck the destination before committing changes. For a shared or externally owned symlink target, show which link would change and preserve the external target. If the install path cannot do this safely, report the conflict and leave the skill in place. On cancellation or failure preserve the previous content and tracking state. A successful reinstall should appear once as tracked and participate in normal updates.

Initially offer inspection for hooks and instructions. Enable adoption for either kind once its integration can preview and apply the exact change without claiming sibling entries or losing user edits. For Copilot hooks, preserve the aggregate and sibling-file boundary in [ADR 0001](../decisions/0001-project-plugin-hooks.md). Skip a new ADR for this plan. Revisit if a later design changes that boundary or introduces a persistent ownership format.

## 4. Verify through the built surfaces

- Build with Bun. In isolated project and home directories, create a managed skill, an external skill linked into two clients, an independent same-name copy, a local instruction file and a user hook beside a managed aggregate.
- Inspect CLI text, JSON and TUI details. Verify scope isolation, correct labels, shared paths grouped, independent copies separate and byte-identical files and state after listing.
- Exercise source selection, local edits, cancellation, a destination changed after preview, and an install failure. Verify recovery and retry without stale tracking or lost files.
- Complete one confirmed reinstall. Run list and update again, check the recorded source and verify all sibling resources, external link targets and foreign lock entries.
- Add focused ownership and output-contract regressions, update the CLI reference, and capture built TUI evidence under the repository verification workflow.
