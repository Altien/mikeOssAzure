// The member has a credential only where their organisation opted in.
import { getTenantSettings, type MemberKeyPolicy, type TenantSettings } from "../tenantSettings";
import { catalogAppModelId, providerForModel } from "./models";
import { ProviderConfigurationError } from "./providerErrors";
import { getConfiguredModel } from "./registry";
import type { UserApiKeys } from "./types";

/** Providers that take a single API key: the only ones a member may supply. */
export const MEMBER_KEY_PROVIDERS = [
  "claude", "gemini", "openai", "mistral", "kimi", "xai", "zai", "deepseek", "cohere", "openrouter", "vercel", "opencode-go",
] as const;
export type MemberKeyProvider = (typeof MEMBER_KEY_PROVIDERS)[number];

export function isMemberKeyProvider(provider: string): provider is MemberKeyProvider {
  return (MEMBER_KEY_PROVIDERS as readonly string[]).includes(provider);
}

function providerOf(model: string): string | null {
  try {
    return providerForModel(model);
  } catch {
    return null;
  }
}

export function memberKeyPolicy(provider: string, settings: TenantSettings | null): MemberKeyPolicy {
  if (!isMemberKeyProvider(provider)) return "off";
  const policy = settings?.member_key_policies?.[provider];
  return policy === "listed" || policy === "any" ? policy : "off";
}

/** The approved model IDs for listed mode, in the application ID format. */
export function listedMemberModels(provider: string, settings: TenantSettings | null): string[] {
  if (!isMemberKeyProvider(provider)) return [];
  return (settings?.install_member_key_models?.[provider] ?? settings?.member_key_models ?? [])
    .filter((model) => providerOf(model) === provider);
}

/** Apply the current policy to a provider's catalogue IDs. */
export function allowedMemberCatalogIds<T>(
  provider: MemberKeyProvider, entries: readonly T[], id: (entry: T) => string, settings: TenantSettings | null,
): T[] {
  const policy = memberKeyPolicy(provider, settings);
  if (policy === "off") return [];
  if (policy === "any") return [...entries];
  const listed = new Set(listedMemberModels(provider, settings));
  return entries.filter((entry) => listed.has(catalogAppModelId(provider, id(entry))));
}

/** Resolve a member's saved model against the current provider policy. */
export async function memberApiKeysFor(
  model: string, apiKeys?: UserApiKeys, { failOnPolicyChange = false } = {},
): Promise<UserApiKeys | undefined> {
  if (!apiKeys?.memberKeys || getConfiguredModel(model)) return undefined;
  const provider = providerOf(model);
  const key = provider ? apiKeys?.memberKeys?.[provider]?.trim() : undefined;
  if (!provider || !isMemberKeyProvider(provider) || !key || apiKeys?.disabledProviders?.includes(provider)) return undefined;
  const prefix = `${provider}/`;
  const rawId = model.startsWith(prefix) ? model.slice(prefix.length) : model;
  const appId = catalogAppModelId(provider, rawId);
  if (!apiKeys?.memberModelSelections?.[provider]?.includes(appId)) return undefined;
  const settings = await getTenantSettings({ fresh: true });
  const policy = memberKeyPolicy(provider, settings);
  if (policy === "off" || (policy === "listed" && !listedMemberModels(provider, settings).includes(appId))) {
    // An in-flight personal selection can outlive the policy that authorised it.
    // Stop before dispatch so the request cannot spend a shared credential instead.
    if (failOnPolicyChange) {
      throw new ProviderConfigurationError("Your organisation changed which models you can use with your key. Choose an available model and try again.");
    }
    return undefined;
  }
  return { [provider]: key, keySources: { [provider]: "user" } } as UserApiKeys;
}
