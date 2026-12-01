-- Migration date: 2026-11-27
-- Z.ai and Cohere keys are saved like xAI's, per user or per organization, and
-- take the same per-user on/off preference. DeepSeek chat reuses the existing
-- 'deepseek' key (the same api.deepseek.com key as DeepSeek web search), so it
-- needs no new provider name. Existing key rows and grants are unchanged.
alter table public.user_api_keys
  drop constraint if exists user_api_keys_provider_check;
alter table public.user_api_keys
  add constraint user_api_keys_provider_check
  check (provider in ('claude', 'gemini', 'openai', 'kimi', 'azure_openai', 'mistral', 'openrouter', 'vercel', 'opencode-go', 'bedrock', 'azure', 'azure-foundry', 'vertex', 'xai', 'zai', 'cohere', 'custom', 'courtlistener', 'brave', 'tavily', 'deepseek'));

alter table public.org_api_keys
  drop constraint if exists org_api_keys_provider_check;
alter table public.org_api_keys
  add constraint org_api_keys_provider_check
  check (provider in ('claude', 'gemini', 'openai', 'kimi', 'azure_openai', 'mistral', 'openrouter', 'vercel', 'opencode-go', 'bedrock', 'azure', 'azure-foundry', 'vertex', 'xai', 'zai', 'cohere', 'custom', 'courtlistener', 'brave', 'tavily', 'deepseek'));

create or replace function public.set_user_provider_enabled(
  p_user_id text, p_provider text, p_enabled boolean
) returns boolean language plpgsql security definer set search_path = public, pg_temp as $$
declare affected integer;
begin
  if p_user_id is null or p_user_id = '' or p_enabled is null or p_provider is null or p_provider not in (
    'claude','gemini','openai','kimi','mistral','openrouter','vercel','opencode-go',
    'azure_openai','bedrock','azure','azure-foundry','vertex','xai','zai','cohere','custom','courtlistener'
  ) then raise exception 'invalid_provider_preference'; end if;
  update public.user_profiles
     set provider_enabled = case when p_provider in ('azure','azure_openai')
           then coalesce(provider_enabled, '{}'::jsonb) || jsonb_build_object(
             'azure',p_enabled,'azure_openai',p_enabled)
           else jsonb_set(coalesce(provider_enabled, '{}'::jsonb),
             array[p_provider], to_jsonb(p_enabled), true) end,
         updated_at = now()
   where user_id = p_user_id;
  get diagnostics affected = row_count;
  return affected = 1;
end; $$;
revoke all on function public.set_user_provider_enabled(text,text,boolean)
  from public, web_anon, authenticated;
grant execute on function public.set_user_provider_enabled(text,text,boolean) to service_role;

notify pgrst, 'reload schema';
