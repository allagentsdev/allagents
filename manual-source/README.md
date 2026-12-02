# Manually enter a source to reinstall an untracked skill

[Play or download the MP4](./reinstall.mp4). The built AllAgents CLI at commit `aed3c5f` shows the **Reinstall** action, an empty source prompt, recovery after a missing source, and the enabled skill after confirmation.

## Fixture

Launched `dist/index.js` in a temporary project with a separate home and XDG directories. The project had one manually created Claude skill named review, one hook and one instruction file. Both the project and user scopes had no Skills CLI lock file. The project initially had no AllAgents configuration. Git URL rewriting mapped the manually entered `demo/review` to a local repository. A two-second delay in the fixture Git wrapper held the clone progress screen long enough to capture.

## Observed behavior

1. **Main menu → Skills → review · untracked** showed the project path, client and **Reinstall** action. The source prompt started empty.
2. Entering `./missing-review` showed a missing-path message and returned to the skill detail. Local files stayed intact and no workspace declaration was created.
3. Manually entering `demo/review` located the skill and showed its destination and the three file changes. Declining the first preview retained the local skill and user notes.
4. Entering the same source again and confirming **Reinstall review?** installed the skill. The Skills menu replaced its untracked row with **Toggle installed skills**, which showed review as enabled in the project.

Ran `dist/index.js --json resource list --scope project` [before](./before.json) and [after](./after.json). The skill changed from untracked to tracked. The hook and instruction remained untracked and had the same SHA-256 hashes as before the run. The installed SKILL.md and checklist matched the source byte for byte. The local-only notes file was removed exactly as previewed. The project still had no Skills CLI lock file.

The [captured terminal screens](./captures) came from the live agent-tui session. The [timing file](./timing.txt) records the duration of each screen in the H.264 video. FFmpeg decoded the complete recording, and the decoded last frame was visually inspected. The PTY session was stopped and the temporary fixture removed after publication.
