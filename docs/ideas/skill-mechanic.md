# Skill maintenance console (`skill-mechanic`)

## Problem statement

How might we help developers with large skill sets choose the right skill for what they're doing, and see and maintain that set, without spending the working session's context?

## Recommended direction

`skill-mechanic` is a **user-invoked** skill (`disable-model-invocation: true`, with `agents/openai.yaml` marked not-implicit) that opens a local page. Its `SKILL.md` is about 20 lines: launch the server in the background, print one line, end the turn. The page closes itself when the tab closes, the user clicks Exit, the process gets Ctrl+C, or it sits idle (default 30 minutes). A second `/skill-mechanic` while one is open reprints the existing URL.

The calling session receives **one line and nothing else**. The dev carries anything from the page (a slash command, a prompt, a tune brief) over by copying it.

### Tabs

| Tab | What it does |
|---|---|
| **Suggest** | The dev types a task and a child session answers with one to three skills and why. The child is one `claude -p` per page, started eagerly when the page opens, running with the dev's real skills, recommend only, with streaming input. It runs with `--tools Skill`, because with `--tools ""` the child sees no skill listing at all (see Spike results). It dies with the page. No local ranking in v1. |
| **Catalog** | Every skill in the Skill set with a model-invoked ("Auto") or user-invoked ("Manual") badge from frontmatter, its description, example prompts from `evals/cases` where they exist, and a plain text filter. One fixed paragraph explains how auto-triggering works. |
| **Collisions** | Lexical collision pairs across the whole Skill set (user, project and enabled plugin skills), with plain-language fix options. Fixes are offered only where the dev can edit: for a plugin skill the options are "disable the plugin" or "narrow your own skill". Each finding has a **Copy tune brief** button. |
| **Usage** | Local counts only, no model: auto-fired (`Skill` tool calls) against slash-invoked (`<command-name>` entries) per skill, plus the **context load** of unused or barely used model-invoked skills ("these N skills cost about X tokens in every session and fired Y times"). |

### Usage rules

- User and plugin skills are judged over all retained transcripts. Project skills are judged only over that project's transcripts, because enabling is global for the first group and local for the second.
- The page prints the scanned date range and session count. Transcript retention varies, so "never fired" is claimed only over what was scanned.
- "Barely used" is two or fewer invocations, adjustable on the page.
- Context load is an estimate (characters divided by four, labeled approximate) and counts only model-invoked skills.
- No transcript content leaves the machine and no model is involved in this tab.

### Tuning

The brief and the fix logic come from a new disclosed `COLLISIONS.md` in the `tune` skill: a decision table (narrow, make user-invoked, merge, remove, disable plugin) and a brief template (both descriptions, shared wording, near-miss prompts, the chosen fix). `tune` already has the pieces (Pointers, Invocation, Splitting, `PRESERVATION.md`, `TESTING.md`) but no recipe for resolving two skills in conflict. The page does not edit skill files.

### Directions considered

| | What it is | User value | Feasibility | Differentiation |
|---|---|---|---|---|
| **A. Read-only** | Self-closing live server with Suggest, Catalog and Collisions tabs. | Serves "picked the right skill"; unproven painkiller. | High. | Better UX. |
| **B. A + usage analysis** | Adds the Usage tab. | Highest for power users. | Medium; transcript parsing. | Strongest: nothing else shows firing history. |
| **C. B + tuning** | Findings lead to proposed edits, re-tested against mined cases. | Closes the loop if edits can be verified. | Lowest. | High, riskiest. |

Chosen: A with counts-only B and a tune hand-off from C. Prompts mined from transcripts as a test set for a dev's own skills remains the most distinctive later idea.

## Key assumptions to validate

- [x] **Headless works.** Devs share the author's permissions, so it is assumed to work. Checked here: `claude` 2.1.332 offers `--print`, `--allowedTools`, `--tools`, `--no-session-persistence`, `--input-format stream-json`, `--session-id` and `--strict-mcp-config`. `--bare` is not viable: it reads only `ANTHROPIC_API_KEY`, never OAuth, and ignores user and project settings.
- [x] **Spawn from inside a session.** Works (spike, 2026-11-25).
- [x] **Cold start.** Measured; see Spike results. About 16 seconds to the first token for a single child, borderline against the 15-second threshold; eager start hides most of it.
- [x] **Streaming input.** A follow-up on the same child worked and was answered in about 4 seconds. Idle gaps longer than a few seconds are untested.
- [x] **Skill invocation guard.** Accepted as prompt-only. The child inherits `permissionMode: auto` and has the Skill tool; the system prompt tells it not to invoke anything. It invoked nothing in the spike or in the live end-to-end run.
- [~] **Disk scan matches the session.** After adding plugin and user commands to the scan it finds 142 skills and commands on this machine, against 147 in the child's init event and 157 in its listing. The remaining gap is consistent with built-in skills that have no file (such as `code-review`), but that is not itemized.
- [x] **Transcript signals.** Distinguishable on all 196 local transcripts. A model call is a `Skill` tool call in an assistant line; a typed command is a user line starting with `<command-name>` or `<command-message>`, as a string or as the first block of an array. The first build matched only one of the three shapes and missed most typed skill use; a test now covers all three.
- [ ] **Lifecycle.** The graceful path works: ending the child's stdin exits it with code 0 and leaves no new `claude` or `node` process. Untested: the forced kill, a closed tab, a sleeping laptop, Ctrl+C, a closed terminal. No orphaned server, port or child process may remain on any of them.
- [ ] **Painkiller test.** Ask three named developers "which skill would you use to review a PR?" and watch what they do. If they already know, Suggest is a vitamin.
- [x] **`COLLISIONS.md` five-rep run.** Done for `audit` against built-in `code-review` (90 probes). The proposed fix was rejected by the recipe's own rule; see Spike results.

## Spike results

Run on 2026-11-25 from inside an active Claude Code session, `claude` 2.1.332, child model `claude-sonnet-5-5`, working directory `D:\Jason\AITuning`. The scripts were throwaway and are not kept.

**Child lifecycle**
- Spawned with `-p --input-format stream-json --output-format stream-json --verbose --no-session-persistence --strict-mcp-config`, it started, answered, took a follow-up on the same process, and exited with code 0 when its stdin was ended. No new `claude` or `node` process remained afterward.
- `--strict-mcp-config` left `mcp_servers` empty.
- The child inherits `permissionMode: auto`, the user's `CLAUDE.md`, and every enabled plugin (53 in init). It quoted `CLAUDE.md` in an answer.

**Startup and latency** (single child, quiet machine)
- Spawn to the first hook event: 4.2s. Spawn to init: 10.8s. Spawn to the first answer token: 15.5s. Spawn to result: 18.4s.
- Follow-up on the same child: 4.1s to the first token, 6.8s to the result.
- With three children started at once, init took about 19s, so concurrency makes it worse.
- Two `SessionStart:startup` hooks run before anything else. One is the code-review-graph hook (it injects a short note); the other prints nothing. Run alone they finished in about 2.6s and 5.8s.
- Hooks start without a first message, but the init event did not appear within 25s of spawn when no message was sent, so eager start warms the hooks and process boot, not the model call.

**Skill visibility (this changes the design)**
- With `--tools ""` the child sees **no skill listing**. Asked to list its skills, it answered `NO LISTING`, and its earlier suggestions came from `CLAUDE.md` and its own knowledge, not from the dev's skills.
- With `--tools Skill` it listed skills and counted 157 in the listing, and did not invoke any. The "native view" decision therefore needs `--tools Skill`.

**Cost and context load**
- Total input for a first request with no listing: about 5.05k tokens. With the listing: about 16.9k. The listing for 157 skills therefore costs about 11.8k tokens, roughly 75 per skill. Use this to calibrate the Usage tab's characters-divided-by-four estimate. One run each, on one machine.
- A first cold question cost about $0.02 without the listing and about $0.09 with it (the latter included about 2.4k output tokens of thinking). A follow-up cost about $0.03 at 5k cached-read tokens.

**`COLLISIONS.md` smoke test** (single samples, `--tools ""`, no listing, control is `tune` at HEAD)
- Repo skills do not collide: the highest pair is 0.44 (`seams-python` and `seams-typescript`, intended siblings) and the checker reports no warnings. Real collisions are cross-source.
- Pairs tested: `audit` against built-in `code-review` (one side not editable), and `diagram` against `ftw-mermaid-flowchart` (both editable).
- With the recipe, both pairs got the relation named, a table row justified by its condition, quoted shared wording, all brief slots filled, a ledger step, and a request for authorization before paid runs. Without it, the first pair got a reasonable but ad hoc answer. The control for the second pair produced no answer twice, because it tried to read `tune`'s reference files and tools were off, so there is no valid control for that pair.
- The first draft let the model invent who owns the contested prompts. The recipe now requires an owner per contested prompt, and a re-run marked the owners provisional and asked the dev to confirm.

**Five-rep routing run** (`audit` against built-in `code-review`; 9 constructed prompts, 5 reps, 2 arms, 90 probes; fresh child per probe with only the Skill tool, killed at its first tool call; the narrowed `audit` description was swapped into the installed skill for the second arm and restored byte-identical, hash-verified)

| Group | Before | After |
|---|---|---|
| A-wins (3 prompts) | `audit` 15/15 | `audit` 15/15 |
| B-wins (3 prompts) | `code-review` 15/15 | `code-review` 12/15 |
| Contested (3 prompts) | `audit` 2/15, neither skill 13/15 | `audit` 1/15, neither skill 14/15 |

- By the recipe's rule this is **not a clean win, so the fix is rejected**. "Find bugs in PR 482" went from 5/5 to 2/5 on `code-review` (2 `ftw-pr-review`, 1 Bash). `audit` never fired on it, so the edit is probably not the cause; at five reps 0/5 against 2/5 is within noise.
- **The collision barely exists on explicit prompts:** before the fix, A-wins and B-wins routed 30 of 30 correctly. The contested prompts mostly fired no skill at all (the model asked for context or reached for a tool), and `code-review` fired on none of them, so there was no owner to move them to.
- **Lexical overlap overstates collisions.** Only a behavioral probe shows a real misroute, which is the case for the later behavioral-probe expansion. The Collisions tab says so on the page.
- Limits: constructed prompts, a scratch directory that is not a repository (so "review my branch" had nothing to act on), no plugin hooks or other tools in the probe. The recipe now says to record "no skill" and a first tool call as results.

## Build status (2026-11-25)

Built at `skills/core/productivity/skill-mechanic`: `SKILL.md`, `agents/openai.yaml`, and `scripts/` with `skill-mechanic.mjs` (server, lifecycle, single-instance lock), `scan.mjs`, `collisions.mjs`, `lexical.mjs`, `usage.mjs`, `child.mjs`, `page.html`, and `selftest.mjs`. Registered in the core plugin manifest, the core README, the `flow` router, and the no-plugin manifest (`agent` group, installed by default).

Verified: `--selftest` passes in the repo and from the unpacked no-plugin package; `validate.mjs` reports 0 errors; the package builds (47 skills) with the installer's own selftest passing; the page measured 0 errors on all four tabs with `detect.mjs`; an end-to-end run with a real child answered a Suggest question with the dev's real skills, and Exit left no child, lock or listening port.

Changes the build made to the design:
- **User-invoked skills are invisible to the child** (they cost no context, so they are not in its listing). The server adds their names and descriptions to the child's system prompt.
- **Commands count as skills.** Plugin, user and project `commands/` are scanned beside `skills/`, which closed most of the gap to the live session's count.
- **A typed skill can start with `<command-message>`**, so the usage scan matches three shapes, not one.
- **Same-plugin pairs** get "report to the plugin owner" in place of "disable the plugin", which would remove both skills.
- **The project-skill walk stops at the home directory and at a repository root**, so a repository under home no longer reads the user's own skills as project skills.
- A second `/skill-mechanic` from the same folder reuses the open page; sessions are keyed by working directory.

Not done: Windows is the only platform exercised; the Collisions tab shows lexical pairs only (no behavioral probe); the Usage tab has no per-project view beyond the scoping rule; the size baseline in `evals/size-baseline.json` has not been updated for the new and grown files.

## MVP scope

**In:**
- `skills/core/productivity/skill-mechanic`, in the no-plugin `agent` group beside `tune`, with a `needs` note for Node 24, a browser and the `claude` CLI.
- A self-contained `scripts/` folder with its own HTTP, heartbeat and lifecycle code (copied from consult's patterns, no change to consult) and the lexical scorer.
- The four tabs above, the self-closing lifecycle, and the one-line return.
- `tune/COLLISIONS.md` and a pointer to it from `tune`.
- Glossary entries in `CONTEXT.md`.

**Out:** file edits from the page, local ranking, behavioral probes, anything that sends transcript content to a model.

## Not doing (and why)

- **Editing skill files from the page:** touches other people's files and can't be verified yet. The tune brief is the hand-off.
- **Local ranking in Suggest:** weak lexical results could point at the wrong skill. Eager warm-up and streaming cover the wait.
- **Sharing server code with consult:** extracting a library means touching working consult code and packaging a script module the packager doesn't verify.
- **Reading the calling session's context:** defeats the isolation goal. The child starts in the same working directory and sees its own CLAUDE.md.
- **Hand-written per-skill prose:** goes stale. The auto vs. manual explanation comes from frontmatter plus one fixed paragraph.
- **Behavioral collision probes:** paid model runs, approval each time. A later expansion.
- **Team-wide aggregation:** no demand evidence yet.

## Open questions

- **Headless allowlist:** `--tools Skill` and `--strict-mcp-config` are the tested base. Still open: a flag-level guard against the child invoking a skill, and whether `--disable-slash-commands` can be used without hiding the listing (it would disable skills outright).
- **Hooks in the child:** two `SessionStart` hooks run, including a managed plugin's. Their names beyond code-review-graph and their side effects are unmeasured, and a dev's own hooks will add to the startup time.
- **Startup over the threshold on busy machines:** if a typical dev machine is slower than this one, reconsider a visible progress state or lazy start.
- **Later:** mined-prompt test sets, in-page apply, behavioral probes.

## Decided

- **Name:** `skill-mechanic`. It avoids the built-in `/help`; a repo search found no existing use.
- **Harness scope:** Claude Code only to start (the child is `claude`). Other harnesses come later, after this lands in the home lab.
- **Placement:** `skills/core/productivity/skill-mechanic`.
- **Terms:** model-invoked and user-invoked (matching `tune`), context load, collision, Skill set, Skill-mechanic session. See `CONTEXT.md`.
