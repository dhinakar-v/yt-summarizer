// The one place that knows what is configurable. Stored in chrome.storage.local, in this browser profile only.
// Each job has a primary provider, "groq" or "openrouter". The other one is its fallback.
const DEFAULTS = {
  language: "English",
  source: "audio", // "audio" | "captions"
  groqKey: "",
  openrouterKey: "",
  audioPrimary: "groq",
  groqAudioModel: "whisper-large-v3",
  openrouterAudioModel: "fish-audio/transcribe-2-pro:free",
  summaryPrimary: "groq",
  groqModel: "openai/gpt-oss-120b",
  openrouterModel: "openrouter/free",
};

export const loadSettings = () => chrome.storage.local.get(DEFAULTS);
export const saveSettings = (changes) => chrome.storage.local.set(changes);

// What Groq last said about each model's limits, kept beside the settings. The helper's docstring lists the fields.
// `at` is when Groq said it, and the seconds count from then.
export const LIMITS = "groqLimits:";
export const saveLimits = (model, limits) => chrome.storage.local.set({ [LIMITS + model]: { ...limits, at: Date.now() } });
export async function clearLimits() {
  const saved = Object.keys(await chrome.storage.local.get()).filter((key) => key.startsWith(LIMITS));
  await chrome.storage.local.remove(saved);
}
