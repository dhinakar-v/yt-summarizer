import { expect, test, vi } from "vitest";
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
  [`${OPENROUTER}/key`]: {},
};
const $ = (id) => document.getElementById(id);
const field = (provider) => document.querySelector(`.key[data-provider=${provider}]`);
const optionsOf = (id) => [...$(id).querySelectorAll("optgroup")].map((g) => [g.label, [...g.children].map((o) => o.value)]);
const says = (id, text) => vi.waitFor(() => expect($(id).textContent).toContain(text));
let chrome;

async function open(local = {}, statuses = {}) {
  chrome = fakeChrome({ local });
  vi.stubGlobal("fetch", vi.fn(async (url) => {
    const status = statuses[url] ?? 200;
    if (status === "offline") throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify(PAGES[url]), { status });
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
