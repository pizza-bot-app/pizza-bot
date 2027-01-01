/** Registers built-in inference providers. */
import type { ModelProvider, ModelRegistry, ProviderConfigPort } from "@pizza-bot/core";
import { expandMcpEnvVars } from "@pizza-bot/plugin-sdk";
import { BedrockLangChainModelProvider } from "./providers/bedrock/index.js";
import { AnthropicLangChainModelProvider } from "./providers/anthropic.js";
import { GoogleLangChainModelProvider } from "./providers/google.js";
import { OpenAiLangChainModelProvider } from "./providers/openai.js";
import { OpenRouterLangChainModelProvider } from "./providers/openrouter.js";
import { RequestyLangChainModelProvider } from "./providers/requesty.js";
import { OpperLangChainModelProvider } from "./providers/opper.js";
import { UberLlmLangChainModelProvider } from "./providers/uberllm.js";
import { CheaperInferenceLangChainModelProvider } from "./providers/cheaperinference.js";
import { TrustedRouterLangChainModelProvider } from "./providers/trustedrouter.js";
import { LlmtrLangChainModelProvider } from "./providers/llmtr.js";
import { MorseLangChainModelProvider } from "./providers/morse.js";
import { AtlaraLangChainModelProvider } from "./providers/atlara.js";
import { InferLangChainModelProvider } from "./providers/infer.js";
import { ScrokroadLangChainModelProvider } from "./providers/scrokroad.js";
import { HopscotchLangChainModelProvider } from "./providers/hopscotch.js";
import { GmiCloudLangChainModelProvider } from "./providers/gmicloud.js";
import { HaryAiLangChainModelProvider } from "./providers/haryai.js";
import { Bf16LangChainModelProvider } from "./providers/bf16.js";
import { NodecodeLangChainModelProvider } from "./providers/nodecode.js";
import { AiApiNetworkLangChainModelProvider } from "./providers/wagent-aiapi-network.js";
import { VoightLangChainModelProvider } from "./providers/voight.js";
import { LiteLLMLangChainModelProvider } from "./providers/litellm.js";
import { OllamaLangChainModelProvider } from "./providers/ollama.js";
import { LlamaAppLangChainModelProvider, LlamaCppLangChainModelProvider } from "./providers/llamacpp.js";

type ProviderFactory = () => ModelProvider;

const FACTORIES: readonly ProviderFactory[] = [
  () => new BedrockLangChainModelProvider(),
  () => new AnthropicLangChainModelProvider(),
  () => new GoogleLangChainModelProvider(),
  () => new OpenAiLangChainModelProvider(),
  () => new OpenRouterLangChainModelProvider(),
  () => new RequestyLangChainModelProvider(),
  () => new OpperLangChainModelProvider(),
  () => new UberLlmLangChainModelProvider(),
  () => new CheaperInferenceLangChainModelProvider(),
  () => new TrustedRouterLangChainModelProvider(),
  () => new LlmtrLangChainModelProvider(),
  () => new MorseLangChainModelProvider(),
  () => new AtlaraLangChainModelProvider(),
  () => new InferLangChainModelProvider(),
  () => new ScrokroadLangChainModelProvider(),
  () => new HopscotchLangChainModelProvider(),
  () => new GmiCloudLangChainModelProvider(),
  () => new HaryAiLangChainModelProvider(),
  () => new Bf16LangChainModelProvider(),
  () => new NodecodeLangChainModelProvider(),
  () => new AiApiNetworkLangChainModelProvider(),
  () => new VoightLangChainModelProvider(),
  () => new LiteLLMLangChainModelProvider(),
  () => new OllamaLangChainModelProvider(),
  () => new LlamaCppLangChainModelProvider(),
  () => new LlamaAppLangChainModelProvider(),
];

/** A built-in provider with no saved settings, so only environment credentials apply. */
export function createBuiltinProvider(id: string): ModelProvider | undefined {
  for (const create of FACTORIES) {
    const provider = create();
    if (provider.id === id) return provider;
  }
  return undefined;
}

/** Resolve saved secret references before a provider can build its first model. */
export async function registerBuiltinProviders(registry: ModelRegistry, configs?: ProviderConfigPort): Promise<void> {
  const bedrockConfig = configs?.getConfig("bedrock");
  const configuredProfile = bedrockConfig?.method === "aws-profile"
    ? bedrockConfig.values.profile?.trim() || undefined
    : undefined;
  const providers = FACTORIES.map((create) => create()).map((provider) =>
    configuredProfile && provider.id === "bedrock"
      ? new BedrockLangChainModelProvider({ profile: configuredProfile })
      : provider
  );
  for (const provider of providers) {
    const saved = configs?.getConfig(provider.id);
    if (saved && provider.configure) {
      // Expand secret references in memory; persisted config remains indirect.
      // A saved config can stop validating once its env references change, and one
      // provider must not keep the backend from starting; it stays unconfigured.
      try {
        provider.configure(expandMcpEnvVars({ method: saved.method, values: saved.values }));
      } catch (err) {
        console.warn(
          `[providers] ignoring saved ${provider.id} settings: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    registry.register(provider);
  }
}
