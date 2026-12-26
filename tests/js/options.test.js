import { afterEach, expect, test, vi } from "vitest";
import { fakeChrome, openPage } from "./fakes.js";

const GROQ = "https://api.groq.com/openai/v1/models";
const OPENROUTER = "https://openrouter.ai/api/v1";
const free = { prompt: "0", completion: "0" }, paid = { prompt: "0.1", completion: "0.2" };
const model = (id, pricing, context_length = 128000, output_modalities = ["text"]) =>
  ({ id, pricing, context_length, architecture: { output_modalities } });
const PAGES = {
  [GROQ]: { data: [{ id: "whisper-large-v3", context_window: 448 }, { id: "openai/gpt-oss-120b", context_window: 131072 },
    { id: "gpt-oss-safeguard", context_window: 131072 }, { id: "tiny", context_window: 8000 }] },
  [`${OPENROUTER}/models?output_modalities=transcription`]: { data: [model("a/speech", paid), model("a/speech:batch", paid)] },
  [`${OPENROUTER}/models`]: { data: [model("z/paid", paid), model("openrouter/free", free), model("small", free, 100), model("draws", free, 128000, ["text", "image"])] },
};
const $ = (id) => document.getElementById(id);
const field = (provider) => document.querySelector(`.key[data-provider=${provider}]`);
const optionsOf = (id) => [...$(id).querySelectorAll("optgroup")].map((g) => [g.label, [...g.children].map((o) => o.value)]);
const says = (id, text) => vi.waitFor(() => expect($(id).textContent).toContain(text));
const today = (hours, minutes) => new Date(2026, 11, 26, hours, minutes).getTime();
const at = (time) => vi.useFakeTimers({ toFake: ["Date"], now: time });
const GPT = "groqLimits:openai/gpt-oss-120b", WHISPER = "groqLimits:whisper-large-v3";
let chrome;

afterEach(() => vi.useRealTimers());

async function open(local = {}, statuses = {}, usage = {}) {
  chrome = fakeChrome({ local });
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const status = statuses[url] ?? 200;
    if (status === "offline") throw new TypeError("Failed to fetch");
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
  expect($("audioFallback").textContent).toBe("Add an API key above first.");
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
  expect(document.querySelector("label[for=openrouterModel]").textContent).toBe("OpenRouter model (primary)");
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
  expect($("groqAudioModelLimits").className).toContain("bad");
  at(today(9, 11));
  await open(local);
  await says("groqAudioModelLimits", "See this model's limits on Groq");
  expect($("groqAudioModelLimits").textContent).not.toContain("Limit reached");
  expect($("groqAudioModelLimits").className).not.toContain("bad");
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
  for (const line of document.querySelectorAll("[id$=Limits]")) expect(line.textContent).toBe("");
  expect(document.querySelectorAll("[id$=Limits]")).toHaveLength(4);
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
  expect($("openrouterModelLimits").className).toContain("bad");
});

test("used-up free requests stand out, and a missing count is explained", async () => {
  await open({ openrouterKey: "o" }, {}, { data: { ...USAGE, free_model_daily_requests: { used: 50, limit: 50, remaining: 0 } } });
  await says("openrouterModelLimits", "0 of 50 daily requests left");
  expect($("openrouterModelLimits").className).toContain("bad");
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
  expect($("groqModelLimits").className).toContain("bad");
  at(today(9, 6));
  await open(local);
  await says("groqModelLimits", "Last reset");
  expect($("groqModelLimits").className).not.toContain("bad");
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
