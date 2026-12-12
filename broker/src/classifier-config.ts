// Classifier defaults. Not secrets, so they live in code: the same endpoint and model as Jev
// (src/decide.ts and src/config.ts JEV_MODEL default). CLASSIFIER_URL / CLASSIFIER_MODEL in the
// environment only override them.
export const CLASSIFIER_DEFAULT_URL = "https://openrouter.ai/api/alpha/decisions";
export const CLASSIFIER_DEFAULT_MODEL = "typesafe/jev-1.14";

// The key is OPENROUTER_API_KEY, the same variable Jev uses. It comes from the environment only and
// is never defaulted. A missing key makes the classifier deny with no network call.
export function classifierConfigFromEnv(env: Record<string, string | undefined>) {
  return {
    enabled: env["CLASSIFIER_ENABLED"] ?? "true", // on by default; only an explicit "false" turns it off
    apiKey: env["OPENROUTER_API_KEY"],
    url: env["CLASSIFIER_URL"],
    model: env["CLASSIFIER_MODEL"],
  };
}
