// Classifier defaults. Not secrets, so they live in code. Same endpoint and model as Jev
// (src/decide.ts and src/config.ts JEV_MODEL default). The API key is never here: it comes from
// CLASSIFIER_API_KEY in the environment only. Env CLASSIFIER_URL / CLASSIFIER_MODEL can override.
export const CLASSIFIER_DEFAULT_URL = "https://openrouter.ai/api/alpha/decisions";
export const CLASSIFIER_DEFAULT_MODEL = "typesafe/jev-1.14";
