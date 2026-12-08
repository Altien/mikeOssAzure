// The Pi target for a Mike model id, from the provider that serves it.
import { notOfferedOnDesktopMessage } from "../../desktop";
import { ProviderConfigurationError } from "../providerErrors";
import { usableProviderFor } from "../providerConfig";
import type { Provider, UserApiKeys } from "../types";
import type { LoadedPi } from "./load";
import { OWN_TARGETS, type PiTarget, type TargetBuilder } from "./models";
import { PROVIDER_TARGETS } from "./providerTargets";

const TARGETS: Record<Provider, TargetBuilder> = {
  ...OWN_TARGETS,
  ...PROVIDER_TARGETS,
  vercel: () => {
    throw new ProviderConfigurationError(notOfferedOnDesktopMessage("Vercel AI Gateway"));
  },
  // Dev divergence (sync-log: c7506bff): these providers are web-only in dev;
  // the desktop Pi layer does not offer them.
  kimi: () => {
    throw new ProviderConfigurationError(notOfferedOnDesktopMessage("Kimi"));
  },
  azureOpenai: () => {
    throw new ProviderConfigurationError(notOfferedOnDesktopMessage("Azure OpenAI (legacy)"));
  },
  zai: () => {
    throw new ProviderConfigurationError(notOfferedOnDesktopMessage("ZAI"));
  },
  deepseek: () => {
    throw new ProviderConfigurationError(notOfferedOnDesktopMessage("DeepSeek"));
  },
  cohere: () => {
    throw new ProviderConfigurationError(notOfferedOnDesktopMessage("Cohere"));
  },
  meta: () => {
    throw new ProviderConfigurationError(notOfferedOnDesktopMessage("Meta"));
  },
};

export async function resolvePiTarget(
  pi: LoadedPi,
  model: string,
  apiKeys?: UserApiKeys,
): Promise<PiTarget> {
  return TARGETS[usableProviderFor(model, apiKeys)]({ pi, model, apiKeys });
}
