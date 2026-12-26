import { afterEach, expect, test, vi } from "vitest";
import { buttonNamed, fakeChrome, openPage } from "./fakes.js";

const ID = "jNQXAC9IVRw", KEY = `job:${ID}`;
const tab = { id: 7, url: `https://www.youtube.com/watch?v=${ID}`, title: "(3) Me at the zoo - YouTube" };
const request = { url: tab.url, language: "Tamil", source: "audio" };
const video = { id: ID, title: "Me at the zoo", duration: 19 };
const done = {
  status: "done", request, video, source: "audio", transcriber: "whisper on Groq", model: "gpt on Groq", notes: [],
  summary: { tldr: "Elephants.", takeaways: [{ text: "Long trunks", t: 5 }, { text: "No time", t: null }],
    sections: [{ title: "Zoo", t: 3723, points: ["Trunks"] }] },
};
const failed = (code, extra = {}) => ({ status: "error", request, code, message: `Failed: ${code}`, ...extra });
const text = () => document.getElementById("view").textContent;
const shows = (part) => vi.waitFor(() => expect(text()).toContain(part));
const click = (name) => buttonNamed(name).click();
let chrome;

async function open({ job, key = "gsk_x", ...options } = {}) {
  chrome = fakeChrome({ tab, local: { groqKey: key }, session: job ? { [KEY]: job } : {}, ...options });
  await openPage("panel.html");
}
const setJob = (job) => chrome.storage.session.set({ [KEY]: job });

afterEach(() => vi.useRealTimers());

test.each([undefined, { id: 1, url: "https://example.com/", title: "Example" }])("without a video it says what to do", async (tab) => {
  await open({ tab });
  await shows("Open a YouTube video to summarize it.");
  click("Settings");
  expect(chrome.runtime.openOptionsPage).toHaveBeenCalled();
});

test("without a key it asks for one, after looking for a saved summary", async () => {
  await open({ key: "" });
  await shows("Add a Groq or OpenRouter API key");
  expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: "restore", id: ID });
  click("Add an API key");
  expect(chrome.runtime.openOptionsPage).toHaveBeenCalled();
});

test("the transcript toggle says what each side does", async () => {
  await open({});
  const group = document.querySelector("[role=radiogroup]"), [audio, captions] = group.querySelectorAll("input");
  expect(document.getElementById(group.getAttribute("aria-labelledby")).textContent).toBe("Transcript from");
  expect([audio.checked, captions.checked]).toEqual([true, false]);
  expect(document.getElementById("source-hint").textContent).toBe("Works for videos up to 30 minutes. Longer ones use captions.");
  captions.click();
  expect(document.getElementById("source-hint").textContent).toBe("Uses YouTube's captions, for videos of any length.");
  expect(chrome.storage.local.data.source).toBe("captions");
});

test("the picked language and source are used and remembered", async () => {
  await open();
  await shows("Summary in");
  expect(document.querySelector("h1").textContent).toBe("Me at the zoo");
  const select = document.querySelector("select");
  select.value = "Tamil";
  select.dispatchEvent(new Event("change"));
  document.querySelector("input[value=captions]").click();
  click("Summarize this video");
  expect(chrome.runtime.sendMessage).toHaveBeenLastCalledWith(
    { type: "start", id: ID, request: { url: tab.url, language: "Tamil", source: "captions" } });
  expect(chrome.storage.local.data).toMatchObject({ language: "Tamil", source: "captions" });
});

test("a running job shows its step and time, and can be cancelled", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  await open({ job: { status: "working", request, startedAt: Date.now(), step: 1 } });
  await shows("Started 0:00 ago");
  vi.advanceTimersByTime(65_000);
  expect(text()).toContain("Started 1:05 ago");
  expect([...document.querySelectorAll("li")].map((li) => [li.textContent, li.className])).toEqual(
    [["Getting the video", "ok"], ["Transcribing the audio", "now"], ["Writing the summary", ""]]);
  click("Cancel");
  expect(chrome.runtime.sendMessage).toHaveBeenCalledWith({ type: "cancel", id: ID });
});

test("a finished summary is shown with its source, and clears the badge", async () => {
  await open({ job: { ...done, notes: ["Groq was busy."] } });
  await shows("Elephants.");
  expect(text()).toContain("A fallback was used. Groq was busy.");
  expect(text()).toContain("Summary by gpt on Groq, from the audio by whisper on Groq.");
  expect(document.querySelector("div[lang]").lang).toBe("ta");
  expect([...document.querySelectorAll(".time")].map((b) => b.textContent)).toEqual(["0:05", "1:02:03"]);
  expect(chrome.action.setBadgeText).toHaveBeenCalledWith({ text: "" });
});

test.each([["captions", "from YouTube captions."], ["pasted", "from your transcript."]])("credits %s", async (source, credit) => {
  await open({ job: { ...done, source } });
  await shows(credit);
});

test("a timestamp jumps the video in its tab", async () => {
  await open({ job: done });
  await shows("Elephants.");
  click("0:05");
  const { target, args, func } = chrome.scripting.executeScript.mock.calls[0][0];
  expect(target).toEqual({ tabId: 7 });
  expect(() => func(...args)).not.toThrow(); // a page with no player
  const player = document.body.appendChild(document.createElement("video"));
  player.play = vi.fn();
  func(...args);
  expect(player.currentTime).toBe(5);
  expect(player.play).toHaveBeenCalled();
});

test("the full page opens in a tab of the extension, and the panel itself has no Listen", async () => {
  await open({ job: done });
  await shows("Elephants.");
  expect(text()).not.toContain("Listen");
  click("Open full page");
  expect(chrome.tabs.create).toHaveBeenCalledWith({ url: `chrome-extension://test/summary.html?id=${ID}` });
});

test("summarizing again offers the options and a way back", async () => {
  await open({ job: done });
  await shows("Elephants.");
  click("Summarize again");
  await shows("Summary in");
  click("Back to summary");
  await shows("Elephants.");
});

test("without captions a transcript can be pasted, and the draft survives switching tabs", async () => {
  await open({ job: failed("no_captions", { video }) });
  await shows("Or paste a transcript:");
  click("Summarize transcript");
  expect(document.activeElement).toBe(document.querySelector("textarea"));
  expect(chrome.runtime.sendMessage).not.toHaveBeenCalled();
  const box = document.querySelector("textarea");
  box.value = "my words";
  box.dispatchEvent(new Event("input"));

  chrome.tab = undefined;
  chrome.tabs.onActivated.emit();
  await shows("Open a YouTube video");
  chrome.tab = tab;
  chrome.tabs.onActivated.emit();
  await shows("Or paste a transcript:");
  expect(document.querySelector("textarea").value).toBe("my words");
  click("Summarize transcript");
  expect(chrome.runtime.sendMessage).toHaveBeenLastCalledWith(
    { type: "start", id: ID, request: { url: tab.url, language: "English", source: "audio", transcript: "my words" } });
  click("Try again");
  expect(chrome.runtime.sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({ request: expect.objectContaining({ source: "audio" }) }));
});

test("audio is offered instead of missing captions only for short videos", async () => {
  await open({ job: failed("no_captions", { video, request: { ...request, source: "captions" } }) });
  await shows("Use audio instead");
  await setJob(failed("no_captions", { video: { ...video, duration: 1801 } }));
  await shows("Paste a transcript to summarize it anyway:");
  expect(text()).not.toContain("Use audio instead");
  click("Change options");
  await shows("Summary in");
  expect(chrome.storage.session.data).toEqual({});
});

test("key problems lead to settings, and other errors to another try", async () => {
  await open({ job: failed("bad_key") });
  await shows("Failed: bad_key");
  click("Open settings");
  expect(chrome.runtime.openOptionsPage).toHaveBeenCalled();
  await setJob(failed("host"));
  await shows("Failed: host");
  click("Try again");
  expect(chrome.runtime.sendMessage).toHaveBeenLastCalledWith({ type: "start", id: ID, request });
  click("Change options");
  await shows("Summary in");
});

test("progress is announced to screen readers, but switching tabs is not", async () => {
  await open({ job: { status: "working", request, startedAt: Date.now(), step: 0 } });
  await shows("Getting the video");
  const status = document.getElementById("status");
  await setJob({ status: "working", request, startedAt: Date.now(), step: 2 });
  await vi.waitFor(() => expect(status.textContent).toBe("Writing the summary"));
  await setJob(done);
  await vi.waitFor(() => expect(status.textContent).toBe("Summary ready"));
  await setJob(failed("host"));
  await vi.waitFor(() => expect(status.textContent).toBe("Failed: host"));
  chrome.tab = undefined;
  chrome.tabs.onUpdated.emit();
  await shows("Open a YouTube video");
  expect(status.textContent).toBe("");
});

test("a redraw keeps keyboard focus in the panel, and an unchanged job is not redrawn", async () => {
  await open({ job: done });
  await shows("Elephants.");
  const button = buttonNamed("Summarize again");
  button.focus();
  chrome.tabs.onUpdated.emit();
  await new Promise((r) => setTimeout(r, 10));
  expect(document.activeElement).toBe(button);
  button.click();
  await shows("Summary in");
  expect(document.activeElement).toBe(document.querySelector("h1"));
});

test("each summary keeps its own scroll position", async () => {
  await open({ job: done });
  await shows("Elephants.");
  document.scrollingElement.scrollTop = 400;
  chrome.tab = undefined;
  chrome.tabs.onActivated.emit();
  await shows("Open a YouTube video");
  expect(document.scrollingElement.scrollTop).toBe(0);
  chrome.tab = tab;
  chrome.tabs.onActivated.emit();
  await shows("Elephants.");
  expect(document.scrollingElement.scrollTop).toBe(400);
});
