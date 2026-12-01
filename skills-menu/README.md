# Reinstall an untracked skill from Skills

The [45.5-second MP4](./skills-menu.mp4) starts at the main menu, opens **Skills**, and finishes with a CLI listing of the tracked skill beside the remaining untracked resources. The recording uses the built CLI from feature commit `97d8b48`.

## Isolated fixture

The project started without an AllAgents workspace file or any tracked skills. A project lock file identified the upstream for a shared review skill. Claude linked to the canonical skill, which initially linked to a directory outside the project. Cursor had its own copy under the same name. The project also contained a user-authored AGENTS.md, a Copilot hook and a Claude command. A temporary home directory isolated user configuration and caches. A Git URL rewrite pointed demo/review at a local repository. A two-second delay in the fixture Git wrapper made clone progress visible.

## TUI verification

Built with `bun run build` and ran `dist/index.js` from the fixture project using agent-tui at 110 columns by 30 rows. Selecting Skills listed both untracked copies, including in the absence of an AllAgents project. Selecting the shared copy showed its clients, paths and suggested source. Entering a missing local source returned to the skill detail with a correction message.

The suggested source produced a preview with both client destinations, both links and all three file differences. Declining retained the external link, original contents and absence of a workspace declaration. Confirming showed installation progress and returned to Skills. The remaining untracked row pointed to Cursor. Toggle installed skills showed the enabled project review skill.

Back returned from the detail to Skills and from Skills to the main menu. Ctrl+C at the source or confirmation prompt returned to detail. Ctrl+C at detail returned to Skills, and Ctrl+C at Skills returned to the main menu.

## CLI and filesystem verification

- Ran `dist/index.js --json resource list --scope project` before reinstall, after confirmation, and after update. The [before](./before.json) and [after](./after.json) snapshots show that the independent skill, hook and instructions retained untracked status. The two shared skill paths became one tracked resource.
- Verified the managed skill appears in `dist/index.js skill list --scope project`. Advanced the local upstream by changing SKILL.md and adding a command with the same filename as the user's existing command. Running `dist/index.js skill update --scope project --yes` [reported one update](./update.txt). The installed SKILL.md matched the updated source.
- Compared SHA-256 hashes of the original external files, foreign lock, independent Cursor copy, instructions, hook and user-owned command. All seven [matched](./unchanged.txt). The [final inventory](./updated.json) and the last frame show the two ownership states after the update.

The [captures](./captures) contain the real PTY snapshots rendered into the video with [per-screen durations](./timing.txt). FFmpeg encoded H.264, 1240 × 688, 24 fps, yuv420p. Full decoding completed successfully and the decoded final frame was inspected. Both agent-tui sessions were stopped. The fixture was discarded after publication.
