-- Judge the conversation, not just the reply to the prompt.
--
-- 0258 offered a judgement only on the assistant reply that directly answered
-- a project prompt, and judged that reply alone. A good result often needs
-- follow-up turns ("finish the memo"), so any later assistant reply in the same
-- chat is now judgeable against the most recent prompt sent before it.
--
-- The returned `content` keeps its signature but now holds the transcript up to
-- and including the reply, as one JSON string. app.judge_reply_text returns a
-- JSON string unchanged, so preview and start judge the whole conversation.
create or replace function app.judge_candidates(p_tenant text, p_project_id uuid, p_chat_id uuid, p_message_id uuid default null)
returns table(message_id uuid, prompt_id uuid, rubric_id uuid, rubric_version integer, answer_model text, content jsonb)
language sql stable set search_path = pg_catalog, pg_temp as $$
  select a.id, question.prompt_id, rubric.id, rubric.version, a.answer_model, to_jsonb(transcript.text)
    from public.chats chat
    join public.chat_messages a on a.tenant_id = chat.tenant_id and a.chat_id = chat.id and a.role = 'assistant'
    join public.chat_messages input on input.tenant_id = chat.tenant_id and input.chat_id = chat.id
      and input.id = a.memory_input_message_id and input.role = 'user'
    -- The reply's own request when it came from a prompt, otherwise the latest
    -- prompt sent before that request.
    join lateral (
      select q.prompt_id from public.chat_messages q
        where q.tenant_id = chat.tenant_id and q.chat_id = chat.id and q.role = 'user' and q.prompt_id is not null
          and (q.id = input.id or (q.created_at, q.id) < (input.created_at, input.id))
        order by (q.id = input.id) desc, q.created_at desc, q.id desc limit 1
    ) question on true
    join public.project_prompts prompt on prompt.tenant_id = chat.tenant_id and prompt.id = question.prompt_id
      and prompt.project_id = chat.project_id
    join lateral (
      select r.id, r.version from public.prompt_rubrics r
        where r.tenant_id = chat.tenant_id and r.project_id = chat.project_id and r.prompt_id = prompt.id
        order by r.version desc limit 1
    ) rubric on true
    cross join lateral (
      select string_agg(case m.role when 'user' then 'User' else 'Assistant' end || E':\n' || app.judge_reply_text(m.content),
          E'\n\n' order by m.created_at, m.role = 'assistant', m.id) as text
        from public.chat_messages m
        where m.tenant_id = chat.tenant_id and m.chat_id = chat.id and m.role in ('user', 'assistant')
          and m.content is not null and (m.id = input.id or (m.created_at, m.id) <= (a.created_at, a.id))
    ) transcript
    where chat.tenant_id = p_tenant and chat.project_id = p_project_id and chat.id = p_chat_id
      and chat.archived_at is null and a.content is not null and (p_message_id is null or a.id = p_message_id)
      and exists(select 1 from public.rubric_criteria c where c.tenant_id = chat.tenant_id and c.rubric_id = rubric.id)
$$;
