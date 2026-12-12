# AITuning

Agent skills, packs, and mods distributed from this checkout. This glossary covers terms whose meaning is specific to the tools built here.

## Consult

**Consult session**:
One run of the consult CLI: it serves a local page built from one Spec and ends with exactly one Answer object.
_Avoid_: feedback session, form, survey

**Spec**:
The JSON document Claude writes to describe a Consult session: its questions, options, pages, and Context blocks.
_Avoid_: questionnaire, form definition, page source

**Context block**:
Explanatory content attached to a question or option (markdown, Mermaid diagram, image, or sandboxed HTML) that never collects an answer itself.
_Avoid_: description, detail panel, explanation

**Answer object**:
The self-describing JSON a Consult session prints on exit: a status plus one entry per visible question that restates the prompt and the chosen options' ids and labels.
_Avoid_: response, result, form data

## Skill-mechanic

**Skill-mechanic session**:
One run of the skill-mechanic server: it serves a local page and one child session, and ends when the page closes.
_Avoid_: help session, dashboard

**Skill set**:
The skills enabled for a session: user, project and enabled plugin skills.
_Avoid_: installed skills, catalog

**Model-invoked skill**:
A skill whose description stays loaded so the agent can fire it on its own; the page badges it "Auto".
_Avoid_: automatic skill, implicit skill

**User-invoked skill**:
A skill with `disable-model-invocation: true` that runs only when the user types its name; the page badges it "Manual".
_Avoid_: manual skill, explicit skill

**Collision**:
Two skills in a Skill set whose descriptions compete for the same request, so the agent may pick the wrong one or neither.
_Avoid_: conflict, overlap

**Context load**:
The tokens a model-invoked skill's description adds to every session, used or not.
_Avoid_: base cost, overhead
