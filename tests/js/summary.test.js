import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { fakeChrome, openPage } from "./fakes.js";

const PAGE = readFileSync(resolve(import.meta.dirname, "summary.html"), "utf8"); // test_host.py checks that the helper writes this
const ID = "jNQXAC9IVRw";
const KEYS = { fishKey: "fish-key", elevenlabsKey: "eleven-key", listenPrimary: "fish", listenFallback: "elevenlabs" };
const defaultsOnly = { fishKey: "fish-key", openrouterKey: "or-key" };
const long = (text) => PAGE.replace("Trunks are long.", `${text} `.repeat(100)); // makes a second and a third part
let chrome, sounds;

/** Stands in for the browser's audio player. Each recording lasts 60 seconds. */
class FakeAudio {
  currentTime = 0;
  duration = 60;
  paused = true;
  constructor(src) {
    this.src = src;
    if (src.startsWith("data:")) return; // the silence that Listen starts with isn't a part
    sounds.push(this);
    // Brave loads nothing in a tab you switched away from, unless the tab has played something before.
    if (!FakeAudio.slow && (FakeAudio.played || !document.hidden)) queueMicrotask(() => FakeAudio.broken ? this.onerror() : this.onloadedmetadata());
  }
  play() {
    if (FakeAudio.blocked) return Promise.reject(new Error("blocked"));
    this.paused = false;
    FakeAudio.played = true;
    if (FakeAudio.cutShort) return Promise.reject(new DOMException("a newer play or pause", "AbortError"));
    return Promise.resolve();
  }
  pause() { this.paused = true; }
  reach(time) {
    this.currentTime = time;
    this.ontimeupdate();
  }
  end() {
    this.paused = true;
    this.onended();
  }
}

async function open({ page = PAGE, local = KEYS, search = `?id=${ID}` } = {}) {
  sounds = [];
  Object.assign(FakeAudio, { broken: false, blocked: false, slow: false, cutShort: false, played: false });
  chrome = fakeChrome({ local: { ...local } });
  vi.stubGlobal("Audio", FakeAudio);
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal("ResizeObserver", class { observe() {} });
  URL.createObjectURL = vi.fn((blob) => `blob:${blob.type}`);
  URL.revokeObjectURL = vi.fn();
  Element.prototype.scrollIntoView = vi.fn(); // jsdom doesn't lay pages out
  history.replaceState(null, "", search);
  await openPage("summary.html");
  if (page === null) return;
  const half = page.length / 2;
  say({ type: "page", data: page.slice(0, half), last: false });
  say({ type: "page", data: page.slice(half), last: true });
  await vi.waitFor(() => named("Listen"));
}
const port = () => chrome.ports.at(-1);
const say = (...messages) => messages.forEach((message) => port().onMessage.emit(message));
const asked = () => port().postMessage.mock.calls[0][0];
const named = (name) => {
  const found = [...document.querySelectorAll("button")].find((b) => (b.ariaLabel ?? b.textContent) === name && !b.closest("[hidden]"));
  if (!found) throw new Error(`No "${name}" button in: ${document.body.textContent}`);
  return found;
};
const press = (name) => named(name).click();
const bar = () => document.querySelector("[aria-label='Listen to the summary']");
const status = () => bar().querySelector("[role=status]").textContent;
const control = (label) => [...bar().querySelectorAll("label")].find((l) => l.textContent.startsWith(label)).querySelector("input");
const set = (label, value) => {
  const input = control(label);
  if (input.type === "checkbox") input.checked = value;
  else input.value = value;
  for (const type of ["input", "change"]) input.dispatchEvent(new Event(type, { bubbles: true }));
};
const marked = () => [...document.querySelectorAll(".reading")].map((n) => n.textContent.trim());
const playing = () => sounds.findIndex((s) => !s.paused);

/** Click Listen and have the helper hand over every part. */
async function listen(more = {}) {
  const before = chrome.ports.length;
  press("Listen");
  await vi.waitFor(() => expect(chrome.ports).toHaveLength(before + 1));
  const { texts } = asked();
  const audio = texts.flatMap((_, part) => [{ type: "audio", part, mime: "audio/mpeg", data: "QUJD", last: false }, { type: "audio", part, mime: "audio/mpeg", data: "RA==", last: true }]);
  say(...audio, { type: "spoken", service: "fish", notes: [], ...more });
  await vi.waitFor(() => named("Pause"));
  return texts;
}

afterEach(() => vi.unstubAllGlobals());

test("the saved summary is shown in the extension's own page, without running anything in it", async () => {
  await open({ page: PAGE.replace("</main>", "</main><script>window.ran = true</script>") });
  expect(chrome.ports[0].postMessage).toHaveBeenCalledWith({ type: "page", id: ID });
  expect(document.title).toBe("Summary: Me at the zoo");
  expect(document.querySelector("h1").textContent).toBe("Me at the zoo");
  expect(document.querySelector("style").textContent).toContain("--acc");
  expect(window.ran).toBeUndefined();
  expect(document.querySelectorAll("main script")).toHaveLength(0);
});

test.each([
  [() => say({ type: "error", code: "no_page", message: "The page is gone." }), "The page is gone."],
  [() => { chrome.runtime.lastError = { message: "not found" }; port().onDisconnect.emit(); }, "The helper isn't installed."],
])("a page that can't be opened says why", async (fail, text) => {
  await open({ page: null });
  fail();
  await vi.waitFor(() => expect(document.body.textContent).toContain(text));
});

test("no audio is made until Listen is clicked, and then only the summary is sent", async () => {
  await open();
  expect(chrome.ports).toHaveLength(1);
  expect(bar().hidden).toBe(true);
  const texts = await listen();
  expect(texts).toEqual(["Me at the zoo.\nJawed visits the zoo. He likes elephants.\nKey takeaways.\nTrunks are long.\nThat is cool.\n"
    + "Sections.\nThe elephants.\nThey stand behind him. He points at them.\nThe ending.\nHe has little more to say."]);
  expect(asked()).toMatchObject({ type: "speak", id: ID });
});

test("only the primary and the fallback are passed on, with their own voice and key", async () => {
  await open({ local: { ...KEYS, openrouterKey: "or-key", fishVoice: "ethan" } });
  await listen();
  expect(asked().speech).toEqual([
    { service: "fish", model: "s3-pro-free", voice: "ethan", key: "fish-key" },
    { service: "elevenlabs", model: "eleven_v4", voice: "EXAVITQu4vr4xnSDxMaL", key: "eleven-key" },
  ]);
  await open({ local: { ...KEYS, listenFallback: "none" } });
  await listen();
  expect(asked().speech.map((s) => s.service)).toEqual(["fish"]);
});

test("Fish Audio reads first and OpenRouter is the fallback until you choose otherwise", async () => {
  await open({ local: defaultsOnly });
  await listen();
  expect(asked().speech.map((s) => s.service)).toEqual(["fish", "openrouter"]);
});

test("Phonon can read without any API key", async () => {
  await open({ local: { listenPrimary: "phonon", listenFallback: "none" } });
  await listen();
  expect(asked().speech).toEqual([{ service: "phonon", model: "phonon-31m-en", voice: "Maeve" }]);
});

test("without a key for the chosen services it points to settings and asks for nothing", async () => {
  await open({ local: { openrouterKey: "or-key", listenFallback: "elevenlabs" } });
  press("Listen");
  await vi.waitFor(() => expect(status()).toContain("Add a Fish Audio or ElevenLabs API key in settings"));
  press("Open settings");
  expect(chrome.runtime.openOptionsPage).toHaveBeenCalled();
  expect(chrome.ports).toHaveLength(1);
});

test("Listen is only offered for English summaries", async () => {
  await open({ page: null });
  say({ type: "page", data: PAGE.replace('lang="en"', 'lang="ta"'), last: true });
  await vi.waitFor(() => expect(document.querySelector("h1").textContent).toBe("Me at the zoo"));
  expect(document.documentElement.lang).toBe("ta");
  expect(document.querySelectorAll("button")).toHaveLength(0);
});

test("a long summary is split into parts at its headings and points", async () => {
  await open({ page: long("Trunks are long.") });
  const texts = await listen();
  expect(texts).toHaveLength(3);
  expect(texts[0]).toMatch(/^Me at the zoo\./);
  expect(texts[1]).toMatch(/^Trunks are long\./);
  expect(texts[2]).toMatch(/^That is cool\./);
});

test("progress is shown as a percentage while the audio is made, and closing cancels it", async () => {
  await open({ page: long("Trunks are long.") });
  press("Listen");
  await vi.waitFor(() => expect(chrome.ports).toHaveLength(2));
  say({ type: "speech", service: "fish", ready: 0, total: 3 });
  expect(bar().textContent).toContain("Making the audio with Fish Audio: 0 of 3 parts, 0%");
  say({ type: "speech", service: "fish", ready: 2, total: 3 });
  expect(bar().textContent).toContain("2 of 3 parts, 67%");
  expect(bar().querySelector("progress").value).toBeCloseTo(2 / 3);
  expect(() => named("Play")).toThrow();
  press("Cancel");
  expect(port().disconnect).toHaveBeenCalled();
  expect(bar().hidden).toBe(true);
  say({ type: "speech", service: "fish", ready: 3, total: 3 }, { type: "spoken", service: "fish", notes: [] });
  await new Promise((r) => setTimeout(r));
  expect(sounds).toEqual([]);
});

test("a failure is explained and can be tried again", async () => {
  await open();
  press("Listen");
  await vi.waitFor(() => expect(chrome.ports).toHaveLength(2));
  say({ type: "error", code: "rate_limit", message: "Fish Audio's limit is used up." });
  await vi.waitFor(() => expect(status()).toContain("Fish Audio's limit is used up."));
  press("Try again");
  await vi.waitFor(() => expect(chrome.ports).toHaveLength(3));
  expect(status()).toBe("");
  port().onDisconnect.emit();
  await vi.waitFor(() => expect(status()).toContain("The helper stopped unexpectedly."));
});

const ONE_PART = [{ type: "audio", part: 0, mime: "audio/mpeg", data: "QUJD", last: true }, { type: "spoken", service: "fish", notes: [] }];
const settle = () => new Promise((r) => setTimeout(r));

test("playback starts even if you switch to another tab while the audio is made", async () => {
  await open();
  press("Listen");
  await vi.waitFor(() => expect(chrome.ports).toHaveLength(2));
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  say(...ONE_PART);
  await vi.waitFor(() => named("Pause"));
  expect(playing()).toBe(0);
  hidden.mockRestore();
});

test("clicking Listen twice only makes the audio once", async () => {
  await open();
  press("Listen");
  press("Listen");
  await settle();
  expect(chrome.ports).toHaveLength(2);
});

test("cancelling while the audio loads keeps the player closed, and nothing is left in memory", async () => {
  await open();
  FakeAudio.slow = true;
  press("Listen");
  await vi.waitFor(() => expect(chrome.ports).toHaveLength(2));
  say(...ONE_PART);
  await vi.waitFor(() => expect(sounds).toHaveLength(1));
  press("Cancel");
  sounds[0].onerror();
  await settle();
  expect(bar().hidden).toBe(true);
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
  press("Listen");
  await vi.waitFor(() => expect(chrome.ports).toHaveLength(3));
  say(...ONE_PART);
  await vi.waitFor(() => expect(sounds).toHaveLength(2));
  press("Cancel");
  sounds[1].onloadedmetadata();
  await settle();
  expect(bar().hidden).toBe(true);
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2);
});

test("a problem moves focus to Try again, which is described by the message", async () => {
  await open({ local: {} });
  press("Listen");
  await vi.waitFor(() => expect(status()).toContain("API key"));
  expect(document.activeElement).toBe(named("Try again"));
  expect(document.getElementById(document.activeElement.getAttribute("aria-describedby")).textContent).toBe(status());
});

test("skipping quickly doesn't make a playing summary look paused", async () => {
  await open({ page: long("Trunks are long.") });
  await listen();
  FakeAudio.cutShort = true;
  press("Next part");
  await settle();
  named("Pause");
  sounds[1].end();
  expect(playing()).toBe(2);
});

test("audio the browser can't read is reported", async () => {
  await open();
  FakeAudio.broken = true;
  press("Listen");
  await vi.waitFor(() => expect(chrome.ports).toHaveLength(2));
  say({ type: "audio", part: 0, mime: "audio/mpeg", data: "", last: true }, { type: "spoken", service: "fish", notes: [] });
  await vi.waitFor(() => expect(status()).toContain("couldn't play"));
});

test("when the fallback was used, the bar says so and why", async () => {
  await open();
  await listen({ service: "elevenlabs", notes: ["Fish Audio's limit is used up."] });
  expect(bar().textContent).toContain("Voice by ElevenLabs. Fish Audio's limit is used up.");
});

test("parts play in order, the current one is marked, and the end goes back to the start", async () => {
  await open({ page: long("Trunks are long.") });
  await listen();
  expect([playing(), marked()[0]]).toEqual([0, "Me at the zoo"]);
  sounds[0].end();
  expect([playing(), marked()[0]]).toEqual([1, expect.stringContaining("Trunks are long.")]);
  sounds[1].end();
  sounds[2].end();
  expect([playing(), marked()]).toEqual([-1, []]);
  press("Play");
  expect(playing()).toBe(0);
});

test("pause keeps the place, and stop goes back to the start", async () => {
  await open();
  await listen();
  sounds[0].reach(25);
  press("Pause");
  expect([playing(), sounds[0].currentTime]).toEqual([-1, 25]);
  press("Play");
  expect([playing(), sounds[0].currentTime]).toEqual([0, 25]);
  press("Stop");
  expect([playing(), sounds[0].currentTime]).toEqual([-1, 0]);
});

test("skipping moves by 10 seconds or a part, across parts, and stays paused when paused", async () => {
  await open({ page: long("Trunks are long.") });
  await listen();
  const place = () => [sounds.findIndex((s) => s.currentTime > 0), Math.max(...sounds.map((s) => s.currentTime))];
  sounds[0].reach(55);
  press("Forward 10 seconds");
  expect([playing(), ...place()]).toEqual([1, 1, 5]);
  press("Back 10 seconds");
  expect([playing(), ...place()]).toEqual([0, 0, 55]);
  press("Next part");
  press("Next part");
  press("Next part"); // there is no fourth
  expect(playing()).toBe(2);
  sounds[2].reach(30);
  press("Previous part"); // back to the start of this one first
  expect([playing(), sounds[2].currentTime]).toEqual([2, 0]);
  press("Previous part");
  expect(playing()).toBe(1);
  press("Pause");
  press("Previous part");
  expect([playing(), marked()[0]]).toEqual([-1, "Me at the zoo"]);
  press("Back 10 seconds");
  expect(sounds[0].currentTime).toBe(0);
});

test("the position bar covers the whole summary", async () => {
  await open({ page: long("Trunks are long.") });
  await listen();
  sounds[0].end();
  sounds[1].reach(5);
  expect(bar().textContent).toContain("1:05 of 3:00");
  expect(control("Position").value).toBe("65");
  set("Position", 130);
  expect([playing(), sounds[2].currentTime]).toEqual([2, 10]);
  set("Position", 180);
  expect(playing()).toBe(2);
});

test("speed and volume apply at once and are remembered, and pitch and voice are not offered here", async () => {
  await open({ page: long("Trunks are long.") });
  await listen();
  set("Speed", 1.5);
  set("Volume", 0.5);
  expect(sounds.map((s) => [s.playbackRate, s.volume])).toEqual([[1.5, 0.5], [1.5, 0.5], [1.5, 0.5]]);
  expect(bar().textContent).toContain("1.5×");
  expect(bar().textContent).not.toMatch(/Pitch/);
  expect(bar().querySelector("select")).toBeNull();
  await open({ local: chrome.storage.local.data });
  await listen();
  expect([sounds[0].playbackRate, sounds[0].volume]).toEqual([1.5, 0.5]);
});

test("closing stops the sound, and Listen plays the same audio again without asking for it", async () => {
  await open();
  await listen();
  press("Close player");
  expect([playing(), bar().hidden]).toEqual([-1, true]);
  expect(document.activeElement).toBe(named("Listen"));
  press("Listen");
  await vi.waitFor(() => expect(playing()).toBe(0));
  expect(chrome.ports).toHaveLength(2);
});

test("a voice changed in settings is used by the next Listen", async () => {
  await open();
  await listen();
  press("Close player");
  await chrome.storage.local.set({ fishVoice: "ethan" });
  await listen();
  expect(asked().speech[0].voice).toBe("ethan");
  expect(URL.revokeObjectURL).toHaveBeenCalledTimes(1);
});

test("if the browser won't start the sound by itself, Play is offered", async () => {
  await open();
  await listen();
  press("Pause");
  FakeAudio.blocked = true;
  press("Play");
  await vi.waitFor(() => named("Play"));
});

test("a refusal is kept when the day changes", async () => {
  const refused = { refusedAt: 1, retrySeconds: 3600 };
  await open({ local: { ...KEYS, "speechUsage:fish": { day: "Fri Dec 25 2020", requests: 9, characters: 900, ...refused } } });
  press("Listen");
  await vi.waitFor(() => expect(chrome.ports).toHaveLength(2));
  say({ type: "used", service: "fish", characters: 100 });
  await vi.waitFor(() => expect(chrome.storage.local.data["speechUsage:fish"]).toMatchObject({ requests: 1, characters: 100, ...refused }));
});

test("new recordings are counted per service for today, and refusals are kept with their time", async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 26, 9) });
  await open({ local: { ...KEYS, "speechUsage:fish": { day: "Fri Dec 25 2026", requests: 9, characters: 900 } } });
  press("Listen");
  await vi.waitFor(() => expect(chrome.ports).toHaveLength(2));
  say({ type: "used", service: "fish", characters: 100 }, { type: "used", service: "fish", characters: 50 }, { type: "refused", service: "fish", retrySeconds: 60 });
  await vi.waitFor(() => expect(chrome.storage.local.data["speechUsage:fish"]).toEqual(
    { day: "Sat Dec 26 2026", requests: 2, characters: 150, refusedAt: expect.closeTo(new Date(2026, 11, 26, 9).getTime(), -5), retrySeconds: 60 }));
  vi.useRealTimers();
});

const key = (name, more = {}, target = document.activeElement) =>
  target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...more }));

test("keys control the player while it's open, but not in a control, with a modifier or when switched off", async () => {
  await open({ page: long("Trunks are long.") });
  key("k");
  expect(chrome.ports).toHaveLength(1);
  await listen();
  key("k");
  expect(playing()).toBe(-1);
  key("K"); // caps lock
  key("l");
  expect(sounds[0].currentTime).toBe(10);
  key("j");
  expect(sounds[0].currentTime).toBe(0);
  key("L", { shiftKey: true });
  expect(playing()).toBe(1);
  key("J", { shiftKey: true });
  expect(playing()).toBe(0);
  key("k", {}, control("Speed"));
  key("k", { ctrlKey: true });
  key("x");
  expect(playing()).toBe(0);
  set("Keyboard shortcuts", false);
  key("k");
  expect(playing()).toBe(0);
  set("Keyboard shortcuts", true);
  key("Escape");
  expect(bar().hidden).toBe(true);
});

test("the page follows the reading until you scroll away", async () => {
  await open({ page: long("Trunks are long.") });
  await listen();
  let tops = {};
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function () {
    const top = this === bar() ? 600 : Object.entries(tops).find(([text]) => this.textContent.includes(text))?.[1] ?? 100;
    return { top, bottom: top + 20 };
  });
  const scrolled = Element.prototype.scrollIntoView;
  scrolled.mockClear();
  tops = { "Trunks are long.": 610 }; // behind the bar
  sounds[0].end();
  expect(scrolled).toHaveBeenCalledTimes(1);
  tops = { "Trunks are long.": -900, "That is cool.": 700 }; // you scrolled away
  sounds[1].end();
  expect(scrolled).toHaveBeenCalledTimes(1);
  vi.restoreAllMocks();
});
