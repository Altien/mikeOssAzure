# Mike

Mike is the legal AI workspace in which an organisation's members work with their documents. This glossary covers terms whose meaning in Mike is specific.

## Prompt library

**Prompt library**:
The saved prompts available to a member in a project's chat, offered from a button in the chat input.
_Avoid_: Prompt templates, snippets, workflows (a workflow is a separate, reusable feature)

**Project prompt**:
A saved prompt that belongs to one project and is copied with it.
_Avoid_: Suggested prompt, quick prompt

**Rubric**:
The list of pass/fail criteria that a good answer to one project prompt meets. A prompt may have no rubric.
_Avoid_: Grading, criteria list, test, project rubric (rubrics belong to prompts)

**Criterion**:
One pass/fail check in a rubric, stating what a passing answer contains.
_Avoid_: Test case, check, rule

**Judging**:
Checking an assistant's answer against its prompt's rubric with a judge model, giving pass or fail and reasoning per criterion.
_Avoid_: Scoring (the score is the result), grading, evaluation

**Judge model**:
The model an installation uses for judging, which is never treated as the model being judged.
_Avoid_: Grader, evaluator

## Demo catalogue

**Demo catalogue**:
The collection of demo tasks that an installation offers to every organisation, maintained centrally rather than per customer.
_Avoid_: Demo library, sample projects, template projects

**Demo task**:
One benchmark exercise from the catalogue: its source documents and one prompt with its rubric. Each Harvey LAB task is one demo task.
_Avoid_: Demo project (that is the member's copy), lab, test, set

**Task version**:
A fixed release of a demo task's documents, instructions, prompts and rubric; a correction produces a new task version rather than changing an existing one.
_Avoid_: Revision, update

**Demo project**:
A member's own private project created from one task version, in which their chats, uploads and generated documents live.
_Avoid_: Shared demo, example project, sandbox

**Starting a demo**:
Creating a demo project for a member by copying a task version's source documents into a new private project.
_Avoid_: Cloning, forking, importing, opening (a demo task is never opened in place)

**Catalogue island**:
The hosted store, outside every Mike installation, that holds the demo catalogue and that Mike installations read from.
_Avoid_: Catalogue database, demo server

**Catalogue source**:
The origin of a set of demo tasks within the catalogue, shown to members as their creator, such as "Harvey Labs".
_Avoid_: Publisher, vendor, provider

**Examples tab**:
The part of the Projects page that lists the demo catalogue, kept apart from the organisation's own projects.
_Avoid_: Demos page, catalogue page

**Grouping label**:
A value under which demo tasks are browsed, such as practice area, jurisdiction or work type; a demo task can carry several.
_Avoid_: Category, folder, tag (when the dimension matters)
