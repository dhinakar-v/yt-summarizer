import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, expect, test, vi } from "vitest";

const PAGE = readFileSync(resolve(import.meta.dirname, "summary.html"), "utf8"); // test_host.py checks that the helper writes this
const SENTENCES = ["Me at the zoo", "Jawed visits the zoo.", "He likes elephants.", "Key takeaways", "Trunks are long.", "That is cool.", "Sections",
  "The elephants", "They stand behind him.", "He points at them.", "The ending", "He has little more to say."];
const voice = (name, lang, more = {}) => ({ name, lang, localService: true, default: false, ...more });
const VOICES = [voice("Mark", "en-US"), voice("David", "en-US", { default: true }), voice("Heera", "en-IN"), voice("Cloud", "en-GB", { localService: false }), voice("Valluvar", "ta-IN")];
let engine;

/** The browser's speech engine: it speaks one utterance until the test finishes it. */
class FakeEngine extends EventTarget {
  spoken = [];
  speaking = null;
  constructor(voices) { super(); this.voices = voices; }
  getVoices() { return this.voices; }
  speak(utterance) { this.spoken.push(utterance.text); this.speaking = utterance; }
  cancel() { this.interrupt("interrupted"); }
  interrupt(error) { this.#clear()?.onerror({ error }); }
  finish() { this.#clear().onend(); }
  #clear() {
    const utterance = this.speaking;
    this.speaking = null;
    return utterance;
  }
}

async function open({ voices = VOICES, lang = "en" } = {}) {
  document.documentElement.innerHTML = PAGE;
  document.documentElement.lang = lang;
  engine = new FakeEngine(voices);
  vi.stubGlobal("speechSynthesis", voices ? engine : undefined);
  vi.stubGlobal("SpeechSynthesisUtterance", class { constructor(text) { this.text = text; } });
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal("ResizeObserver", class { observe() {} });
  Element.prototype.scrollIntoView = () => {}; // jsdom doesn't lay pages out
  vi.resetModules();
  await import("../../src/helper/reader.js");
}

const named = (name) => {
  const found = [...document.querySelectorAll("button")].filter((b) => (b.ariaLabel ?? b.textContent) === name);
  if (!found.length) throw new Error(`No "${name}" button in: ${document.body.textContent}`);
  return found[0];
};
const press = (name) => named(name).click();

beforeEach(() => localStorage.clear());

test("Listen reads the summary in order, without timestamps, credits or the transcript", async () => {
  await open();
  expect(engine.spoken).toEqual([]);
  press("Listen");
  while (engine.speaking) engine.finish();
  expect(engine.spoken).toEqual(SENTENCES);
});

const now = () => engine.speaking?.text ?? null;
const marked = () => document.querySelector(".reading")?.textContent.trim() ?? null;
const bar = () => document.querySelector("[aria-label='Read aloud']");
const finish = (times) => { for (let i = 0; i < times; i++) engine.finish(); };

test("the bar opens with Listen and takes focus, and closing it stops the reading and gives focus back", async () => {
  await open();
  expect(bar().hidden).toBe(true);
  press("Listen");
  expect(bar().hidden).toBe(false);
  expect(document.activeElement).toBe(named("Pause"));
  press("Close reader");
  expect([bar().hidden, now(), marked()]).toEqual([true, null, null]);
  expect(document.activeElement).toBe(named("Listen"));
});

test("the sentence being read is marked and counted", async () => {
  await open();
  press("Listen");
  finish(2);
  expect([now(), marked()]).toEqual(["He likes elephants.", "He likes elephants."]);
  expect(bar().textContent).toContain("Sentence 3 of 12");
});

test("pause keeps the place, stop goes back to the start, and so does reaching the end", async () => {
  await open();
  press("Listen");
  finish(1);
  press("Pause");
  expect([now(), marked()]).toEqual([null, "Jawed visits the zoo."]);
  press("Play");
  expect(now()).toBe("Jawed visits the zoo.");
  press("Stop");
  expect([now(), marked()]).toEqual([null, null]);
  press("Play");
  finish(12);
  expect([now(), marked()]).toEqual([null, null]);
  press("Play");
  expect(now()).toBe("Me at the zoo");
});

test("next and previous move by sentence and by section", async () => {
  await open();
  press("Listen");
  const after = (name) => { press(name); return now(); };
  expect(after("Previous sentence")).toBe("Me at the zoo");
  expect(after("Next sentence")).toBe("Jawed visits the zoo.");
  expect(after("Next section")).toBe("Key takeaways");
  expect(after("Next section")).toBe("Sections");
  expect(after("Next section")).toBe("The ending");
  expect(after("Next section")).toBe("The ending"); // the last one
  press("Next sentence");
  expect(after("Previous section")).toBe("The ending"); // back to the start of this one first
  expect(after("Previous section")).toBe("Sections");
  expect(after("Previous sentence")).toBe("That is cool.");
});

test("moving while paused keeps it paused", async () => {
  await open();
  press("Listen");
  press("Pause");
  press("Next section");
  expect([now(), marked()]).toEqual([null, "Key takeaways"]);
});

test("Read from here starts at that heading or point", async () => {
  await open();
  const from = (text) => [...document.querySelectorAll("main button")]
    .find((b) => b.ariaLabel === "Read from here" && b.parentElement.textContent.includes(text)).click();
  from("The ending");
  expect([now(), bar().hidden]).toEqual(["The ending", false]);
  from("They stand");
  expect(now()).toBe("They stand behind him.");
});

test("speech cut off by another page shows as stopped, and leaving the page stops it", async () => {
  await open();
  press("Listen");
  engine.interrupt("interrupted");
  expect(marked()).toBeNull();
  press("Play");
  window.dispatchEvent(new Event("pagehide"));
  expect(now()).toBeNull();
});

test("a voice that fails says so and keeps the place", async () => {
  await open();
  press("Listen");
  finish(1);
  engine.interrupt("synthesis-failed");
  expect(bar().querySelector("[role=status]").textContent).toBe("This voice couldn't read the text. Pick another voice, then press Play.");
  press("Play");
  expect(now()).toBe("Jawed visits the zoo.");
  expect(bar().querySelector("[role=status]").textContent).toBe("");
});

const control = (label) => [...bar().querySelectorAll("label")].find((l) => l.textContent.startsWith(label)).querySelector("select, input");
const set = (label, value) => {
  const input = control(label);
  if (input.type === "checkbox") input.checked = value;
  else input.value = value;
  for (const type of ["input", "change"]) input.dispatchEvent(new Event(type, { bubbles: true }));
};
const voicesListed = () => [...control("Voice").options].map((o) => o.textContent);
const heard = () => { const { voice, rate, pitch, volume } = engine.speaking; return [voice.name, rate, pitch, volume]; };
const statusText = () => bar().querySelector("[role=status]").textContent;

test("only on-device voices for the summary's language are listed, starting with the browser's default", async () => {
  await open();
  expect(voicesListed()).toEqual(["Mark", "David", "Heera"]);
  press("Listen");
  expect(heard()).toEqual(["David", 1, 1, 1]);
  await open({ lang: "ta" });
  press("Listen");
  expect([voicesListed(), heard()[0]]).toEqual([["Valluvar"], "Valluvar"]);
});

test("English headings are skipped in other languages, but still start their section", async () => {
  await open({ lang: "ta" });
  press("Listen");
  while (engine.speaking) engine.finish();
  expect(engine.spoken).toEqual(SENTENCES.filter((s) => !["Key takeaways", "Sections"].includes(s)));
  press("Next section");
  expect(marked()).toBe("Trunks are long.");
  press("Next section");
  expect(marked()).toBe("The elephants");
});

test("changing the voice or speed restarts the sentence, and is remembered", async () => {
  await open();
  press("Listen");
  finish(1);
  set("Voice", "Heera");
  set("Speed", "1.5");
  set("Pitch", "0.8");
  set("Volume", "0.5");
  expect([now(), ...heard()]).toEqual(["Jawed visits the zoo.", "Heera", 1.5, 0.8, 0.5]);
  press("Pause");
  set("Speed", "2");
  expect(now()).toBeNull();
  await open();
  press("Listen");
  expect(heard()).toEqual(["Heera", 2, 0.8, 0.5]);
});

test("each language remembers its own voice, and shares the speed", async () => {
  await open();
  set("Voice", "Heera");
  set("Speed", "2");
  await open({ lang: "ta" });
  press("Listen");
  expect(heard().slice(0, 2)).toEqual(["Valluvar", 2]);
  await open();
  expect(control("Voice").value).toBe("Heera");
});

test("reset brings the defaults back", async () => {
  await open();
  press("Listen");
  set("Voice", "Mark");
  set("Speed", "3");
  press("Reset to defaults");
  expect(heard()).toEqual(["David", 1, 1, 1]);
  await open();
  press("Listen");
  expect(heard()).toEqual(["David", 1, 1, 1]);
});

test("without a voice for the language, Play is off and the bar explains what to install", async () => {
  await open({ lang: "hi" });
  press("Listen");
  expect([engine.spoken, named("Play").disabled]).toEqual([[], true]);
  expect(statusText()).toContain("no Hindi voice");
  expect(statusText()).toContain("Settings > Time & language > Speech");
  expect(document.activeElement).toBe(named("Close reader"));
  let crash;
  window.addEventListener("error", (event) => { crash = event.message; event.preventDefault(); }, { once: true });
  document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "k", bubbles: true }));
  expect([crash, engine.spoken]).toEqual([undefined, []]);
  engine.voices = [...VOICES, voice("Hemant", "hi_IN")]; // some systems write it this way
  engine.dispatchEvent(new Event("voiceschanged"));
  expect([statusText(), named("Play").disabled]).toEqual(["", false]);
  press("Play");
  expect(heard()[0]).toBe("Hemant");
});

test("it still reads when the browser blocks storage or the saved settings are damaged", async () => {
  localStorage.setItem("yt-summarize-reader", "{");
  await open();
  press("Listen");
  expect(heard()).toEqual(["David", 1, 1, 1]);
  vi.stubGlobal("localStorage", { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } });
  await open();
  press("Listen");
  set("Speed", "2");
  expect(heard()).toEqual(["David", 2, 1, 1]);
  vi.unstubAllGlobals();
});

test("a browser without speech shows the page as it was", async () => {
  await open({ voices: null });
  expect(document.querySelectorAll("main button")).toHaveLength(0);
});

const key = (name, more = {}, target = document.activeElement) =>
  target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...more }));

test("keys control the reading while the bar is open", async () => {
  await open();
  key("k");
  expect(now()).toBeNull();
  press("Listen");
  key("l");
  expect(now()).toBe("Jawed visits the zoo.");
  key("j");
  expect(now()).toBe("Me at the zoo");
  key("L", { shiftKey: true });
  expect(now()).toBe("Key takeaways");
  key("J", { shiftKey: true });
  expect(now()).toBe("Me at the zoo");
  key("k");
  expect([now(), marked()]).toEqual([null, "Me at the zoo"]);
  key("K"); // caps lock
  expect(now()).toBe("Me at the zoo");
  key("Escape");
  expect([now(), bar().hidden]).toEqual([null, true]);
});

test("keys are left alone in a control, with a modifier, or when switched off", async () => {
  await open();
  press("Listen");
  key("k", {}, control("Voice"));
  key("k", {}, control("Speed"));
  key("k", { ctrlKey: true });
  key("x");
  expect(now()).toBe("Me at the zoo");
  set("Keyboard shortcuts", false);
  key("k");
  key("Escape");
  expect(now()).toBe("Me at the zoo");
  await open();
  expect(control("Keyboard shortcuts").checked).toBe(false);
});

test("the page follows the reading until you scroll away, and jumping brings it back", async () => {
  await open();
  const scrolled = [];
  let tops = {}; // where a sentence is on screen, 100 unless listed
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function () {
    const top = this === bar() ? 600 : tops[this.textContent.trim()] ?? 100;
    return { top, bottom: top + 20, height: 20 };
  });
  Element.prototype.scrollIntoView = function ({ behavior }) { scrolled.push([this.textContent.trim(), behavior]); };
  press("Listen");
  finish(1);
  expect(scrolled).toEqual([]); // already in view
  tops = { "He likes elephants.": 610 }; // behind the bar
  finish(1);
  expect(scrolled).toEqual([["He likes elephants.", "smooth"]]);
  tops = { "He likes elephants.": -900, "Key takeaways": -800 }; // you scrolled down
  finish(1);
  expect(scrolled).toHaveLength(1);
  press("Previous sentence");
  expect(scrolled.at(-1)).toEqual(["He likes elephants.", "instant"]);
  vi.stubGlobal("matchMedia", () => ({ matches: true })); // reduced motion
  tops = { "Key takeaways": 900 };
  finish(1);
  expect(scrolled.at(-1)).toEqual(["Key takeaways", "instant"]);
  vi.restoreAllMocks();
});
