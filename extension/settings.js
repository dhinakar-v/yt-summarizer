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
