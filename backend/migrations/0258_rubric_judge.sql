alter table public.chat_messages add column answer_model text;

create table public.prompt_rubrics (
  id uuid primary key default gen_random_uuid(),
  tenant_id text not null default app.tenant_id_default() references public.tenants(tenant_id),
  project_id uuid not null,
  -- Rubrics and completed judgements outlive deletion of the live prompt.
  prompt_id uuid not null,
  version integer not null check (version > 0),
  created_by text,
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, project_id, prompt_id, version),
  foreign key (tenant_id, project_id) references public.projects(tenant_id, id) on delete cascade
);

create table public.rubric_criteria (
  id uuid primary key default gen_random_uuid(),
  tenant_id text not null default app.tenant_id_default() references public.tenants(tenant_id),
  rubric_id uuid not null,
  position integer not null check (position >= 0),
  external_id text,
  title text not null check (btrim(title) <> ''),
  pass_condition text not null check (btrim(pass_condition) <> ''),
  deliverables text[],
  unique (tenant_id, rubric_id, id),
  unique (tenant_id, rubric_id, position),
  foreign key (tenant_id, rubric_id) references public.prompt_rubrics(tenant_id, id) on delete cascade
);

create table public.judgements (
  id uuid primary key default gen_random_uuid(),
  tenant_id text not null default app.tenant_id_default() references public.tenants(tenant_id),
  project_id uuid not null,
  chat_id uuid not null,
  message_id uuid not null,
  prompt_id uuid not null,
  rubric_id uuid not null,
  job_id uuid not null unique,
  answer_model text,
  judge_model text not null,
  status text not null default 'queued' check (status in ('queued','running','completed','cancelled','failed')),
  started_by text,
  actor_email text,
  reply_text text not null,
  document_versions jsonb not null default '[]'::jsonb check (jsonb_typeof(document_versions) = 'array'),
  criteria_total integer not null check (criteria_total >= 0),
  created_at timestamptz not null default now(),
  started_at timestamptz,
  completed_at timestamptz,
  unique (tenant_id, rubric_id, id),
  foreign key (tenant_id, project_id) references public.projects(tenant_id,id) on delete cascade,
  foreign key (tenant_id, chat_id) references public.chats(tenant_id,id) on delete cascade,
  foreign key (tenant_id, message_id) references public.chat_messages(tenant_id,id) on delete cascade,
  foreign key (tenant_id, rubric_id) references public.prompt_rubrics(tenant_id,id) on delete cascade
);
create index judgements_prompt_idx on public.judgements(tenant_id, project_id, prompt_id, created_at desc, id);
create index judgements_chat_idx on public.judgements(tenant_id, chat_id, message_id, created_at desc);
create index judgements_reply_idx on public.judgements(tenant_id, message_id);
create index llm_usage_events_judge_request_idx
  on public.llm_usage_events(tenant_id, request_id, created_at) where feature = 'judge';

create table public.judgement_results (
  tenant_id text not null default app.tenant_id_default() references public.tenants(tenant_id),
  judgement_id uuid not null,
  rubric_id uuid not null,
  criterion_id uuid not null,
  verdict text not null check (verdict in ('pass','fail','not_judged')),
  reasoning text,
  tokens bigint check (tokens >= 0),
  cost numeric check (cost >= 0),
  publication_order bigint generated always as identity,
  primary key (tenant_id, judgement_id, criterion_id),
  foreign key (tenant_id, rubric_id, judgement_id) references public.judgements(tenant_id, rubric_id, id) on delete cascade,
  foreign key (tenant_id, rubric_id, criterion_id) references public.rubric_criteria(tenant_id, rubric_id, id) on delete cascade
);
create index judgement_results_publication_idx on public.judgement_results(tenant_id, judgement_id, publication_order);

create table public.judge_installation_settings (
  tenant_id text primary key default app.tenant_id_default() references public.tenants(tenant_id),
  judge_model text not null check (btrim(judge_model) <> '')
);

do $$ declare rel text; begin
  foreach rel in array array['prompt_rubrics','rubric_criteria','judgements','judgement_results','judge_installation_settings'] loop
    perform app.enable_tenant_rls(format('public.%I', rel)::regclass);
    execute format('create trigger tenant_offboarding_fence before insert or update on public.%I for each row execute function app.reject_offboarded_write()', rel);
    execute format('revoke all on public.%I from public, web_anon, authenticated', rel);
    execute format('grant select, insert, update, delete on public.%I to service_role, tenant_app, tenant_definer', rel);
  end loop;
end $$;

create function app.judge_rubric_json(p_tenant text, p_rubric uuid) returns jsonb
language sql stable set search_path = pg_catalog, pg_temp as $$
  select jsonb_build_object(
    'id', r.id, 'promptId', r.prompt_id, 'version', r.version,
    'createdBy', r.created_by, 'createdAt', r.created_at, 'criteria',
    coalesce((select jsonb_agg(jsonb_build_object(
      'id', c.id, 'position', c.position, 'externalId', c.external_id, 'title', c.title,
      'passCondition', c.pass_condition, 'deliverables', c.deliverables
    ) order by c.position) from public.rubric_criteria c
      where c.tenant_id = r.tenant_id and c.rubric_id = r.id), '[]'::jsonb)
  ) from public.prompt_rubrics r where r.tenant_id = p_tenant and r.id = p_rubric
$$;

create function app.insert_judge_rubric(p_tenant text, p_project uuid, p_prompt uuid, p_version integer, p_actor text, p_criteria jsonb)
returns uuid language plpgsql set search_path = pg_catalog, pg_temp as $$
declare v_rubric uuid;
begin
  insert into public.prompt_rubrics(tenant_id, project_id, prompt_id, version, created_by)
    values(p_tenant, p_project, p_prompt, p_version, p_actor) returning id into v_rubric;
  insert into public.rubric_criteria(tenant_id, rubric_id, position, external_id, title, pass_condition, deliverables)
    select p_tenant, v_rubric, c.ordinality - 1, c.value->>'externalId', c.value->>'title', c.value->>'passCondition',
      case when jsonb_typeof(c.value->'deliverables') = 'array'
        then array(select jsonb_array_elements_text(c.value->'deliverables')) end
    from jsonb_array_elements(p_criteria) with ordinality c;
  return v_rubric;
end $$;

create function public.save_prompt_rubric(
  p_project_id uuid, p_prompt_id uuid, p_actor_id text, p_base_version integer, p_criteria jsonb
) returns jsonb language plpgsql set search_path = pg_catalog, pg_temp as $$
declare v_tenant text := app.tenant_id_default(); v_version int; v_rubric uuid;
begin
  perform 1 from public.projects p where p.id = p_project_id and p.tenant_id = v_tenant
    and p.archived_at is null for no key update;
  if not found or not exists(select 1 from public.project_prompts p
      where p.tenant_id = v_tenant and p.project_id = p_project_id and p.id = p_prompt_id) then return null; end if;
  select max(version) into v_version from public.prompt_rubrics r
    where r.tenant_id = v_tenant and r.project_id = p_project_id and r.prompt_id = p_prompt_id;
  if v_version is distinct from p_base_version then
    raise exception using errcode = '22023', message = 'Rubric version changed';
  end if;
  v_rubric := app.insert_judge_rubric(v_tenant, p_project_id, p_prompt_id, coalesce(v_version,0)+1, p_actor_id, p_criteria);
  return app.judge_rubric_json(v_tenant, v_rubric);
end $$;

create function public.import_prompt_rubric(p_project_id uuid, p_actor_id text, p_title text, p_body text, p_criteria jsonb)
returns jsonb language plpgsql set search_path = pg_catalog, pg_temp as $$
declare v_tenant text := app.tenant_id_default(); v_prompt jsonb; v_rubric uuid;
begin
  v_prompt := public.mutate_project_prompts(p_project_id, 'create', p_actor_id, p_title => p_title, p_body => p_body);
  if v_prompt is null then return null; end if;
  v_rubric := app.insert_judge_rubric(v_tenant, p_project_id, (v_prompt->>'id')::uuid, 1, p_actor_id, p_criteria);
  return jsonb_build_object('prompt', v_prompt, 'rubric', app.judge_rubric_json(v_tenant,v_rubric));
end $$;

create function public.get_prompt_rubric(p_project_id uuid, p_prompt_id uuid)
returns jsonb language sql stable set search_path = pg_catalog, pg_temp as $$
  select app.judge_rubric_json(r.tenant_id,r.id)
  from public.prompt_rubrics r
  join public.project_prompts p on p.tenant_id=r.tenant_id and p.project_id=r.project_id and p.id=r.prompt_id
  where r.tenant_id = app.tenant_id_default() and r.project_id = p_project_id and r.prompt_id = p_prompt_id
  order by r.version desc limit 1
$$;

create function public.list_prompt_rubrics(p_project_id uuid)
returns jsonb language sql stable set search_path = pg_catalog, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_build_object('promptId',p.id,'version',r.version,'criteriaTotal',
    (select count(*) from public.rubric_criteria c where c.tenant_id=p.tenant_id and c.rubric_id=r.id))
    order by p.position,p.id),'[]'::jsonb)
  from public.project_prompts p
  join lateral (
    select r.id,r.version from public.prompt_rubrics r
      where r.tenant_id=p.tenant_id and r.project_id=p.project_id and r.prompt_id=p.id
      order by r.version desc limit 1
  ) r on true
  where p.tenant_id=app.tenant_id_default() and p.project_id=p_project_id
$$;

create function app.judge_candidates(p_tenant text, p_project_id uuid, p_chat_id uuid, p_message_id uuid default null)
returns table(message_id uuid, prompt_id uuid, rubric_id uuid, rubric_version integer, answer_model text, content jsonb)
language sql stable set search_path = pg_catalog, pg_temp as $$
  select a.id, question.prompt_id, rubric.id, rubric.version, a.answer_model, a.content
    from public.chats chat
    join public.chat_messages a on a.tenant_id = chat.tenant_id and a.chat_id = chat.id and a.role = 'assistant'
    join public.chat_messages question on question.tenant_id = chat.tenant_id and question.chat_id = chat.id
      and question.id = a.memory_input_message_id and question.role = 'user'
    join public.project_prompts prompt on prompt.tenant_id = chat.tenant_id and prompt.id = question.prompt_id
      and prompt.project_id = chat.project_id
    join lateral (
      select r.id, r.version from public.prompt_rubrics r
        where r.tenant_id = chat.tenant_id and r.project_id = chat.project_id and r.prompt_id = prompt.id
        order by r.version desc limit 1
    ) rubric on true
    where chat.tenant_id = p_tenant and chat.project_id = p_project_id and chat.id = p_chat_id
      and chat.archived_at is null and a.content is not null and (p_message_id is null or a.id = p_message_id)
      and exists(select 1 from public.rubric_criteria c where c.tenant_id = chat.tenant_id and c.rubric_id = rubric.id)
$$;

create function public.list_judge_eligibility(p_project_id uuid, p_chat_id uuid) returns jsonb
language sql stable set search_path = pg_catalog, pg_temp as $$
  select coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
    'messageId', c.message_id, 'promptId', c.prompt_id, 'rubricVersion', c.rubric_version,
    'judgementId', j.id, 'judgementStatus', j.status
  ))), '[]'::jsonb)
    from app.judge_candidates(app.tenant_id_default(),p_project_id,p_chat_id) c
    left join lateral (
      select j.id,j.status from public.judgements j where j.tenant_id = app.tenant_id_default()
        and j.chat_id = p_chat_id and j.message_id = c.message_id
        order by (j.status in ('queued','running')) desc, j.created_at desc,j.id desc limit 1
    ) j on true
$$;

create function app.judge_reply_text(p_content jsonb) returns text
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select case jsonb_typeof(p_content)
    when 'string' then p_content #>> '{}'
    when 'array' then coalesce((select string_agg(e.value->>'text', E'\n' order by e.ordinality)
      from jsonb_array_elements(p_content) with ordinality e where e.value->>'type' = 'content'), '')
    else '' end
$$;

create function app.judge_document_versions(p_tenant text, p_project_id uuid, p_chat_id uuid)
returns jsonb language sql stable set search_path = pg_catalog, pg_temp as $$
  with events as (
    select distinct case when (e.value->>'version_id') ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      then (e.value->>'version_id')::uuid end as version_id, e.value->>'document_id' as document_id
    from public.chat_messages a
    cross join lateral jsonb_array_elements(case when jsonb_typeof(a.content) = 'array' then a.content else '[]'::jsonb end) e
    where a.tenant_id = p_tenant and a.chat_id = p_chat_id and a.role = 'assistant'
      and e.value->>'type' in ('doc_created','doc_edited')
  ), latest as (
    select distinct on (v.document_id) v.document_id, v.id, v.filename
    from events e join public.document_versions v on v.tenant_id = p_tenant and v.id = e.version_id
      and v.document_id::text = e.document_id
    join public.documents d on d.tenant_id = p_tenant and d.id = v.document_id and d.project_id = p_project_id
    where v.source in ('generated','tool_write','assistant_edit') and v.deleted_at is null
    order by v.document_id, v.version_number desc nulls last, v.created_at desc, v.id desc
  )
  select coalesce(jsonb_agg(jsonb_build_object('documentId',document_id,'versionId',id,'filename',filename)
    order by document_id), '[]'::jsonb) from latest
$$;

create function app.fail_inactive_judgement(p_tenant text, p_judgement uuid) returns void
language sql set search_path = pg_catalog, pg_temp as $$
  update public.judgements j set status = 'failed', completed_at = clock_timestamp()
    where j.tenant_id = p_tenant and j.id = p_judgement and j.status in ('queued','running')
      and not exists (
        select 1 from public.db_jobs job where job.tenant_id = j.tenant_id and job.id = j.job_id
          and job.status in ('pending','running')
      );
$$;

create function app.judgement_json(p_tenant text, p_judgement uuid) returns jsonb
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  perform app.fail_inactive_judgement(p_tenant,p_judgement);
  return (select jsonb_build_object(
    'id',j.id,'projectId',j.project_id,'chatId',j.chat_id,'messageId',j.message_id,'promptId',j.prompt_id,
    'rubricId',r.id,'rubricVersion',r.version,'latestRubricVersion',
    (select max(v.version) from public.prompt_rubrics v where v.tenant_id = j.tenant_id
        and v.project_id = j.project_id and v.prompt_id = j.prompt_id),
    'answerModel',j.answer_model,'judgeModel',j.judge_model,'status',j.status,
    'startedBy',j.started_by,'startedByName',coalesce(nullif(p.display_name,''),p.email),
    'createdAt',j.created_at,'startedAt',j.started_at,'completedAt',j.completed_at,'criteriaTotal',j.criteria_total,
    'passed',counts.passed,'failed',counts.failed,'attempted',counts.attempted,
    'notJudged',counts.not_judged + case when j.status in ('cancelled','failed','completed') then j.criteria_total-counts.attempted else 0 end,
    'cost',greatest(counts.cost, billed.cost)::text
  ) from public.judgements j
  join public.prompt_rubrics r on r.tenant_id = j.tenant_id and r.id = j.rubric_id
  left join public.user_profiles p on p.tenant_id = j.tenant_id and p.user_id::text = j.started_by
  cross join lateral (
    select count(*) as attempted, count(*) filter (where result.verdict='pass') as passed,
      count(*) filter (where result.verdict='fail') as failed,
      count(*) filter (where result.verdict='not_judged') as not_judged, sum(result.cost) as cost
    from public.judgement_results result where result.tenant_id = j.tenant_id and result.judgement_id = j.id
  ) counts
  cross join lateral (
    select sum(usage.credits) as cost
    from public.llm_usage_events usage
    where usage.tenant_id=j.tenant_id and usage.request_id=j.job_id::text
      and usage.feature='judge' and usage.created_at >= j.created_at
      and (j.started_by is null or usage.user_id=j.started_by)
  ) billed
  where j.tenant_id = p_tenant and j.id = p_judgement);
end $$;

create function app.judge_document_set_token(p_versions jsonb) returns text
language sql immutable set search_path = pg_catalog, pg_temp as $$
  select encode(sha256(convert_to(p_versions::text, 'UTF8')), 'hex')
$$;

create function public.preview_judgement(p_project_id uuid, p_chat_id uuid, p_message_id uuid) returns jsonb
language sql stable set search_path = pg_catalog, pg_temp as $$
  with snapshot as materialized (
    select app.judge_document_versions(app.tenant_id_default(),p_project_id,p_chat_id) as versions
  )
  select jsonb_build_object('promptId',c.prompt_id,'rubricVersion',c.rubric_version,'answerModel',c.answer_model,
    'replyText',app.judge_reply_text(c.content),'criteriaTotal',jsonb_array_length(r.criteria),'criteria',r.criteria,
    'documentSetToken',app.judge_document_set_token(snapshot.versions),
    'documentCharacterCount',(
      select coalesce(sum(coalesce(char_length(t.text_content), d.size_bytes, 0)),0)
        from jsonb_array_elements(snapshot.versions) item
        join public.document_versions d on d.tenant_id=app.tenant_id_default() and d.id=(item->>'versionId')::uuid
        left join public.document_version_texts t on t.tenant_id=d.tenant_id and t.version_id=d.id
          and t.source_revision=d.text_revision and t.status='ready'
    ))
  from app.judge_candidates(app.tenant_id_default(),p_project_id,p_chat_id,p_message_id) c
  cross join snapshot
  cross join lateral (
    select app.judge_rubric_json(app.tenant_id_default(),c.rubric_id)->'criteria' as criteria
  ) r
$$;

create function public.start_judgement(
  p_project_id uuid, p_chat_id uuid, p_message_id uuid, p_actor_id text, p_actor_email text,
  p_rubric_version integer, p_judge_model text, p_document_set_token text
) returns jsonb language plpgsql set search_path = pg_catalog, pg_temp as $$
declare v_tenant text := app.tenant_id_default(); v_judgement uuid; v_job uuid := gen_random_uuid(); v_candidate record;
begin
  perform 1 from public.projects p where p.tenant_id = v_tenant and p.id = p_project_id
    and p.archived_at is null for no key update;
  if not found then return null; end if;
  select c.*, app.judge_document_versions(v_tenant,p_project_id,p_chat_id) as document_versions
    into v_candidate from app.judge_candidates(v_tenant,p_project_id,p_chat_id,p_message_id) c;
  if not found then return null; end if;
  if app.judge_document_set_token(v_candidate.document_versions) is distinct from p_document_set_token then
    return jsonb_build_object('documentSetChanged',true);
  end if;
  if v_candidate.rubric_version is distinct from p_rubric_version then
    raise exception using errcode = '22023', message = 'Rubric version changed';
  end if;
  for v_judgement in select j.id from public.judgements j where j.tenant_id = v_tenant
    and j.project_id = p_project_id and j.message_id = p_message_id and j.rubric_id = v_candidate.rubric_id
    and j.status in ('queued','running') loop
    perform app.fail_inactive_judgement(v_tenant,v_judgement);
  end loop;
  select j.id into v_judgement from public.judgements j where j.tenant_id = v_tenant
    and j.project_id = p_project_id and j.message_id = p_message_id and j.rubric_id = v_candidate.rubric_id
    and j.status in ('queued','running') order by j.created_at desc limit 1;
  if found then return jsonb_build_object('judgement',app.judgement_json(v_tenant,v_judgement)); end if;

  insert into public.judgements(tenant_id,project_id,chat_id,message_id,prompt_id,rubric_id,job_id,answer_model,
    judge_model,started_by,actor_email,reply_text,document_versions,criteria_total)
    values(v_tenant,p_project_id,p_chat_id,p_message_id,v_candidate.prompt_id,v_candidate.rubric_id,v_job,
      v_candidate.answer_model,p_judge_model,p_actor_id,p_actor_email,app.judge_reply_text(v_candidate.content),
      v_candidate.document_versions,
      (select count(*) from public.rubric_criteria c where c.tenant_id = v_tenant and c.rubric_id = v_candidate.rubric_id))
    returning id into v_judgement;
  insert into public.db_jobs(id,tenant_id,kind,payload,dedupe_key)
    values(v_job,v_tenant,'judge_reply',jsonb_build_object('judgementId',v_judgement,'userId',p_actor_id),'judge_reply:'||v_judgement);
  return jsonb_build_object('judgement',app.judgement_json(v_tenant,v_judgement),'jobId',v_job);
end $$;

create function public.list_judgements(p_project_id uuid, p_prompt_id uuid) returns jsonb
language sql set search_path = pg_catalog, pg_temp as $$
  select coalesce(jsonb_agg(app.judgement_json(j.tenant_id, j.id) order by j.created_at desc,j.id desc), '[]'::jsonb)
  from public.judgements j where j.tenant_id = app.tenant_id_default() and j.project_id = p_project_id and j.prompt_id = p_prompt_id
$$;

create function public.get_judgement(p_project_id uuid, p_judgement_id uuid, p_summary boolean default false)
returns jsonb language plpgsql set search_path = pg_catalog, pg_temp as $$
declare v_tenant text := app.tenant_id_default(); v_summary jsonb;
begin
  select app.judgement_json(j.tenant_id,j.id) into v_summary
    from public.judgements j where j.tenant_id = v_tenant and j.project_id = p_project_id and j.id = p_judgement_id;
  if v_summary is null then return null; end if;
  return (select jsonb_build_object('judgement',v_summary) ||
    case when p_summary then '{}'::jsonb else jsonb_build_object(
      'rubric',app.judge_rubric_json(j.tenant_id,j.rubric_id),
      'results',coalesce((select jsonb_agg(jsonb_build_object('criterionId', c.id,
        'verdict',coalesce(result.verdict,'not_judged'),'reasoning',result.reasoning,
        'tokens',result.tokens,'cost',result.cost::text,'attempted',result.criterion_id is not null)
        order by c.position) from public.rubric_criteria c
          left join public.judgement_results result on result.tenant_id=c.tenant_id and result.rubric_id=c.rubric_id
            and result.criterion_id=c.id and result.judgement_id=j.id
        where c.tenant_id=j.tenant_id and c.rubric_id=j.rubric_id
          and (result.criterion_id is not null or v_summary->>'status' in ('cancelled','failed','completed'))), '[]'::jsonb)
    ) end
  from public.judgements j where j.tenant_id = v_tenant and j.project_id = p_project_id and j.id = p_judgement_id);
end $$;

create function public.get_judgement_results(p_project_id uuid, p_judgement_id uuid, p_after bigint, p_include_rubric boolean)
returns jsonb language sql stable set search_path = pg_catalog, pg_temp as $$
  select jsonb_build_object('results',page.results,'cursor',page.cursor) ||
    case when p_include_rubric then jsonb_build_object('rubric',app.judge_rubric_json(j.tenant_id,j.rubric_id))
      else '{}'::jsonb end
  from public.judgements j
  cross join lateral (
    select coalesce(max(result.publication_order),p_after)::text as cursor,
      coalesce(jsonb_agg(jsonb_build_object('criterionId',result.criterion_id,'verdict',result.verdict,
        'reasoning',result.reasoning,'tokens',result.tokens,'cost',result.cost::text,'attempted',true)
        order by result.publication_order),'[]'::jsonb) as results
    from (
      select r.* from public.judgement_results r
        where r.tenant_id = j.tenant_id and r.judgement_id = j.id and r.publication_order > p_after
        order by r.publication_order limit 100
    ) result
  ) page
  where j.tenant_id = app.tenant_id_default() and j.project_id = p_project_id and j.id = p_judgement_id
$$;

create function public.control_judgement(p_project_id uuid, p_judgement_id uuid, p_actor_id text, p_action text, p_summary boolean default false)
returns jsonb language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_tenant text := app.tenant_id_default(); v_judge public.judgements;
begin
  if p_action is null or p_action not in ('cancel','delete') then return null; end if;
  -- All claim mutations take the queue row before the domain row.
  perform 1 from public.db_jobs job
    join public.judgements j on j.job_id = job.id and j.tenant_id = job.tenant_id
    where j.tenant_id = v_tenant and j.project_id = p_project_id and j.id = p_judgement_id
      and j.started_by = p_actor_id for update of job;
  select * into v_judge from public.judgements j where j.tenant_id = v_tenant
    and j.project_id = p_project_id and j.id = p_judgement_id and j.started_by = p_actor_id for update;
  if not found then return null; end if;
  if v_judge.status in ('queued','running') then
    perform public.cancel_db_jobs(array['judge_reply:'||v_judge.id]);
  end if;
  if p_action = 'delete' then
    delete from public.judgements where tenant_id = v_tenant and id = v_judge.id;
    return '{}'::jsonb;
  end if;
  update public.judgements j set status = 'cancelled', completed_at = clock_timestamp()
    where j.tenant_id = v_tenant and j.id = v_judge.id and j.status in ('queued','running');
  return public.get_judgement(p_project_id,p_judgement_id,p_summary);
end $$;

create function app.judge_work_row(
  p_tenant text, p_job_id uuid, p_attempt integer, p_claim_token uuid, p_judgement_id uuid, p_terminal boolean default false
) returns public.judgements language plpgsql set search_path = pg_catalog, pg_temp as $$
declare v_job public.db_jobs; v_judge public.judgements;
begin
  select * into v_job from public.db_jobs job where job.tenant_id = p_tenant and job.id = p_job_id for update;
  if not found or v_job.kind <> 'judge_reply' or v_job.payload->>'judgementId' is distinct from p_judgement_id::text
    or v_job.attempts is distinct from p_attempt or v_job.claim_token is distinct from p_claim_token
    or (p_terminal and v_job.status <> 'failed')
    or (not p_terminal and (v_job.status <> 'running' or coalesce(v_job.lease_expires_at <= clock_timestamp(), true)
      or v_job.payload->'canceled' = 'true'::jsonb))
  then return null; end if;
  select * into v_judge from public.judgements j where j.tenant_id = p_tenant and j.id = p_judgement_id
    and j.job_id = p_job_id and j.status in ('queued','running') for update;
  return v_judge;
end $$;

create function public.claim_judgement_work(p_job_id uuid,p_attempt integer,p_claim_token uuid,p_judgement_id uuid)
returns jsonb language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_tenant text := app.tenant_id_default(); v_judge public.judgements; v_org uuid;
begin
  v_judge := app.judge_work_row(v_tenant,p_job_id,p_attempt,p_claim_token,p_judgement_id);
  if v_judge.id is null then return null; end if;
  select p.org_id into v_org from public.projects p where p.tenant_id = v_tenant and p.id = v_judge.project_id
    and p.archived_at is null and public.org_is_active(p.org_id)
    and public.project_access_role(p.id,p.user_id::text,p.org_id,v_judge.started_by,v_judge.actor_email) is not null;
  if not found or v_judge.started_by is null then
    update public.judgements set status = 'failed',completed_at = clock_timestamp()
      where tenant_id = v_tenant and id = v_judge.id;
    return null;
  end if;
  update public.judgements set status = 'running',started_at = coalesce(started_at,clock_timestamp())
    where tenant_id = v_tenant and id = v_judge.id;
  return jsonb_build_object('judgementId',v_judge.id,'projectId',v_judge.project_id,'chatId',v_judge.chat_id,
    'startedBy',v_judge.started_by,'userEmail',v_judge.actor_email,'orgId',v_org,'judgeModel',v_judge.judge_model,
    'replyText',v_judge.reply_text,'documents',v_judge.document_versions,'criteria',
    coalesce((select jsonb_agg(jsonb_build_object('id',c.id,'title',c.title,'passCondition',c.pass_condition,
      'deliverables',c.deliverables) order by c.position)
      from public.rubric_criteria c where c.tenant_id = v_tenant and c.rubric_id = v_judge.rubric_id
        and not exists(select 1 from public.judgement_results r where r.tenant_id = v_tenant
          and r.judgement_id = v_judge.id and r.criterion_id = c.id)), '[]'::jsonb));
end $$;

create function public.check_judgement_work(p_job_id uuid,p_attempt integer,p_claim_token uuid,p_judgement_id uuid)
returns boolean language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select exists(select 1 from public.db_jobs job
    join public.judgements j on j.tenant_id = job.tenant_id and j.job_id = job.id
    where job.tenant_id = app.tenant_id_default() and job.id = p_job_id and job.kind = 'judge_reply'
      and job.attempts = p_attempt and job.claim_token = p_claim_token and job.status = 'running'
      and job.lease_expires_at > now() and job.payload->'canceled' is distinct from 'true'::jsonb
      and j.id = p_judgement_id and j.status = 'running')
$$;

create function public.publish_judgement_result(
  p_job_id uuid,p_attempt integer,p_claim_token uuid,p_judgement_id uuid,
  p_criterion_id uuid,p_verdict text,p_reasoning text,p_tokens bigint,p_reservation_ids uuid[] default '{}'
) returns text language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_tenant text := app.tenant_id_default(); v_judge public.judgements; v_cost numeric;
begin
  v_judge := app.judge_work_row(v_tenant,p_job_id,p_attempt,p_claim_token,p_judgement_id);
  if v_judge.id is null then return null; end if;
  select sum(b.settled_credits) into v_cost from public.tenant_credit_reservations b
    where b.tenant_id = v_tenant and b.user_id = v_judge.started_by and b.id = any(p_reservation_ids);
  insert into public.judgement_results(tenant_id,judgement_id,rubric_id,criterion_id,verdict,reasoning,tokens,cost)
    values(v_tenant,v_judge.id,v_judge.rubric_id,p_criterion_id,p_verdict,p_reasoning,p_tokens,v_cost)
    on conflict (tenant_id,judgement_id,criterion_id) do nothing;
  -- The queue lock serializes publication. This streak survives a new delivery.
  if found and p_verdict = 'not_judged' and (
    select count(*) = 5 from (
      select r.verdict from public.judgement_results r where r.tenant_id = v_tenant and r.judgement_id = v_judge.id
        order by r.publication_order desc limit 5
    ) latest where verdict = 'not_judged'
  ) then
    update public.judgements set status = 'failed', completed_at = clock_timestamp()
      where tenant_id = v_tenant and id = v_judge.id;
    return 'failed';
  end if;
  return 'published';
end $$;

create function public.finish_judgement_work(
  p_job_id uuid,p_attempt integer,p_claim_token uuid,p_judgement_id uuid,p_status text,p_terminal boolean default false
) returns boolean language plpgsql security definer set search_path = pg_catalog, pg_temp as $$
declare v_tenant text := app.tenant_id_default(); v_judge public.judgements;
begin
  v_judge := app.judge_work_row(v_tenant,p_job_id,p_attempt,p_claim_token,p_judgement_id,p_terminal);
  if v_judge.id is null or p_status not in ('completed','failed') or (p_terminal and p_status <> 'failed')
    then return false; end if;
  if p_status = 'completed' and v_judge.criteria_total <> (select count(*) from public.judgement_results r
      where r.tenant_id = v_tenant and r.judgement_id = v_judge.id) then return false; end if;
  update public.judgements set status = p_status,completed_at = clock_timestamp()
    where tenant_id = v_tenant and id = v_judge.id;
  return true;
end $$;

create function public.estimate_judge_cost(p_model text,p_provider text,p_input_tokens bigint,p_output_tokens bigint,p_count integer)
returns text language sql stable security definer set search_path = pg_catalog, pg_temp as $$
  select (app.credit_cost(price,p_input_tokens,p_output_tokens,0,0)*p_count)::text
  from public.tenant_budgets b join app.credit_prices price on price.version = b.price_version
    and price.provider = p_provider and price.model = p_model
  where b.tenant_id = app.current_tenant_id()
$$;

create function app.clear_deleted_profile_judge_attribution() returns trigger
language plpgsql set search_path = pg_catalog, pg_temp as $$
begin
  update public.prompt_rubrics set created_by=null
    where tenant_id=old.tenant_id and created_by=old.user_id::text;
  update public.judgements set started_by=null,actor_email=null,
    completed_at=case when status in ('queued','running') then clock_timestamp() else completed_at end,
    status=case when status in ('queued','running') then 'cancelled' else status end
    where tenant_id=old.tenant_id and started_by=old.user_id::text;
  return old;
end $$;
revoke all on function app.clear_deleted_profile_judge_attribution() from public, web_anon, authenticated;
create trigger clear_deleted_profile_judge_attribution after delete on public.user_profiles
  for each row execute function app.clear_deleted_profile_judge_attribution();

do $$ declare sig text; had_create boolean := has_schema_privilege('tenant_definer','public','CREATE'); begin
  grant create on schema public to tenant_definer;
  foreach sig in array array[
    'public.control_judgement(uuid,uuid,text,text,boolean)', 'public.claim_judgement_work(uuid,integer,uuid,uuid)',
    'public.check_judgement_work(uuid,integer,uuid,uuid)',
    'public.publish_judgement_result(uuid,integer,uuid,uuid,uuid,text,text,bigint,uuid[])',
    'public.finish_judgement_work(uuid,integer,uuid,uuid,text,boolean)',
    'public.estimate_judge_cost(text,text,bigint,bigint,integer)'
  ] loop
    execute format('alter function %s owner to tenant_definer',sig);
  end loop;
  if not had_create then revoke create on schema public from tenant_definer; end if;
  foreach sig in array array[
    'app.judge_rubric_json(text,uuid)','app.insert_judge_rubric(text,uuid,uuid,integer,text,jsonb)',
    'app.judge_candidates(text,uuid,uuid,uuid)','app.judge_reply_text(jsonb)','app.judge_document_versions(text,uuid,uuid)',
    'app.judge_document_set_token(jsonb)',
    'app.fail_inactive_judgement(text,uuid)','app.judgement_json(text,uuid)','public.save_prompt_rubric(uuid,uuid,text,integer,jsonb)',
    'public.import_prompt_rubric(uuid,text,text,text,jsonb)','public.get_prompt_rubric(uuid,uuid)','public.list_prompt_rubrics(uuid)',
    'public.list_judge_eligibility(uuid,uuid)','public.preview_judgement(uuid,uuid,uuid)',
    'public.start_judgement(uuid,uuid,uuid,text,text,integer,text,text)','public.list_judgements(uuid,uuid)',
    'public.get_judgement(uuid,uuid,boolean)','public.get_judgement_results(uuid,uuid,bigint,boolean)',
    'public.control_judgement(uuid,uuid,text,text,boolean)',
    'public.claim_judgement_work(uuid,integer,uuid,uuid)','public.check_judgement_work(uuid,integer,uuid,uuid)',
    'public.publish_judgement_result(uuid,integer,uuid,uuid,uuid,text,text,bigint,uuid[])',
    'public.finish_judgement_work(uuid,integer,uuid,uuid,text,boolean)','public.estimate_judge_cost(text,text,bigint,bigint,integer)'
  ] loop
    execute format('revoke all on function %s from public, web_anon, authenticated',sig);
    execute format('grant execute on function %s to tenant_app, tenant_definer, service_role',sig);
  end loop;
end $$;

revoke all on function app.judge_work_row(text,uuid,integer,uuid,uuid,boolean) from public, web_anon, authenticated;
grant execute on function app.judge_work_row(text,uuid,integer,uuid,uuid,boolean) to tenant_definer;
notify pgrst, 'reload schema';
