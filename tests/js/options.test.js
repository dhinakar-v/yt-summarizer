import { afterEach, expect, test, vi } from "vitest";
import { fakeChrome, openPage } from "./fakes.js";

const GROQ = "https://api.groq.com/openai/v1/models";
const OPENROUTER = "https://openrouter.ai/api/v1";
const free = { prompt: "0", completion: "0" }, paid = { prompt: "0.1", completion: "0.2" };
const model = (id, pricing, context_length = 128000, output_modalities = ["text"]) =>
  ({ id, pricing, context_length, architecture: { output_modalities } });
const speaks = (id, voice) => ({ id, output_modalities: [{ type: "speech", supported_parameters: { voice } }] });
const FISH_VOICES = "https://api.fish.audio/model?language=en&sort_by=score&page_size=40&source=voice_design&source=licensed";
const ELEVEN = "https://api.elevenlabs.io/v1", SARAH = "933563129e564b19a115bedd57b7406a", RESETS = new Date(2027, 0, 19, 5, 30).getTime();
const PAGES = {
  [`${OPENROUTER}/audio/speech/models`]: { data: [speaks("heygen/heygen-voice-1-turbo:free", { type: "enum", values: ["nadine", "bram"] }),
    speaks("no-list:free", { type: "unknown" }), speaks("paid/voice", { type: "enum", values: ["x"] })] },
  [FISH_VOICES]: { items: [{ _id: SARAH, title: "Sarah", tags: ["female", "young", "soft", "breathy"] }, { _id: "e1", title: "Ethan", tags: [] }] },
  "https://api.fish.audio/wallet/self/api-credit": { credit: "0" },
  [`${ELEVEN}/voices`]: { voices: [{ voice_id: "EXAVITQu4vr4xnSDxMaL", name: "Sarah - Mature" }, { voice_id: "r1", name: "Roger" }] },
  [`${ELEVEN}/user/subscription`]: { character_count: 474, character_limit: 10000, next_character_count_reset_unix: RESETS / 1000 },
  [GROQ]: { data: [{ id: "whisper-large-v3", context_window: 448 }, { id: "openai/gpt-oss-120b", context_window: 131072 },
    { id: "gpt-oss-safeguard", context_window: 131072 }, { id: "tiny", context_window: 8000 }] },
  [`${OPENROUTER}/models?output_modalities=transcription`]: { data: [model("a/speech", paid), model("a/speech:batch", paid)] },
  [`${OPENROUTER}/models`]: { data: [model("z/paid", paid), model("openrouter/free", free), model("small", free, 100), model("draws", free, 128000, ["text", "image"])] },
};
const $ = (id) => document.getElementById(id);
const field = (provider) => document.querySelector(`.key[data-provider=${provider}]`);
const optionsOf = (id) => [...$(id).querySelectorAll("optgroup")].map((g) => [g.label, [...g.children].map((o) => o.value)]);
const says = (id, text) => vi.waitFor(() => expect($(id).textContent).toContain(text));
const card = (id) => $(id).closest(".card");
const row = (id, part) => card(id).querySelector(`summary .${part}`).textContent; // what shows while it is closed
const problem = (id) => row(id, "problem");
const today = (hours, minutes) => new Date(2026, 11, 26, hours, minutes).getTime();
const at = (time) => vi.useFakeTimers({ toFake: ["Date"], now: time });
const GPT = "groqLimits:openai/gpt-oss-120b", WHISPER = "groqLimits:whisper-large-v3";
let chrome;

afterEach(() => vi.useRealTimers());

async function open(local = {}, statuses = {}, usage = {}) {
  chrome = fakeChrome({ local: { ...local } });
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const status = statuses[url] ?? 200;
    if (status === "offline") throw new TypeError("Failed to fetch");
    if (status.body) return new Response(JSON.stringify(status.body), { status: status.status });
    return new Response(JSON.stringify(url === `${OPENROUTER}/key` ? usage : PAGES[url]), { status });
  }));
  await openPage("options.html");
}
function saveKey(provider, key) {
  $(`${provider}Key`).value = key;
  field(provider).querySelector("form").requestSubmit();
}

test("without keys it asks for them and lists only what is public", async () => {
  await open();
  expect(field("groq").querySelector(".add").hidden).toBe(false);
  expect($("groqModelStatus").textContent).toBe("Add a Groq key to see its other models.");
  expect($("audioFallback").textContent).toBe("Add a Groq or OpenRouter key above to start. One is enough.");
  expect(fetch).not.toHaveBeenCalledWith(GROQ, expect.anything());
  expect(optionsOf("openrouterModel")).toEqual([["Free", ["openrouter/free"]], ["Paid", ["z/paid"]]]);
});

test("only suitable models are listed, and one that is gone is pointed out", async () => {
  await open({ groqKey: "gsk_1234567890123456" });
  expect(optionsOf("groqModel")).toEqual([["Models", ["openai/gpt-oss-120b"]]]);
  expect(optionsOf("groqAudioModel")).toEqual([["Models", ["whisper-large-v3"]]]);
  expect(optionsOf("openrouterAudioModel")).toEqual([["Free", []], ["Paid", ["a/speech"]]]);
  expect($("openrouterAudioModelStatus").textContent).toContain("no longer lists this model");
  expect($("openrouterAudioModel").value).toBe("fish-audio/transcribe-2-pro:free");
});

test("a new key is saved, masked and tested", async () => {
  await open();
  saveKey("groq", "  gsk_abcdefghijklmnop1234 ");
  await says("groqStatus", "Groq accepted this key.");
  expect(chrome.storage.local.data.groqKey).toBe("gsk_abcdefghijklmnop1234");
  expect(field("groq").querySelector(".masked").textContent).toBe("gsk_••••••••1234");
  expect(document.documentElement.innerHTML).not.toContain("abcdefghijklmnop");
  expect(fetch).toHaveBeenCalledWith(GROQ, { headers: { Authorization: "Bearer gsk_abcdefghijklmnop1234" } });
  await vi.waitFor(() => expect(optionsOf("groqModel")).toHaveLength(1));
  saveKey("openrouter", "a-plain-long-key-5678");
  await says("openrouterStatus", "OpenRouter accepted this key.");
  expect(field("openrouter").querySelector(".masked").textContent).toBe("••••••••5678");
});

test("an empty key is refused", async () => {
  await open();
  saveKey("groq", "  ");
  await says("groqStatus", "Paste a key first.");
  expect(chrome.storage.local.data).toEqual({});
});

test.each([[401, "Groq rejected this key.", "Groq rejected the saved key"],
  [500, "Couldn't check with Groq. Error 500", "Couldn't load the model list from Groq"],
  ["offline", "Couldn't check with Groq. Failed to fetch", "Couldn't load the model list from Groq"],
])("a failed check is explained: %s", async (status, tested, listed) => {
  await open({ groqKey: "short" }, { [GROQ]: status });
  expect(field("groq").querySelector(".masked").textContent).toBe("••••••••");
  expect($("groqModelStatus").textContent).toContain(listed);
  field("groq").querySelector(".test").click();
  await says("groqStatus", tested);
});

test("a key is deleted only after confirming", async () => {
  await open({ groqKey: "gsk_1234567890123456" });
  const remove = field("groq").querySelector(".delete");
  vi.stubGlobal("confirm", vi.fn(() => false));
  remove.click();
  expect(chrome.storage.local.data.groqKey).toBe("gsk_1234567890123456");
  confirm.mockReturnValue(true);
  remove.click();
  await says("groqStatus", "Key deleted.");
  expect(chrome.storage.local.data.groqKey).toBe("");
  expect(field("groq").querySelector(".saved").hidden).toBe(true);
});

test("changing the primary provider saves it and swaps the roles", async () => {
  await open({ groqKey: "g" });
  await says("summaryFallback", "No fallback yet. Add your OpenRouter key");
  const select = $("summaryPrimary");
  select.value = "openrouter";
  select.dispatchEvent(new Event("change"));
  await says("summaryFallback", "OpenRouter has no key, so Groq does this job.");
  expect([row("openrouterModel", "role"), row("groqModel", "role")]).toEqual(["Primary", "Fallback"]);
  expect([...$("summaryCards").children]).toEqual([card("openrouterModel"), card("groqModel")]);
  expect(chrome.storage.local.data.summaryPrimary).toBe("openrouter");
});

test("with both keys the fallback is named", async () => {
  await open({ groqKey: "g", openrouterKey: "o" });
  await says("audioFallback", "If it fails or hits a limit, OpenRouter is used instead.");
});

test("Groq's last reported limits are shown under the model they belong to", async () => {
  at(today(9, 4));
  await open({ groqKey: "g", [GPT]: { at: today(9, 2), requests: { limit: 1000, remaining: 988, resetSeconds: 180 }, tokensPerMinute: 8000 } });
  await says("groqModelLimits", "988 of 1,000 daily requests left. Resets ");
  expect($("groqModelLimits").textContent).toMatch(/Resets .*26.*9:05.*GMT.*8,000 tokens per minute.*Last checked .*9:02/);
  expect($("groqAudioModelLimits").textContent).toBe("Limits show here after Groq's next transcription.");
});

test("once Groq's reset time has passed, the old count is no longer shown", async () => {
  at(today(9, 30));
  await open({ groqKey: "g", [GPT]: { at: today(9, 2), requests: { limit: 1000, remaining: 0, resetSeconds: 180 } } });
  await says("groqModelLimits", "Limit of 1,000 daily requests. Last reset ");
  expect($("groqModelLimits").textContent).toMatch(/reset .*26.*9:05.*GMT/);
  expect($("groqModelLimits").textContent).not.toMatch(/left|per minute/);
});

test("a Groq refusal shows when to try again until that time, and links to the limits Groq doesn't report", async () => {
  const local = { groqKey: "g", [WHISPER]: { at: today(9, 2), retrySeconds: 480 } };
  at(today(9, 4));
  await open(local);
  await says("groqAudioModelLimits", "Limit reached. Try again after ");
  expect($("groqAudioModelLimits").textContent).toMatch(/after .*26.*9:10.*GMT/);
  expect(problem("groqAudioModelLimits")).not.toBe("");
  at(today(9, 11));
  await open(local);
  await says("groqAudioModelLimits", "See this model's limits on Groq");
  expect($("groqAudioModelLimits").textContent).not.toContain("Limit reached");
  expect(problem("groqAudioModelLimits")).toBe("");
  expect($("groqAudioModelLimits").querySelector("a").href).toBe("https://console.groq.com/settings/limits");
});

test("times on another day include the date", async () => {
  at(today(9, 4));
  await open({ groqKey: "g", [GPT]: { at: today(-10, 0), requests: { limit: 1000, remaining: 1, resetSeconds: 60 } } });
  await says("groqModelLimits", "Last reset ");
  expect($("groqModelLimits").textContent).toMatch(/25/);
});

test("a provider without a key has no limits line", async () => {
  await open({ [GPT]: { at: Date.now(), tokensPerMinute: 8000 } });
  await new Promise((r) => setTimeout(r));
  for (const line of document.querySelectorAll("[id$=Limits]:not([id^=phonon])")) expect(line.textContent).toBe("");
  expect(document.querySelectorAll("[id$=Limits]")).toHaveLength(8);
});

const pick = (id, value) => {
  $(id).value = value;
  $(id).dispatchEvent(new Event("change"));
};

test("Groq limits follow new replies and the chosen model", async () => {
  await open({ groqKey: "g", groqModel: "other", "groqLimits:other": { at: Date.now(), tokensPerMinute: 6000 } });
  await says("groqModelLimits", "6,000 tokens per minute");
  await chrome.storage.local.set({ [GPT]: { at: Date.now(), tokensPerMinute: 8000 } });
  pick("groqModel", "openai/gpt-oss-120b");
  await says("groqModelLimits", "8,000 tokens per minute");
  await chrome.storage.local.set({ [GPT]: { at: Date.now(), tokensPerMinute: 9000 } });
  await says("groqModelLimits", "9,000 tokens per minute");
});

test("deleting the Groq key erases its saved limits", async () => {
  await open({ groqKey: "g", [GPT]: { at: Date.now(), tokensPerMinute: 8000 }, [WHISPER]: { at: Date.now() } });
  await says("groqModelLimits", "8,000");
  vi.stubGlobal("confirm", () => true);
  field("groq").querySelector(".delete").click();
  await vi.waitFor(() => expect(chrome.storage.local.data).toEqual({ groqKey: "" }));
  await vi.waitFor(() => expect($("groqModelLimits").textContent).toBe(""));
});

const USAGE = { free_model_daily_requests: { used: 12, limit: 50, remaining: 38 }, usage_daily: 0.0042, usage_monthly: 3.4, limit: null };

test("a free OpenRouter model shows today's free requests and when they reset", async () => {
  await open({ openrouterKey: "o" }, {}, { data: USAGE });
  await says("openrouterModelLimits", "38 of 50 daily requests left, shared by all free models. Resets ");
  const midnightUtc = new Date(new Date().setUTCHours(24, 0, 0, 0)).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  expect($("openrouterModelLimits").textContent).toContain(midnightUtc);
  expect($("openrouterModelLimits").textContent).toContain("GMT");
  expect($("openrouterAudioModelLimits").textContent).toContain("38 of 50");
  expect(fetch).toHaveBeenCalledWith(`${OPENROUTER}/key`, { headers: { Authorization: "Bearer o" } });
});

test("a paid OpenRouter model shows what the key spent, and its cap when it has one", async () => {
  const paidModels = { openrouterKey: "o", openrouterModel: "z/paid", openrouterAudioModel: "a/speech" };
  await open(paidModels, {}, { data: USAGE });
  await says("openrouterModelLimits", "This key spent $0.0042 today and $3.40 this month.");
  expect($("openrouterModelLimits").textContent).not.toMatch(/free|cap/);
  await open(paidModels, {}, { data: { ...USAGE, limit: 5, limit_remaining: 1.6, limit_reset: "monthly" } });
  await says("openrouterModelLimits", "$1.60 left of its $5.00 monthly cap.");
  await open(paidModels, {}, { data: { ...USAGE, limit: 5, limit_remaining: 0, limit_reset: null } });
  await says("openrouterModelLimits", "$0.00 left of its $5.00 cap.");
  expect(problem("openrouterModelLimits")).not.toBe("");
});

test("used-up free requests stand out, and a missing count is explained", async () => {
  await open({ openrouterKey: "o" }, {}, { data: { ...USAGE, free_model_daily_requests: { used: 50, limit: 50, remaining: 0 } } });
  await says("openrouterModelLimits", "0 of 50 daily requests left");
  expect(problem("openrouterModelLimits")).not.toBe("");
  await open({ openrouterKey: "o" }, {}, { data: { ...USAGE, free_model_daily_requests: null } });
  await says("openrouterModelLimits", "OpenRouter doesn't report a free request limit for this key.");
});

test.each([[401, {}, "OpenRouter rejected the saved key"], ["offline", {}, "Couldn't load your usage from OpenRouter"],
  [200, {}, "Couldn't load your usage from OpenRouter"], [200, { data: {} }, "Couldn't load your usage from OpenRouter"],
])("failing to read OpenRouter usage is explained and leaves the rest working: %s %o", async (status, usage, text) => {
  await open({ openrouterKey: "o", openrouterModel: "z/paid" }, { [`${OPENROUTER}/key`]: status }, usage);
  await says("openrouterModelLimits", text);
  expect(optionsOf("openrouterModel")).toHaveLength(2);
});

test("OpenRouter usage is read again when a job ends, not while it runs", async () => {
  const usage = { data: { ...USAGE } };
  await open({ openrouterKey: "o" }, {}, usage);
  await says("openrouterModelLimits", "38 of 50");
  const lookups = () => fetch.mock.calls.filter(([url]) => url === `${OPENROUTER}/key`).length;
  usage.data.free_model_daily_requests = { used: 13, limit: 50, remaining: 37 };
  await chrome.storage.session.set({ "job:jNQXAC9IVRw": { status: "working" } });
  await new Promise((r) => setTimeout(r));
  expect(lookups()).toBe(1);
  await chrome.storage.session.set({ "job:jNQXAC9IVRw": { status: "done" } });
  await says("openrouterModelLimits", "37 of 50");
  await chrome.storage.session.remove("job:jNQXAC9IVRw");
  expect(lookups()).toBe(2);
});

test("OpenRouter usage follows the key and the chosen model", async () => {
  await open({}, {}, { data: USAGE });
  saveKey("openrouter", "a-plain-long-key-5678");
  await says("openrouterModelLimits", "38 of 50");
  pick("openrouterModel", "z/paid");
  await says("openrouterModelLimits", "This key spent");
  vi.stubGlobal("confirm", () => true);
  field("openrouter").querySelector(".delete").click();
  await vi.waitFor(() => expect($("openrouterModelLimits").textContent).toBe(""));
});

test("a slow usage reply for a deleted key is dropped", async () => {
  await open({ openrouterKey: "o" }, {}, { data: USAGE });
  await says("openrouterModelLimits", "38 of 50");
  let answer;
  fetch.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
  await chrome.storage.session.set({ "job:jNQXAC9IVRw": { status: "error" } });
  await vi.waitFor(() => expect(answer).toBeDefined());
  await chrome.storage.local.set({ openrouterKey: "" });
  await vi.waitFor(() => expect($("openrouterModelLimits").textContent).toBe(""));
  answer(new Response(JSON.stringify({ data: USAGE })));
  await new Promise((r) => setTimeout(r, 20));
  expect($("openrouterModelLimits").textContent).toBe("");
});

test("used-up Groq requests stand out until they reset", async () => {
  const local = { groqKey: "g", [GPT]: { at: today(9, 2), requests: { limit: 1000, remaining: 0, resetSeconds: 180 } } };
  at(today(9, 4));
  await open(local);
  await says("groqModelLimits", "0 of 1,000 daily requests left");
  expect(problem("groqModelLimits")).not.toBe("");
  at(today(9, 6));
  await open(local);
  await says("groqModelLimits", "Last reset");
  expect(problem("groqModelLimits")).toBe("");
});

test("times use am and pm whatever the browser's language prefers", async () => {
  const format = Date.prototype.toLocaleString;
  vi.spyOn(Date.prototype, "toLocaleString").mockImplementation(function (_locale, options) { return format.call(this, "en-GB", options); });
  at(today(20, 50));
  await open({ groqKey: "g", [GPT]: { at: today(20, 47), requests: { limit: 100, remaining: 89, resetSeconds: 9540 } } });
  await says("groqModelLimits", "89 of 100 daily requests left");
  expect($("groqModelLimits").textContent).toMatch(/Resets 26 Dec, 11:26\spm GMT.*Last checked 26 Dec, 8:47\spm/);
  vi.restoreAllMocks();
});

const VOICE_KEYS = { fishKey: "fish-key", elevenlabsKey: "eleven-key", openrouterKey: "or-key" };
const choicesOf = (id) => [...$(id).options].map((o) => [o.value, o.disabled]);

test("any of the services can be the primary or the fallback, and picking the fallback as primary swaps them", async () => {
  await open({ ...VOICE_KEYS, listenFallback: "elevenlabs" });
  expect(choicesOf("listenPrimary").map(([id]) => id)).toEqual(["fish", "elevenlabs", "openrouter", "phonon"]);
  expect(choicesOf("listenFallback")).toEqual([["none", false], ["fish", true], ["elevenlabs", false], ["openrouter", false], ["phonon", false]]);
  await says("listenStatus", "Fish Audio reads your summaries. If it fails or hits a limit, ElevenLabs reads the whole summary instead.");
  const rows = () => [...$("listenCards").children].map((c) => [c.querySelector(".name").textContent, c.querySelector(".role").textContent]);
  expect(rows()).toEqual([["Fish Audio", "Primary"], ["ElevenLabs", "Fallback"], ["OpenRouter", "Not in use"], ["Phonon", "Not in use"]]);
  pick("listenPrimary", "elevenlabs");
  await says("listenStatus", "ElevenLabs reads your summaries. If it fails or hits a limit, Fish Audio");
  expect(chrome.storage.local.data).toMatchObject({ listenPrimary: "elevenlabs", listenFallback: "fish" });
  expect($("listenFallback").value).toBe("fish");
  expect(rows().slice(0, 2)).toEqual([["ElevenLabs", "Primary"], ["Fish Audio", "Fallback"]]);
  pick("listenPrimary", "openrouter");
  await says("listenStatus", "OpenRouter reads your summaries. If it fails or hits a limit, Fish Audio");
  pick("listenFallback", "none");
  await says("listenStatus", "OpenRouter reads your summaries. There is no fallback.");
  expect(chrome.storage.local.data.listenFallback).toBe("none");
});

test("Phonon needs no key, lists its voices and shows what it made on this PC", async () => {
  await open({ listenPrimary: "phonon", listenFallback: "none", "speechUsage:phonon": { day: new Date().toDateString(), requests: 4, characters: 4400 } });
  await says("listenStatus", "Phonon reads your summaries. There is no fallback.");
  expect($("listenStatus").textContent).not.toContain("key");
  await says("phononSpeechModelLimits", "No limit, since it runs on this PC. 4 recordings and 4,400 characters today in this browser.");
  await vi.waitFor(() => expect($("phononVoice").options).toHaveLength(30));
  expect($("phononVoice").value).toBe("Maeve");
  expect($("phononVoice").selectedOptions[0].textContent).toBe("Maeve (British, female)");
  expect(optionsOf("phononSpeechModel")).toEqual([["On this PC", ["phonon-31m-en"]]]);
  pick("phononVoice", "Easton");
  expect(chrome.storage.local.data.phononVoice).toBe("Easton");
  await chrome.storage.local.set({ "speechUsage:phonon": { day: new Date().toDateString(), requests: 5, characters: 5000 } });
  await says("phononSpeechModelLimits", "5 recordings");
});

test("chosen voice services without a key are pointed out until one is added", async () => {
  await open({ listenFallback: "elevenlabs" });
  await says("listenStatus", "To listen, add a key above for Fish Audio or ElevenLabs, or choose Phonon, which needs none.");
  saveKey("fish", "sk-fish-abcdefghijklmnop1234");
  await says("listenStatus", "ElevenLabs has no key. Add one above.");
  expect($("listenStatus").querySelector(".bad").textContent).toBe("ElevenLabs has no key. Add one above.");
  expect(field("fish").querySelector(".masked").textContent).toBe("sk-fish-••••••••1234");
  await says("fishStatus", "Fish Audio accepted this key.");
});

test("each service lists its free models and its voices, and the choice is saved", async () => {
  await open(VOICE_KEYS);
  await vi.waitFor(() => expect($("fishVoice").options).toHaveLength(2));
  const listed = (id) => [...$(id).options].map((o) => o.textContent);
  expect(listed("fishVoice")).toEqual(["Sarah (female, young, soft)", "Ethan"]);
  expect(listed("elevenlabsVoice")).toEqual(["Sarah - Mature", "Roger"]);
  expect(listed("openrouterVoice")).toEqual(["Nadine", "Bram"]);
  expect(listed("fishSpeechModel")).toEqual(["s3-pro-free"]);
  expect(listed("elevenlabsSpeechModel")).toEqual(["eleven_v4", "eleven_v3", "eleven_multilingual_v2"]);
  expect(listed("openrouterSpeechModel")).toEqual(["heygen/heygen-voice-1-turbo:free"]);
  pick("fishVoice", "e1");
  expect(chrome.storage.local.data.fishVoice).toBe("e1");
  expect(fetch).toHaveBeenCalledWith(`${ELEVEN}/voices`, { headers: { "xi-api-key": "eleven-key" } });
});

test("voices need a key, except OpenRouter's, and a missing or unreadable list is explained", async () => {
  await open();
  await says("fishVoiceStatus", "Add a Fish Audio key to see its voices.");
  await vi.waitFor(() => expect($("openrouterVoice").options).toHaveLength(2));
  await open({ ...VOICE_KEYS, fishVoice: "gone" }, { [`${ELEVEN}/voices`]: 500 });
  await says("fishVoiceStatus", "Fish Audio no longer lists this voice. Pick another one.");
  expect($("fishVoice").value).toBe("gone");
  await says("elevenlabsVoiceStatus", "Couldn't load the voices from ElevenLabs. Reload this page to try again.");
});

const denied = { status: 401, body: { detail: { status: "missing_permissions", message: "x" } } };

test("an ElevenLabs key with few permissions still gets the standard voices, and is told what to allow", async () => {
  await open(VOICE_KEYS, { [`${ELEVEN}/user/subscription`]: denied });
  const { getMockImplementation } = fetch, answer = getMockImplementation.call(fetch);
  fetch.mockImplementation((url, options = {}) => url === `${ELEVEN}/voices` && options.headers
    ? new Response(JSON.stringify(denied.body), { status: 401 }) : answer(url, options));
  saveKey("elevenlabs", "sk_abcdefghijklmnop5678");
  await says("elevenlabsStatus", "This key can't read your credits. In ElevenLabs, set its User permission to Access.");
  await says("elevenlabsSpeechModelLimits", "This key can't read your credits.");
  await vi.waitFor(() => expect($("elevenlabsVoice").options).toHaveLength(2));
});

test("each voice service shows its usage, limit and reset", async () => {
  at(today(9, 4));
  const day = new Date().toDateString();
  await open({ ...VOICE_KEYS, "speechUsage:fish": { day, requests: 12, characters: 5300 }, "speechUsage:openrouter": { day: "Fri Dec 25 2026", requests: 3, characters: 9 } },
    {}, { data: USAGE });
  await says("fishSpeechModelLimits", "12 recordings and 5,300 characters today in this browser. Fish Audio doesn't publish a limit or a reset time for its free model.");
  await says("elevenlabsSpeechModelLimits", "9,526 of 10,000 credits left, and each character uses one. Resets ");
  expect($("elevenlabsSpeechModelLimits").textContent).toMatch(/19.*5:30.*GMT.*0 recordings and 0 characters today/);
  await says("openrouterSpeechModelLimits", "38 of 50 daily requests left, shared by all free models. Resets ");
  expect($("openrouterSpeechModelLimits").textContent).toContain("0 recordings and 0 characters today");
  await chrome.storage.local.set({ "speechUsage:fish": { day, requests: 13, characters: 6000 } });
  await says("fishSpeechModelLimits", "13 recordings and 6,000 characters");
});

test("a voice service's refusal shows when to try again, and used-up credits stand out", async () => {
  at(today(9, 4));
  const local = { ...VOICE_KEYS, "speechUsage:fish": { day: new Date().toDateString(), requests: 1, characters: 5, refusedAt: today(9, 3), retrySeconds: 120 } };
  await open(local, { [`${ELEVEN}/user/subscription`]: { status: 200, body: { character_count: 10000, character_limit: 10000, next_character_count_reset_unix: RESETS / 1000 } } });
  await says("fishSpeechModelLimits", "Limit reached. Try again after ");
  expect($("fishSpeechModelLimits").textContent).toMatch(/after .*9:05/);
  expect(problem("fishSpeechModelLimits")).not.toBe("");
  await says("elevenlabsSpeechModelLimits", "0 of 10,000 credits left");
  expect(problem("elevenlabsSpeechModelLimits")).not.toBe("");
  at(today(9, 6));
  await open(local, { [`${ELEVEN}/user/subscription`]: "offline" });
  await says("fishSpeechModelLimits", "Last refused for its limit ");
  expect($("fishSpeechModelLimits").textContent).toContain("1 recording and 5 characters today");
  expect(problem("fishSpeechModelLimits")).toBe("");
  await says("elevenlabsSpeechModelLimits", "Couldn't load your usage from ElevenLabs. Reload this page to try again.");
});

test("deleting a voice service's key clears its limits", async () => {
  await open(VOICE_KEYS);
  await says("elevenlabsSpeechModelLimits", "credits left");
  vi.stubGlobal("confirm", () => true);
  field("elevenlabs").querySelector(".delete").click();
  await vi.waitFor(() => expect($("elevenlabsSpeechModelLimits").textContent).toBe(""));
});

/** Hold back the next reply from a URL, and return a function that sends it. */
function holdNext(url, body) {
  const answer = fetch.getMockImplementation();
  let send;
  fetch.mockImplementation((asked, options) => {
    if (asked !== url || send) return answer(asked, options);
    return new Promise((resolve) => { send = () => resolve(new Response(JSON.stringify(body))); });
  });
  return async () => {
    await vi.waitFor(() => expect(send).toBeDefined());
    return send;
  };
}
const used = (service, requests) => chrome.storage.local.set({ [`speechUsage:${service}`]: { day: new Date().toDateString(), requests, characters: 1 } });

test.each([
  ["openrouter", `${OPENROUTER}/key`, { data: { ...USAGE, free_model_daily_requests: { limit: 50, remaining: 49 } } }, "38 of 50", "49 of 50"],
  ["elevenlabs", `${ELEVEN}/user/subscription`, { character_count: 0, character_limit: 10000 }, "9,526 of", "10,000 of"],
])("a slow older usage reply never replaces a newer one: %s", async (service, url, old, newer, older) => {
  await open(VOICE_KEYS, {}, { data: USAGE });
  await says(`${service}SpeechModelLimits`, newer);
  const held = holdNext(url, old);
  await used(service, 1);
  const send = await held();
  await used(service, 2);
  await says(`${service}SpeechModelLimits`, "2 recordings");
  send();
  await new Promise((r) => setTimeout(r, 20));
  expect($(`${service}SpeechModelLimits`).textContent).toContain(newer);
  expect($(`${service}SpeechModelLimits`).textContent).not.toContain(older);
});

test("voices of a model picked earlier never replace those of the current one", async () => {
  await open(VOICE_KEYS);
  await vi.waitFor(() => expect($("openrouterVoice").options).toHaveLength(2));
  const two = (a, b) => ({ data: [speaks("heygen/heygen-voice-1-turbo:free", { values: a }), speaks("other:free", { values: b })] });
  const held = holdNext(`${OPENROUTER}/audio/speech/models`, two(["old"], ["old"]));
  await chrome.storage.local.set({ openrouterSpeechModel: "other:free" });
  const send = await held();
  await chrome.storage.local.set({ openrouterSpeechModel: "heygen/heygen-voice-1-turbo:free" });
  await vi.waitFor(() => expect($("openrouterVoice").options).toHaveLength(2));
  send();
  await new Promise((r) => setTimeout(r, 20));
  expect([...$("openrouterVoice").options].map((o) => o.value)).toEqual(["nadine", "bram"]);
});

test("credits without a reset time leave it out", async () => {
  await open(VOICE_KEYS, { [`${ELEVEN}/user/subscription`]: { status: 200, body: { character_count: 0, character_limit: 100, next_character_count_reset_unix: null } } });
  await says("elevenlabsSpeechModelLimits", "100 of 100 credits left");
  expect($("elevenlabsSpeechModelLimits").textContent).not.toMatch(/Resets|1970|Invalid/);
});

test("a refusal shows until its time is up, even past midnight, but yesterday's count doesn't", async () => {
  at(new Date(2026, 11, 27, 0, 5).getTime());
  await open({ ...VOICE_KEYS, "speechUsage:fish": { day: "Sat Dec 26 2026", requests: 7, characters: 70, refusedAt: today(23, 50), retrySeconds: 3600 } });
  await says("fishSpeechModelLimits", "Limit reached. Try again after ");
  expect($("fishSpeechModelLimits").textContent).toContain("0 recordings");
});

test.each([
  ["a key that can't read billing is still a good key", 403, { code: "api_key_scope_forbidden", required_scope: "billing:read" }, "Fish Audio accepted this key.", "good"],
  ["a wrong key is rejected", 401, { status: 401, message: "Invalid token" }, "Fish Audio rejected this key.", "bad"],
])("testing a Fish Audio key: %s", async (_name, status, body, text, kind) => {
  await open(VOICE_KEYS, { "https://api.fish.audio/wallet/self/api-credit": { status, body } });
  field("fish").querySelector(".test").click();
  await says("fishStatus", text);
  expect($("fishStatus").classList).toContain(kind);
});

test("with no keys, the page says where to start and opens the two keys that can", async () => {
  await open();
  expect($("start").hidden).toBe(false);
  expect([...document.querySelectorAll("details[open]")].map((d) => d.dataset.provider)).toEqual(["groq", "openrouter"]);
  // Nothing has gone wrong yet. The fake model list just lacks the default transcription model.
  expect([...document.querySelectorAll(".bad")].map((line) => line.id)).toEqual(["openrouterAudioModelStatus"]);
  saveKey("openrouter", "o");
  await vi.waitFor(() => expect($("start").hidden).toBe(true));
});

test("closed rows show the choice, what is left and the key", async () => {
  at(today(9, 4));
  await open({ ...VOICE_KEYS, groqKey: "gsk_1234567890123456", [GPT]: { at: today(9, 2), requests: { limit: 1000, remaining: 988, resetSeconds: 180 } } }, {}, { data: USAGE });
  expect(document.querySelectorAll("details[open]")).toHaveLength(0);
  await vi.waitFor(() => expect(row("elevenlabsVoice", "brief")).toBe("Sarah - Mature · 9,526 of 10,000 credits left"));
  expect(row("groqModel", "brief")).toBe("openai/gpt-oss-120b · 988 of 1,000 requests left");
  expect(row("openrouterVoice", "brief")).toBe("Nadine · 38 of 50 free requests left");
  expect(row("fishVoice", "brief")).toBe("Sarah (female, young, soft) · 0 recordings today");
  expect(row("phononVoice", "brief")).toBe("Maeve (British, female) · No limit");
  expect(row("groqKey", "brief")).toBe("gsk_••••••••3456");
  pick("phononVoice", "Hugh");
  await vi.waitFor(() => expect(row("phononVoice", "brief")).toBe("Hugh (British, male) · No limit"));
});

test("a problem shows on the closed row, without its ordinary details", async () => {
  at(today(9, 4));
  const day = new Date().toDateString();
  await open({ ...VOICE_KEYS, "speechUsage:fish": { day, requests: 1, characters: 5, refusedAt: today(9, 3), retrySeconds: 120 } });
  await vi.waitFor(() => expect(problem("fishVoice")).toMatch(/^Limit reached\. Try again after .*GMT\S*\.$/));
});

test("a rejected key is pointed out on the key itself", async () => {
  await open({ groqKey: "g", openrouterKey: "o", elevenlabsKey: "e" }, { [GROQ]: 401, [`${OPENROUTER}/key`]: 401, [`${ELEVEN}/user/subscription`]: 401 });
  for (const [id, name] of [["groqKey", "Groq"], ["openrouterKey", "OpenRouter"], ["elevenlabsKey", "ElevenLabs"]]) {
    await vi.waitFor(() => expect(problem(id)).toBe(`${name} rejected this key.`));
  }
});

test("a default voice has a name before its list can be read", async () => {
  await open({ elevenlabsVoice: "other-id" });
  expect($("fishVoice").selectedOptions[0].textContent).toBe("Sarah (default)");
  expect($("elevenlabsVoice").selectedOptions[0].textContent).toBe("Saved voice (other-id)");
  expect(row("fishVoice", "brief")).toBe("Sarah (default) · No API key");
});

test("every setting is described by its status lines", async () => {
  await open();
  for (const field of document.querySelectorAll("select, .card input")) {
    const lines = field.getAttribute("aria-describedby").split(" ");
    expect(lines.map($)).not.toContain(null);
  }
});
