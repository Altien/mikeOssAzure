-- Run after the numbered migrations on a disposable PostgreSQL database.
-- The connection must be able to SET ROLE service_role and tenant_app.
begin;
set local role service_role;
insert into public.tenants (tenant_id, status) values ('judge-test-a', 'active'), ('judge-test-b', 'active');
set local role tenant_app;
select set_config('request.jwt.claims', '{"role":"tenant_app","tenant_id":"judge-test-a"}', true);

do $$
declare
  actor constant text := 'judge-starter';
  project_id constant uuid := gen_random_uuid();
  chat_id constant uuid := gen_random_uuid();
  other_chat_id constant uuid := gen_random_uuid();
  question_id constant uuid := gen_random_uuid();
  message_id constant uuid := gen_random_uuid();
  output_doc constant uuid := gen_random_uuid();
  source_doc constant uuid := gen_random_uuid();
  first_version constant uuid := gen_random_uuid();
  pinned_version constant uuid := gen_random_uuid();
  unrelated_version constant uuid := gen_random_uuid();
  source_version constant uuid := gen_random_uuid();
  follow_chat constant uuid := gen_random_uuid();
  plain_chat constant uuid := gen_random_uuid();
  draft_request constant uuid := gen_random_uuid();
  draft_reply constant uuid := gen_random_uuid();
  finish_request constant uuid := gen_random_uuid();
  finish_reply constant uuid := gen_random_uuid();
  criterion_input constant jsonb := '[{"title":"First criterion","passCondition":"Pass if the answer states the rule"},{"title":"Second criterion","passCondition":"Pass if the answer identifies the deadline"}]';
  prompt jsonb;
  rubric jsonb;
  start_result jsonb;
  work jsonb;
  view_result jsonb;
  job public.db_jobs;
  resumed_job public.db_jobs;
  judgement_id uuid;
  delivery_judgement_id uuid;
  prompt_id uuid;
  criterion_id uuid;
  document_set_token text;
begin
  insert into public.projects (id, user_id, name) values (project_id, actor, 'Judge fixture');
  insert into public.chats (id, project_id, user_id) values (chat_id, project_id, actor), (other_chat_id, project_id, actor);
  insert into public.documents (id, project_id, user_id, status)
    values (output_doc, project_id, actor, 'ready'), (source_doc, project_id, actor, 'ready');
  insert into public.document_versions (id, document_id, filename, source, version_number)
    values (first_version, output_doc, 'output.txt', 'generated', 1),
           (pinned_version, output_doc, 'output.txt', 'assistant_edit', 2),
           (unrelated_version, output_doc, 'output.txt', 'tool_write', 3),
           (source_version, source_doc, 'source.txt', 'upload', 1);

  prompt := public.mutate_project_prompts(project_id, 'create', actor, p_title => 'Prompt', p_body => 'Write an answer');
  prompt_id := (prompt->>'id')::uuid;
  rubric := public.save_prompt_rubric(project_id, prompt_id, actor, null, criterion_input);
  assert (rubric->>'version')::integer = 1, 'The first rubric version is 1';
  criterion_id := (rubric#>>'{criteria,0,id}')::uuid;
  insert into public.chat_messages (id, chat_id, role, content, prompt_id, prompt_updated_at)
    values (question_id, chat_id, 'user', to_jsonb('Write an answer'::text), prompt_id, (prompt->>'updated_at')::timestamptz);
  insert into public.chat_messages (id, chat_id, role, content, memory_input_message_id, answer_model)
    values (message_id, chat_id, 'assistant', jsonb_build_array(
      jsonb_build_object('type','content','text','Original reply'),
      jsonb_build_object('type','doc_created','document_id',output_doc,'version_id',first_version),
      jsonb_build_object('type','doc_created','document_id',source_doc,'version_id',source_version)
    ), question_id, 'answer-model');
  insert into public.chat_messages (chat_id, role, content)
    values (other_chat_id, 'assistant', jsonb_build_array(
      jsonb_build_object('type','doc_created','document_id',output_doc,'version_id',unrelated_version)
    ));

  document_set_token := public.preview_judgement(project_id, chat_id, message_id)->>'documentSetToken';
  update public.chat_messages cm set content = cm.content || jsonb_build_array(
    jsonb_build_object('type','doc_edited','document_id',output_doc,'version_id',pinned_version)
  ) where cm.id = message_id;
  start_result := public.start_judgement(project_id, chat_id, message_id, actor, null, 1, 'judge-model', document_set_token);
  assert start_result = '{"documentSetChanged":true}'::jsonb and not exists (select 1 from public.judgements),
    'Start does not enqueue work when the set of generated document versions changed';
  document_set_token := public.preview_judgement(project_id, chat_id, message_id)->>'documentSetToken';
  start_result := public.start_judgement(project_id, chat_id, message_id, actor, null, 1, 'judge-model', document_set_token);
  judgement_id := (start_result#>>'{judgement,id}')::uuid;
  assert judgement_id is not null and start_result->>'jobId' is not null, 'Start creates a judgement and durable job';

  -- Edits after Start cannot affect the running judgement.
  update public.chat_messages cm set content = to_jsonb('Edited reply'::text) where cm.id = message_id;
  document_set_token := public.preview_judgement(project_id, chat_id, message_id)->>'documentSetToken';
  rubric := public.save_prompt_rubric(project_id, prompt_id, actor, 1, criterion_input);
  assert (rubric->>'version')::integer = 2, 'Editing creates a second rubric version';

  execute 'set local role service_role';
  select * into job from public.claim_db_job((start_result->>'jobId')::uuid, 600);
  execute 'set local role tenant_app';
  work := public.claim_judgement_work(job.id, job.attempts, job.claim_token, judgement_id);
  assert work->>'replyText' = E'User:\nWrite an answer\n\nAssistant:\nOriginal reply',
    'The conversation up to the reply is pinned';
  assert work->'documents' = jsonb_build_array(jsonb_build_object(
    'documentId', output_doc, 'versionId', pinned_version, 'filename', 'output.txt'
  )), 'Only the latest version credited to this chat is included';
  assert (work#>>'{criteria,0,id}')::uuid = criterion_id, 'The first rubric version is pinned';
  assert public.publish_judgement_result(job.id, job.attempts, job.claim_token, judgement_id,
    criterion_id, 'pass', 'It states the rule.', 21) = 'published', 'The current claim publishes results';
  view_result := public.get_judgement_results(project_id, judgement_id, 0, true);
  assert view_result#>>'{results,0,criterionId}' = criterion_id::text and view_result#>>'{rubric,version}' = '1',
    'The first results page includes the pinned rubric and published results';
  view_result := public.get_judgement_results(project_id, judgement_id, (view_result->>'cursor')::bigint, false);
  assert view_result->'results' = '[]'::jsonb and not (view_result ? 'rubric'),
    'A subsequent page skips previously published results and omits the rubric';

  assert public.control_judgement(project_id, judgement_id, 'another-member', 'cancel') is null,
    'Another member cannot cancel a judgement';
  assert public.control_judgement(project_id, judgement_id, actor, 'cancel')#>>'{judgement,status}' = 'cancelled',
    'The starter can cancel a judgement';
  assert not public.check_judgement_work(job.id, job.attempts, job.claim_token, judgement_id),
    'The cancelled claim cannot start or publish more criterion work';
  assert public.publish_judgement_result(job.id, job.attempts, job.claim_token, judgement_id,
    (work#>>'{criteria,1,id}')::uuid, 'fail', 'Must not be stored', 21) is null, 'Late publications are fenced';

  start_result := public.start_judgement(project_id, chat_id, message_id, actor, null, 2, 'judge-model', document_set_token);
  update public.judgements set status = 'running' where id = (start_result#>>'{judgement,id}')::uuid;
  assert (public.start_judgement(project_id, chat_id, message_id, actor, null, 2, 'judge-model', document_set_token)#>>'{judgement,id}')
    = (start_result#>>'{judgement,id}'), 'A live or deferred delivery remains eligible for reuse';
  update public.db_jobs set status = 'done' where id = (start_result->>'jobId')::uuid;
  view_result := public.get_judgement(project_id, (start_result#>>'{judgement,id}')::uuid);
  assert view_result#>>'{judgement,status}' = 'failed' and view_result#>>'{judgement,notJudged}' = '2',
    'Reading an unfinished judgement whose job finished reconciles it';
  assert view_result#>>'{results,0,verdict}' = 'not_judged', 'The reconciled detail exposes unfinished criteria';

  start_result := public.start_judgement(project_id, chat_id, message_id, actor, null, 2, 'judge-model', document_set_token);
  update public.judgements set status = 'running' where id = (start_result#>>'{judgement,id}')::uuid;
  delete from public.db_jobs where id = (start_result->>'jobId')::uuid;
  view_result := public.start_judgement(project_id, chat_id, message_id, actor, null, 2, 'judge-model', document_set_token);
  assert view_result->>'jobId' is not null and view_result#>>'{judgement,id}' <> start_result#>>'{judgement,id}',
    'Start replaces an unfinished judgement with a missing job';
  assert (select status = 'failed' and completed_at is not null from public.judgements
    where id = (start_result#>>'{judgement,id}')::uuid), 'Start persists the failed state';

  update public.db_jobs set status = 'failed' where id = (view_result->>'jobId')::uuid;
  assert public.get_judgement(project_id, (view_result#>>'{judgement,id}')::uuid, true)#>>'{judgement,status}' = 'failed',
    'Status reconciles a failed job even when the judgement never left the queue';

  start_result := public.start_judgement(project_id, chat_id, message_id, actor, null, 2, 'judge-model', document_set_token);
  delivery_judgement_id := (start_result#>>'{judgement,id}')::uuid;
  execute 'set local role service_role';
  select * into job from public.claim_db_job((start_result->>'jobId')::uuid, 600);
  execute 'set local role tenant_app';
  assert public.claim_judgement_work(job.id, job.attempts, job.claim_token, delivery_judgement_id) is not null,
    'A worker starts the judgement before disappearing';
  update public.db_jobs set attempts = max_attempts, lease_expires_at = now() - interval '1 minute' where id = job.id;
  execute 'set local role service_role';
  perform public.claim_db_jobs(1, 600, 'judge_reply', null);
  execute 'set local role tenant_app';
  assert (select status = 'failed' and claim_token is null from public.db_jobs where id = job.id),
    'The generic abandoned job sweep fails the exhausted lease without a domain callback';
  assert public.get_judgement(project_id, delivery_judgement_id, true)#>>'{judgement,status}' = 'failed',
    'Status reconciles the abandoned judgement';

  rubric := public.save_prompt_rubric(project_id, prompt_id, actor, 2, (
    select jsonb_agg(jsonb_build_object('title','Criterion ' || n,'passCondition','Provide an answer') order by n)
      from generate_series(1, 8) n
  ));
  start_result := public.start_judgement(project_id, chat_id, message_id, actor, null, 3, 'judge-model', document_set_token);
  delivery_judgement_id := (start_result#>>'{judgement,id}')::uuid;
  execute 'set local role service_role';
  select * into job from public.claim_db_job((start_result->>'jobId')::uuid, 600);
  execute 'set local role tenant_app';
  work := public.claim_judgement_work(job.id, job.attempts, job.claim_token, delivery_judgement_id);
  for i in 0..5 loop
    assert public.publish_judgement_result(job.id, job.attempts, job.claim_token, delivery_judgement_id,
      (work->'criteria'->i->>'id')::uuid, case when i = 1 then 'pass' else 'not_judged' end, 'Result', 20)
        = 'published', 'A valid verdict resets the consecutive-failure streak';
  end loop;

  execute 'set local role service_role';
  assert public.defer_db_job(job.id, job.attempts, job.claim_token, now(), 'judge_delivery_continues'),
    'The deadline reschedules the canonical job without spending a retry';
  select * into resumed_job from public.claim_db_job(job.id, 600);
  execute 'set local role tenant_app';
  assert resumed_job.claim_token <> job.claim_token and resumed_job.attempts = job.attempts,
    'The next delivery has a fresh claim and the same attempt budget';
  work := public.claim_judgement_work(resumed_job.id, resumed_job.attempts, resumed_job.claim_token, delivery_judgement_id);
  assert jsonb_array_length(work->'criteria') = 2, 'Resume skips criteria already published';
  assert public.publish_judgement_result(job.id, job.attempts, job.claim_token, delivery_judgement_id,
    (work#>>'{criteria,0,id}')::uuid, 'pass', 'Stale claimant', 20) is null,
    'The old delivery cannot publish after token rotation';
  assert public.publish_judgement_result(resumed_job.id, resumed_job.attempts, resumed_job.claim_token, delivery_judgement_id,
    (work#>>'{criteria,0,id}')::uuid, 'not_judged', 'Result', 20) = 'failed',
    'The fifth consecutive failure persists even across deliveries and stops the judgement';
  assert not public.check_judgement_work(resumed_job.id, resumed_job.attempts, resumed_job.claim_token, delivery_judgement_id),
    'A failed judgement cannot admit any further criteria';
  view_result := public.get_judgement(project_id, delivery_judgement_id, true);
  assert view_result#>>'{judgement,status}' = 'failed' and view_result#>>'{judgement,passed}' = '1'
    and view_result#>>'{judgement,attempted}' = '7' and view_result#>>'{judgement,notJudged}' = '7',
    'The failure preserves results and counts unfinished work';

  start_result := public.start_judgement(project_id, chat_id, message_id, actor, null, 3, 'judge-model', document_set_token);
  delivery_judgement_id := (start_result#>>'{judgement,id}')::uuid;
  execute 'set local role service_role';
  select * into job from public.claim_db_job((start_result->>'jobId')::uuid, 600);
  execute 'set local role tenant_app';
  work := public.claim_judgement_work(job.id, job.attempts, job.claim_token, delivery_judgement_id);
  assert public.control_judgement(project_id, delivery_judgement_id, actor, 'delete') = '{}'::jsonb,
    'The starter can delete a running judgement';
  assert public.publish_judgement_result(job.id, job.attempts, job.claim_token, delivery_judgement_id,
    (work#>>'{criteria,0,id}')::uuid, 'pass', 'Late result', 20) is null,
    'A deleted judgement ignores late results';

  -- A follow-up turn is judged against the latest prompt, on the whole conversation.
  insert into public.chats (id, project_id, user_id) values (follow_chat, project_id, actor), (plain_chat, project_id, actor);
  insert into public.chat_messages (id, chat_id, role, content, prompt_id, prompt_updated_at, created_at)
    values (draft_request, follow_chat, 'user', to_jsonb('Write an answer'::text), prompt_id, now(), now() - interval '4 minutes');
  insert into public.chat_messages (id, chat_id, role, content, memory_input_message_id, answer_model, created_at)
    values (draft_reply, follow_chat, 'assistant', to_jsonb('Draft'::text), draft_request, 'answer-model', now() - interval '3 minutes');
  insert into public.chat_messages (id, chat_id, role, content, created_at)
    values (finish_request, follow_chat, 'user', to_jsonb('Finish the memo'::text), now() - interval '2 minutes');
  insert into public.chat_messages (id, chat_id, role, content, memory_input_message_id, answer_model, created_at)
    values (finish_reply, follow_chat, 'assistant', jsonb_build_array(jsonb_build_object('type','content','text','Finished memo')),
      finish_request, 'answer-model', now() - interval '1 minute');
  insert into public.chat_messages (chat_id, role, content) values (plain_chat, 'user', to_jsonb('No prompt here'::text));
  insert into public.chat_messages (chat_id, role, content, memory_input_message_id)
    select plain_chat, 'assistant', to_jsonb('Plain reply'::text), m.id from public.chat_messages m where m.chat_id = plain_chat;

  assert jsonb_array_length(public.list_judge_eligibility(project_id, follow_chat)) = 2,
    'Both the prompt reply and the follow-up reply can be judged';
  assert public.preview_judgement(project_id, follow_chat, finish_reply)->>'replyText'
    = E'User:\nWrite an answer\n\nAssistant:\nDraft\n\nUser:\nFinish the memo\n\nAssistant:\nFinished memo',
    'The follow-up is judged on the whole conversation, oldest first';
  assert public.preview_judgement(project_id, follow_chat, draft_reply)->>'replyText'
    = E'User:\nWrite an answer\n\nAssistant:\nDraft', 'An earlier reply is judged on the conversation up to it';
  assert public.list_judge_eligibility(project_id, plain_chat) = '[]'::jsonb,
    'A chat without a project prompt offers no judgement';

  perform public.mutate_project_prompts(project_id, 'delete', actor, prompt_id);
  view_result := public.get_judgement(project_id, judgement_id);
  assert view_result#>>'{judgement,rubricVersion}' = '1' and view_result#>>'{judgement,latestRubricVersion}' = '3',
    'The cancelled judgement keeps its rubric and version history when the prompt is deleted';
  assert view_result#>>'{judgement,passed}' = '1' and view_result#>>'{judgement,failed}' = '0'
    and view_result#>>'{judgement,notJudged}' = '1', 'Cancellation preserves completed work and counts unjudged criteria separately';
  assert view_result#>>'{results,0,verdict}' = 'pass' and view_result#>>'{results,1,verdict}' = 'not_judged'
    and view_result#>>'{results,1,attempted}' = 'false', 'The detailed view returns an unjudged outcome for unfinished work';

  perform set_config('request.jwt.claims', '{"role":"tenant_app","tenant_id":"judge-test-b"}', true);
  assert public.get_judgement(project_id, judgement_id) is null, 'Another tenant cannot read the judgement';
  assert public.get_judgement_results(project_id, judgement_id, 0, true) is null, 'Another tenant cannot read result pages';
  assert public.control_judgement(project_id, judgement_id, actor, 'delete') is null,
    'A matching text actor in another tenant cannot delete the judgement';
end $$;
rollback;
