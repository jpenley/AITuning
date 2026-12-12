# Resolving a collision

A **collision** is two skills in one skill set whose descriptions compete for the same request, so the agent may pick the wrong one or neither. The fix is a change to a pointer, to an invocation setting, or to the set itself. Wording rules are in [SKILL.md](SKILL.md), invocation and splitting in [MECHANICS.md](MECHANICS.md), clause accounting in [PRESERVATION.md](PRESERVATION.md), proof in [TESTING.md](TESTING.md).

## 1. Fill the fact table

One row per skill. The step is done when every cell holds a value.

| Skill | Source | Editable | Invocation | Description (verbatim) | Usage |
|---|---|---|---|---|---|
| name | user, project, plugin, or built-in | yes for user and project; no for plugin and built-in | model-invoked or user-invoked | the whole text | invocations over a stated date range, or unknown |

Then collect prompts, three or more per group:

- **A-wins**: requests only skill A should serve.
- **B-wins**: requests only skill B should serve.
- **Contested**: requests either could serve, each with an **owner**: the skill that should win. The dev decides the owner; ask when it is not stated.

Real requests (the dev's transcripts, the skill's trigger cases) outrank invented ones.

## 2. Quote the overlap

Quote the phrase from each description that claims the contested requests. The step is done when each skill has a quoted phrase, or when you record "no shared wording" (the overlap is in meaning only).

## 3. Name the relation

Pick the one that holds for the contested prompts:

- **Same job**: either skill's output would satisfy the request.
- **Different jobs, blurred wording**: the outputs differ and a description claims a request that belongs to the other skill.
- **One side by hand only**: the dev would always type one of the skills.

## 4. Choose the fix

Take the first row whose condition holds. A fix touches only editable skills; a skill that is not editable is changed through the set or the instruction file instead.

| Fix | Condition | What changes | Cost |
|---|---|---|---|
| **Make user-invoked** | The relation is "one side by hand only", or the dev wants to decide when it runs | `disable-model-invocation: true`, and `allow_implicit_invocation: false` in `agents/openai.yaml` | Zero context load; no auto-fire and no loading by other skills |
| **Narrow** | Different jobs, blurred wording, and the claiming skill is editable | Rewrite the claiming description as triggers for its own cases: remove the shared phrase, lead with the distinct trigger word | A wording change that needs the tests in step 5 |
| **Route** | Different jobs or partial overlap, and the losing skill is not editable | One line in the instruction file: "For X, use A." | A line of always-loaded context per route |
| **Merge** | Same job and both editable | One skill with one trigger per case; account every clause of both in the ledger; keep the better name | A larger skill and a retired name |
| **Remove** | Same job, one editable, and its Usage shows no invocations over the stated range | Delete it after the ledger shows nothing unique | Loses the skill; no copy remains outside version control |
| **Disable plugin** | Same job and the other skill is plugin-owned, and no other skill in that plugin has Usage | Set the plugin's `enabledPlugins` entry to false | Loses every skill in the plugin |

## 5. Prove it

1. **Baseline**: run the contested prompts with both skills present and record which skill fires, word for word. Record "no skill" and a first tool call as results too: a request with nothing to act on (a review prompt outside a repository) can fire neither skill, and a prompt that fires neither at baseline cannot show the fix working.
2. Apply the fix.
3. **Re-run** the A-wins, B-wins, and contested prompts, with five or more reps per prompt, as in [TESTING.md](TESTING.md). A-wins and B-wins prompts are the near-miss negatives for each other.
4. **Accept** a clean win only: each prompt's owner fires on every rep, and no prompt that routed correctly before routes wrongly now.

Paid model runs need authorization first. Without a harness, mark behaviour unrun and keep the fix as a proposal.

## Brief

The hand-off a person pastes into the session that makes the edit. Every slot is required.

```text
Resolve a collision between two skills, following COLLISIONS.md in the tune skill.

Skill A: <name> (<source>, <editable>, <invocation>)
Description: "<verbatim>"
Skill B: <name> (<source>, <editable>, <invocation>)
Description: "<verbatim>"

Shared wording: "<phrase>" (A); "<phrase>" (B)
Relation: <same job | different jobs, blurred wording | one side by hand only>
Usage: A <n> over <range>; B <n> over <range>
A-wins prompts: <three or more>
B-wins prompts: <three or more>
Contested prompts, each with its owner (A or B): <three or more>

Proposed fix: <row from step 4>, because <the condition that holds>
Edit only: <the editable skill files>
```
