---
name: skill-mechanic
description: Use when you want to see which skills are installed, which one fits what you are about to do, which overlap, and which never fire. It opens a local page with its own Claude session, so this conversation gains nothing. `flow` is the fixed guide to these skills; this reads whatever is installed.
disable-model-invocation: true
---

# Skill-mechanic

Opens a local page that lists the installed skills, suggests which to use for a task you describe, flags skills whose descriptions overlap, and counts which skills fire on their own. The page runs its own Claude session, so none of it enters this conversation.

With this skill's folder as `<skill>`, the script is `node <skill>/scripts/skill-mechanic.mjs` (Node 24 or later, no packages). The Suggest tab needs the `claude` command on the PATH; the other tabs do not. Claude Code only.

1. Start it as a background command (in Claude Code, Bash with `run_in_background`): `node <skill>/scripts/skill-mechanic.mjs serve`. It opens the page in the default browser. A second start from the same folder reopens the open page.
2. Tell the user in one line that the page is open, then end your turn. The command exits by itself when the tab closes, Exit is pressed, or 30 minutes pass with no action, and prints `skill-mechanic closed.`. That line is all it returns; nothing from the page comes back, so the user copies a command from the page into this session if they want one.
3. When the browser cannot open (a remote shell), run it again with `--print-url` and give the user the URL from stderr.

**Done when** the page is open, or the URL is in the user's hands, and your turn has ended.
