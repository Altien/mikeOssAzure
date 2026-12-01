"use client";

import { useCallback, useEffect, useState } from "react";
import { ByokProviderModal } from "@/app/components/settings/ByokProviderModal";
import { ConnectorCard } from "@/app/components/settings/ConnectorCard";
import { SettingsHeading } from "@/app/components/settings/SettingsHeading";
import { SettingsDescription } from "@/app/components/settings/SettingsText";
import { RouterSettingsSection } from "@/app/components/settings/RouterSettingsSection";
import { MODEL_API_KEY_FIELDS, ModelProviderIcon } from "@/app/components/settings/modelProviders";
import { ROUTER_SLUGS, type RouterSlug } from "@/app/components/assistant/ModelToggle";
import { useWorkspace } from "@/app/contexts/WorkspaceContext";
import { routerSelectionsFromLists } from "@/app/hooks/useModelRouterSelections";
import { getOrgApiKeys, saveInstallMemberKeyPolicy, saveOrgRouterModels, type ApiKeyProvider, type MemberKeyPolicy, type OrgApiKeySettings } from "@/app/lib/mikeApi";
import { userFacingApiError } from "@/app/lib/userFacingError";
import { PillButtonUI } from "@mike/ui";

const LOAD_ERROR = "The organization's model providers could not be loaded.";

export function OrganizationProviderKeys({ orgId, orgName }: { orgId: string; orgName: string }) {
  const { refreshOrgApiKeys } = useWorkspace();
  const [settings, setSettings] = useState<OrgApiKeySettings | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selectedProvider, setSelectedProvider] = useState<ApiKeyProvider | null>(null);
  const [policyProvider, setPolicyProvider] = useState<RouterSlug | null>(null);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const load = useCallback(async () => {
    setLoadError(null);
    try { setSettings(await getOrgApiKeys(orgId)); }
    catch (error) { setLoadError(userFacingApiError(error, LOAD_ERROR)); }
  }, [orgId]);
  useEffect(() => { void load(); }, [load]);
  const applied = useCallback((next: OrgApiKeySettings) => {
    setSettings(next);
    void refreshOrgApiKeys();
  }, [refreshOrgApiKeys]);
  const loading = settings === null && loadError === null;
  const canManageModels = settings?.can_manage_models === true;
  const hasOrgKey = (provider: ApiKeyProvider) => settings?.keys.sources?.[provider] != null;
  const isEnabled = (provider: ApiKeyProvider) => !!settings?.keys[provider] && settings?.keys.enabled?.[provider] !== false;
  const selected = MODEL_API_KEY_FIELDS.find((field) => field.provider === selectedProvider) ?? null;
  async function saveModels(provider: RouterSlug, models: string[]): Promise<boolean> {
    try { applied(await saveOrgRouterModels(orgId, provider, models)); return true; }
    catch { return false; }
  }
  async function savePolicy(provider: RouterSlug, mode: MemberKeyPolicy, models?: string[]): Promise<boolean> {
    setSavingPolicy(true);
    setPolicyError(null);
    try { applied(await saveInstallMemberKeyPolicy(orgId, provider, mode, models)); return true; }
    catch (error) {
      setPolicyError(userFacingApiError(error, "The member key settings could not be saved. Please try again."));
      return false;
    } finally { setSavingPolicy(false); }
  }
  const renderCard = (field: (typeof MODEL_API_KEY_FIELDS)[number]) => {
    const saved = hasOrgKey(field.provider);
    const supportsModels = (ROUTER_SLUGS as readonly string[]).includes(field.provider);
    return <ConnectorCard key={field.provider} kind="provider" name={field.name}
      icon={<ModelProviderIcon field={field} loading={loading} />}
      onOpen={canManageModels && saved && supportsModels ? () => setSelectedProvider(field.provider) : undefined}
      action={loading ? <span className="block h-5 w-9 animate-pulse rounded-full bg-gray-200" /> :
        <span className="text-sm text-gray-500">{isEnabled(field.provider) ? "On" : "Off"}</span>} />;
  };
  if (loadError) return <div className="space-y-3" role="alert"><SettingsDescription>{loadError}</SettingsDescription><PillButtonUI tone="white" size="sm" onClick={() => void load()}>Try again</PillButtonUI></div>;
  const savedFields = MODEL_API_KEY_FIELDS.filter((field) => !loading && hasOrgKey(field.provider));
  return <>
    <div className="@container space-y-8"><section aria-labelledby="org-providers-saved" className="space-y-3">
      <SettingsHeading id="org-providers-saved">Organisation providers</SettingsHeading>
      <SettingsDescription>Your deployment administrator manages the shared keys. Choose which models members can use with those keys.</SettingsDescription>
      {loading ? <span className="block h-5 w-56 max-w-full animate-pulse rounded bg-gray-200" /> : savedFields.length === 0 ?
        <SettingsDescription>This organization has no centrally managed model providers configured.</SettingsDescription> :
        <div className="grid grid-cols-1 gap-3 @min-[32rem]:grid-cols-2">{savedFields.map(renderCard)}</div>}
    </section></div>
    {settings?.can_manage_member_keys && <section aria-labelledby="org-member-key-policy" className="space-y-3">
      <SettingsHeading id="org-member-key-policy">Members’ own keys</SettingsHeading>
      <SettingsDescription>Choose which providers members can use with their own keys in this installation.</SettingsDescription>
      <label className="block text-sm">
        Provider
        <select className="ml-2 rounded border border-gray-300" value={policyProvider ?? ""}
          onChange={(event) => setPolicyProvider((event.target.value || null) as RouterSlug | null)}>
          <option value="">Choose a provider</option>
          {MODEL_API_KEY_FIELDS.filter((field) => Object.hasOwn(settings.member_key_policies ?? {}, field.provider))
            .map((field) => <option key={field.provider} value={field.provider}>{field.name}</option>)}
        </select>
      </label>
      {policyProvider && <label className="block text-sm">
        Member key policy
        <select className="ml-2 rounded border border-gray-300" disabled={savingPolicy}
          value={settings.member_key_policies?.[policyProvider] ?? "off"}
          onChange={(event) => void savePolicy(policyProvider, event.target.value as MemberKeyPolicy)}>
          <option value="off">Off</option>
          <option value="listed">Listed models</option>
          <option value="any">Any model their key can access</option>
        </select>
      </label>}
      {policyError && <p role="alert" className="text-sm text-red-600">{policyError}</p>}
      {policyProvider && settings.member_key_policies?.[policyProvider] === "listed" &&
        <RouterSettingsSection provider={policyProvider} store={{
          configured: () => true, selections: routerSelectionsFromLists(settings.member_key_models),
          settings: settings.keys.settings, workspace: orgId,
          save: (provider, models) => savePolicy(provider, "listed", models),
          description: "Choose the models members can use with their own key.",
        }} />}
    </section>}
    {canManageModels ? <ByokProviderModal provider={selected} store={{
      hasSavedKey: selected ? hasOrgKey(selected.provider) : false, settings: settings?.keys.settings,
      save: async () => false, breadcrumb: orgName,
      routerModels: { configured: hasOrgKey, selections: routerSelectionsFromLists(settings?.router_models),
        settings: settings?.keys.settings, save: saveModels, workspace: orgId,
        description: "Choose the models members can use with the organisation’s shared key." },
    }} onClose={() => setSelectedProvider(null)} /> : null}
  </>;
}
