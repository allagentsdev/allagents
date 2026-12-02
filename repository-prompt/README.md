# Repository or local path prompt

[Play the MP4](./repository-prompt.mp4). The recording follows **Main menu → Skills → review · untracked → Reinstall** on the built CLI at commit `c9ea843`.

The project contained a manually created Claude skill. A separate home, XDG directories and a project without a Skills CLI lock file ensured the prompt opened empty. The prompt offered `owner/repo, Git URL, or ./local-folder`. Submitting the empty field showed its validation message. Entering `demo/review` produced a preview showing the resolved source, scope, destination, replacement SKILL.md and added checklist. Confirming the preview installed the selected skill. Its installed SKILL.md matched the upstream bytes and `dist/index.js --json resource list --scope project` reported it as tracked.

Ran `dist/index.js` through agent-tui at 100 columns by 26 rows. A Git URL rewrite redirected the demo repository to a local fixture. A three-second delay applied only to fixture clones kept the preview spinner visible. The [terminal captures](./captures) and [durations](./timing.txt) make up the H.264 recording. FFmpeg decoded the entire MP4 successfully and the final decoded frame was inspected. The session was stopped and the temporary fixture was removed.
