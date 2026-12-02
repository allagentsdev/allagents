# Untracked skill verification

The [current repository prompt recording](./repository-prompt/README.md) shows the empty prompt, input examples, validation and preview at `c9ea843`.

The [manual source recording and verification report](./manual-source/README.md) covers the shortened Reinstall action at feature commit `aed3c5f`. The [earlier Skills menu recording](./skills-menu/README.md) verifies lock-file source suggestions, linked destinations, and update behavior at `97d8b48`.

## Earlier Resources menu recording

[Play or download the MP4](./untracked-resources.mp4). This 48-second recording follows the built CLI from the main menu through project inventory, hook and instruction details, skill selection, source correction, cancellation, confirmed reinstall, and the refreshed inventory.

## Fixture and verification

Built with `bun run build` at the feature implementation in PR #644 (a6e7316). The additional test-only commit 2d764e5 leaves the runtime identical. Launched `dist/index.js` with agent-tui in an isolated temporary project and HOME. Git URL rewriting mapped demo/review to a local fixture repository. A fixture Git wrapper delayed clones by three seconds to make preview preparation and install progress visible.

The project had an AGENTS.md, a Copilot hook, an independent Cursor skill, a foreign skills lock, and two paths for a shared skill. The Claude client linked to the canonical skill, which in turn linked to an external directory. The foreign lock supplied a suggested source. The preview listed added, replaced, and removed files and the links that would change. Declining preserved the links. After confirmation the shared skill was tracked and the independent copy remained untracked.

Ran `dist/index.js --json resource list`, advanced the local Git remote, and ran `dist/index.js skill update --scope project --yes`. One skill updated. The installed SKILL.md matched the advanced remote. SHA-256 comparisons confirmed the foreign lock, instructions, hook, independent Cursor skill, both original external files, and a user command with a new upstream namesake retained their original contents.

The captures directory contains the real PTY text and corresponding rendered frames. The timing file specifies their durations. FFmpeg encoded H.264 at 1456 × 900 in yuv420p, decoded every frame without errors, and produced the final frame for visual inspection.
