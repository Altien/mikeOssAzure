# Prompt library

The prompt library stores project prompts in the order members choose. Open a
project chat and select **Prompts** beside the chat input to see the library.
Choose a project prompt to insert its text into the input. Edit the draft as
needed and send it when it is ready. Clearing the draft also clears the
prompt selection.

Project members can add, edit, delete and reorder project
prompts from the **Prompts** menu, including viewers. The rest of the project's
permissions still govern who can send chat messages and manage documents.
Administrators who open a private project for audited inspection have
read-only access to its prompt library.

Messages sent from a selected project prompt record its ID, even when the
sender edits the draft. The message records the version timestamp only when
the selected version still matches the current prompt at send time. If someone
deletes the prompt before the message is sent, the draft can still be sent
and its saved message has no prompt ID. Project exports include the prompt
library. Account and workspace JSON exports include `project_prompts` for the
projects included in the export. Deleting the project removes its library. Account
erasure clears the member's attribution from prompts in surviving projects.

Apply migration `0256_project_prompts.sql` with the standard migration runner
before deploying the API. It enforces prompt provenance on new and changed
chat messages and skips scanning historical messages during the upgrade.

## Porting upstream

Migration `0256_project_prompts.sql` uses this fork's tenant schema for the
`tenant_id` column and default, the composite project foreign key, the
tenant-prefixed indexes, and the tenant predicates in `mutate_project_prompts`
and `clear_deleted_profile_prompt_attribution`. The `tenant_app` grants,
`app.enable_tenant_rls` call, and `tenant_offboarding_fence` trigger also use
the fork's tenant infrastructure. Adapt those pieces to upstream's roles and
access policies. Keep the project ownership and cascade, profile attribution
cleanup, serialized library mutations, and chat message provenance.
