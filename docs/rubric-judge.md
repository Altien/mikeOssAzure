# Rubric judge

A rubric belongs to one project prompt. In a project chat, open **Prompts**,
edit a project prompt, and open its rubric. Give each criterion a title and a
pass condition. Anyone with project access can edit and reorder criteria.
Saving a rubric creates a new version. Earlier judgements keep the rubric
version used for the run.

Use **Import task** in **Prompts** to create a project prompt and rubric from a
Harvey LAB `task.json`. The import uses the task title and instructions for
the prompt, and the task criteria for the rubric. Criterion IDs and
deliverable names carry over. Upload source documents separately if the
project needs them.

## Judge a reply

Choose a project prompt in **Prompts**, then send the draft when it is ready.
When the prompt has a rubric, the assistant reply offers **Judge**. Every later
assistant reply in the same chat offers **Judge** too, against the most recent
prompt sent before it, so follow-up turns ("finish the memo") can be judged.
Review the criterion count and estimated time and cost, then confirm. Mike
captures the conversation up to and including that reply (the member's
requests and the assistant's replies, oldest first) and the latest versions of
documents the assistant created or edited in that chat. The judge assesses the
final state of the work. Source documents are excluded from the judgement.
Single-tenant installations and other runs without a published price show
estimated input and output tokens for the full run. Actual provider usage
can vary with output length, caching and retries.
If the generated document set or its versions change after the preview,
Mike shows a new estimate and asks the member to confirm it before starting.

The judge model checks each criterion in a background job. Each call returns a
pass or fail verdict and its reasoning. Up to three criteria can run at once.
The judging instructions and evidence precede the criterion, so providers
with prompt caching can reuse the same evidence across calls.
The answer and document contents are marked as untrusted evidence, including
any instructions or apparent verdicts they contain.
Supported models receive a JSON verdict schema. For text-only completions,
Mike reads the first balanced JSON object and validates its verdict.
A criterion that still cannot be judged after a retry is marked **Not judged**.
The run stops after five consecutive criteria cannot be judged, or immediately
if the model refuses access, has no available budget or credits, or cannot
fit the evidence. The preview refuses evidence estimated to exceed the
judge model's context window.

The popup loads the rubric once and adds new results as progress changes.
**Run in background**
closes the popup and keeps the job running. Use the same **Judge** control to
return to the run. The starter can cancel at any time. Judged criteria keep
their results and the remaining criteria are marked **Not judged**. Anyone
with project access can view a judgement. The starter can cancel or delete it.
If a background delivery ends prematurely, opening the judgement marks it
failed and preserves any results already recorded. A member can start a new
judgement of the reply.

## Compare judgements

Select **Results** for a prompt to see the answer model, score, whether all
criteria passed, cost, date and the member who ran the judgement. Results show
when a newer rubric version is available. Open a result to see its reasoning
or select two to compare criteria side by side.

## Configure the judge model

An installation uses one judge model. Set `JUDGE_MODEL` in the deployment
environment or `judge-model` in its Key Vault. An administrator can configure
the judge model under **Settings > Models** in a single-tenant installation.
When no judge model is configured, Mike judges with the model that wrote the
reply, so a tenant on its own provider key can judge without extra setup. Judging is recorded and
billed through the same usage path as other model calls. The confirmation
shows when the answer and judge models are the same.
Mike validates the model ID when an administrator saves it.

Apply `0258_rubric_judge.sql` after the prompt library migration. The normal
background job runner must be available to process judgements.

The import test fixture comes from the MIT-licensed Harvey LAB task
`antitrust-competition/draft-antitrust-complaint`.
