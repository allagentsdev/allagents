# Plugin inspection journey

Feature commit 90f6ddd95a679040106fb29b87295cc9c281e538. Captured with agent-tui against the Bun-built dist/index.js, before a final adjustment for external plugins forwarded from generic Git catalogs. The fixture uses a direct GitHub shorthand source. Verified the final build again with allagents plugin list and allagents --json plugin check --scope all.

The 34-second H.264 video renders real terminal captures with pauses for reading. The timeline records display durations. Run python3 render.py with Pillow and DejaVu Sans Mono, then ffmpeg -f concat -safe 0 -i timeline -vf fps=15 -c:v libx264 -pix_fmt yuv420p -movflags +faststart demo.mp4. Verified full decode and inspected the last frame.

Used an isolated HOME, XDG configuration, Git configuration and project. Git redirected demo/toolkit to a fixture repository with two commits. The project selected review, excluded the hidden MCP server and targeted Claude and Codex. The wrapper delayed ls-remote by two seconds and failed the first TUI check deliberately.

Ran allagents plugin list, allagents plugin check and allagents. Opened Plugins → toolkit → Check for updates. Failure left HEAD at 7822f111. Retrying showed the comparison to 99c3b265. Update advanced to 1.3.0 and synced only review into both client skill directories. Checking again reported up to date. Back returned to Plugins and the main menu. Separate captures cover cancellation.
