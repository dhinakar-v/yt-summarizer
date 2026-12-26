// The one place that knows what is configurable. Stored in chrome.storage.local, in this browser profile only.
// Each job has a primary provider, "groq" or "openrouter". The other one is its fallback.
export const DEFAULTS = {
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
  fishKey: "",
  elevenlabsKey: "",
  listenPrimary: "fish", // a service in SPEECH
  listenFallback: "openrouter", // another one, or "none"
  fishSpeechModel: "s3-pro-free",
  fishVoice: "933563129e564b19a115bedd57b7406a", // Sarah
  elevenlabsSpeechModel: "eleven_v4",
  elevenlabsVoice: "EXAVITQu4vr4xnSDxMaL", // Sarah
  openrouterSpeechModel: "heygen/heygen-voice-1-turbo:free",
  openrouterVoice: "nadine",
  phononSpeechModel: "phonon-31m-en",
  phononVoice: "Maeve",
  listenSpeed: 1,
  listenVolume: 1,
  listenShortcuts: true,
};

export const loadSettings = () => chrome.storage.local.get(DEFAULTS);
export const SPEECH = { fish: "Fish Audio", elevenlabs: "ElevenLabs", openrouter: "OpenRouter", phonon: "Phonon" };
/** Whether a choice from speechChoices can be used. Phonon runs on this PC, so it has no key. */
export const canSpeak = ({ service, key }) => service === "phonon" || Boolean(key);

/** The service that reads summaries aloud, then its fallback if there is one, as the helper wants them. */
export function speechChoices(settings) {
  const services = [settings.listenPrimary, settings.listenFallback].filter((service) => service !== "none");
  return services.map((service) => ({ service, model: settings[`${service}SpeechModel`], voice: settings[`${service}Voice`], key: settings[`${service}Key`] }));
}

export const saveSettings = (changes) => chrome.storage.local.set(changes);

// What Groq last said about each model's limits, kept beside the settings. The helper's docstring lists the fields.
// `at` is when Groq said it, and the seconds count from then.
export const LIMITS = "groqLimits:";
export const saveLimits = (model, limits) => chrome.storage.local.set({ [LIMITS + model]: { ...limits, at: Date.now() } });
export async function clearLimits() {
  const saved = Object.keys(await chrome.storage.local.get()).filter((key) => key.startsWith(LIMITS));
  await chrome.storage.local.remove(saved);
}

// What each speech service did today in this browser, from the helper's "used" and "refused" messages.
export const SPEECH_USE = "speechUsage:";
let lastRecorded = Promise.resolve();
export function recordSpeechUse({ type, service, characters, retrySeconds }) {
  const id = SPEECH_USE + service;
  lastRecorded = lastRecorded.then(async () => { // one at a time, so that no message is lost
    const saved = (await chrome.storage.local.get(id))[id], day = new Date().toDateString();
    const today = saved?.day === day ? saved : { ...saved, day, requests: 0, characters: 0 }; // a refusal can outlast the day
    const news = type === "refused" ? { refusedAt: Date.now(), retrySeconds }
      : { requests: today.requests + 1, characters: today.characters + characters };
    await chrome.storage.local.set({ [id]: { ...today, ...news } });
  });
}
