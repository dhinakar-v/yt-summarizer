import { loadSettings, saveSettings } from "./settings.js";

const MAX_AUDIO_SECONDS = 30 * 60;
const READING = { audio: "Transcribing the audio", captions: "Reading YouTube captions", pasted: "Reading your transcript" };
const ORIGIN = { audio: (job) => `the audio by ${job.transcriber}`, captions: () => "YouTube captions", pasted: () => "your transcript" };
const LANGUAGES = { English: "en", Hindi: "hi", Tamil: "ta", Telugu: "te", Kannada: "kn", Malayalam: "ml", Bengali: "bn", Marathi: "mr", Gujarati: "gu", Punjabi: "pa" };
const view = document.getElementById("view");
const drafts = new Map(); // videoId -> pasted transcript, kept while you switch tabs
const scrolls = new Map(); // place -> scroll position, so each summary keeps its own
const editing = new Set(); // videoIds whose finished summary is set aside to pick new options
const looked = new Set(); // videoIds already checked for a summary saved earlier
let shown = {}; // what is on screen: { key, place, id, stage }
let latestRefresh = 0;
let ticker;

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter(Boolean));
  return node;
}

function videoId(url = "") {
  return url.match(/^https:\/\/(?:www|m|music)\.youtube\.com\/(?:watch\?(?:[^#]*&)?v=|shorts\/|live\/)([\w-]{11})(?![\w-])/)?.[1];
}

const clock = (t) => {
  const h = Math.floor(t / 3600), m = Math.floor(t / 60) % 60, s = String(t % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
};

function start(id, request) {
  editing.delete(id);
  chrome.runtime.sendMessage({ type: "start", id, request });
}
const clearJob = (id) => chrome.storage.session.remove(`job:${id}`);

function seekButton(tabId, t) {
  if (t === null) return null;
  return el("button", {
    className: "link time", textContent: clock(t), ariaLabel: `Jump to ${clock(t)}`,
    onclick: () => chrome.scripting.executeScript({
      target: { tabId }, args: [t],
      func: (t) => { const v = document.querySelector("#movie_player video, video"); if (v) { v.currentTime = t; v.play(); } },
    }),
  });
}

function languagePicker(selected) {
  const select = el("select", { onchange: () => saveSettings({ language: select.value }) },
    ...Object.keys(LANGUAGES).map((name) => el("option", { textContent: name, selected: name === selected })));
  return { select, label: el("label", {}, "Summary in", select) };
}

const SOURCE_HINTS = {
  audio: "Works for videos up to 30 minutes. Longer ones use captions.",
  captions: "Uses YouTube's captions, for videos of any length.",
};

function sourcePicker(selected) {
  const choice = (value, text) => el("label", {},
    el("input", { type: "radio", name: "source", value, checked: value === selected, onchange: () => {
      document.getElementById("source-hint").textContent = SOURCE_HINTS[value];
      saveSettings({ source: value });
    } }), text);
  const label = el("span", { id: "source-label", textContent: "Transcript from" });
  const group = el("div", { className: "choice" }, label, el("span", { className: "toggle" }, choice("audio", "Audio"), choice("captions", "Captions")));
  group.setAttribute("role", "radiogroup");
  group.setAttribute("aria-labelledby", label.id);
  return group;
}

const link = (textContent, onclick) => el("button", { className: "link", textContent, onclick });
const button = (textContent, onclick, kind = "primary") => el("button", { className: kind, textContent, onclick });
const openSettings = () => chrome.runtime.openOptionsPage();
const settingsLink = () => link("Settings", openSettings);

function setEditing(id, on) {
  if (on) editing.add(id);
  else editing.delete(id);
  refresh();
}

function noVideoView() {
  return [el("p", { className: "mut", textContent: "Open a YouTube video to summarize it." }), el("footer", {}, settingsLink())];
}

function lookingView({ id }) {
  chrome.runtime.sendMessage({ type: "restore", id }).finally(() => {
    looked.add(id);
    refresh();
  });
  return [el("p", { className: "mut", textContent: "Looking for a saved summary…" })];
}

function setupView() {
  return [
    el("p", { textContent: "Add a Groq or OpenRouter API key to start. Either one works, and both have free models." }),
    button("Add an API key", openSettings),
  ];
}

function readyView({ id, tab, settings }) {
  const { select, label } = languagePicker(settings.language);
  const sources = sourcePicker(settings.source);
  return [
    sources,
    el("p", { id: "source-hint", className: "mut small hint", textContent: SOURCE_HINTS[settings.source] }),
    label,
    button("Summarize this video", () =>
      start(id, { url: tab.url, language: select.value, source: sources.querySelector(":checked").value })),
    el("footer", {}, editing.has(id) && link("Back to summary", () => setEditing(id, false)), settingsLink()),
  ];
}

const stepNames = (job) => ["Getting the video", READING[job.source ?? job.request.source], "Writing the summary"];

function workingView({ id, job }) {
  const elapsed = el("p", { className: "mut small" });
  const tick = () => { elapsed.textContent = `Started ${clock(Math.max(0, Math.round((Date.now() - job.startedAt) / 1000)))} ago`; };
  tick();
  ticker = setInterval(tick, 1000);
  return [
    el("ol", {}, ...stepNames(job).map((name, i) =>
      el("li", { textContent: name, className: i < job.step ? "ok" : i === job.step ? "now" : "", ariaCurrent: i === job.step ? "step" : null }))),
    elapsed,
    el("p", { className: "mut", textContent: "You can switch tabs or close this panel. The summary will be here when you come back." }),
    el("footer", {}, link("Cancel", () => chrome.runtime.sendMessage({ type: "cancel", id }))),
  ];
}

// No captions: offer whichever audio route is still open, and always offer the paste box.
function noCaptionsView({ id, tab, job, settings }) {
  const { select, label } = languagePicker(settings.language);
  const box = el("textarea", { value: drafts.get(id) ?? "", placeholder: "Paste the transcript here", ariaLabel: "Transcript",
    oninput: () => drafts.set(id, box.value) });
  const begin = (extra) => start(id, { url: tab.url, language: select.value, source: job.request.source, ...extra });
  const audioAllowed = job.video.duration <= MAX_AUDIO_SECONDS;
  return [
    el("p", { className: "error", textContent: job.message }),
    audioAllowed && button(job.request.source === "audio" ? "Try again" : "Use audio instead", () => begin({ source: "audio" })),
    el("p", { textContent: audioAllowed ? "Or paste a transcript:" : "Paste a transcript to summarize it anyway:" }),
    box, label,
    button("Summarize transcript", () => box.value.trim() ? begin({ transcript: box.value }) : box.focus(), audioAllowed ? "secondary" : "primary"),
    el("footer", {}, link("Change options", () => clearJob(id)), settingsLink()),
  ];
}

function errorView({ id, job }) {
  const needsKey = ["no_key", "bad_key"].includes(job.code);
  return [
    el("p", { className: "error", textContent: job.message }),
    needsKey && button("Open settings", openSettings),
    button("Try again", () => start(id, job.request), needsKey ? "secondary" : "primary"),
    el("footer", {}, link("Change options", () => clearJob(id)), !needsKey && settingsLink()),
  ];
}

function doneView({ id, tab, job }) {
  const { tldr, takeaways, sections } = job.summary;
  const openPage = () => chrome.tabs.create({ url: chrome.runtime.getURL(`summary.html?id=${id}`) });
  return [
    el("nav", { ariaLabel: "Summary actions" }, link("Open full page", openPage), link("Summarize again", () => setEditing(id, true)), settingsLink()),
    job.notes.length > 0 && el("p", { className: "mut small", textContent: `A fallback was used. ${job.notes.join(" ")}` }),
    el("div", { lang: LANGUAGES[job.request.language] },
      el("p", { textContent: tldr }),
      el("h2", { textContent: "Key takeaways", lang: "en" }),
      el("ul", {}, ...takeaways.map((x) => el("li", {}, seekButton(tab.id, x.t), x.text))),
      el("h2", { textContent: "Sections", lang: "en" }),
      ...sections.flatMap((x) => [
        el("h3", {}, seekButton(tab.id, x.t), x.title),
        el("ul", {}, ...x.points.map((p) => el("li", { textContent: p }))),
      ])),
    el("p", { className: "mut small credit", textContent: `Summary by ${job.model}, from ${ORIGIN[job.source](job)}.` }),
  ];
}

function pickView(job, id, hasKey) {
  if (!job && !looked.has(id)) return lookingView;
  if (!job || (job.status === "done" && editing.has(id))) return hasKey ? readyView : setupView;
  if (job.status === "error") return job.code === "no_captions" ? noCaptionsView : errorView;
  return job.status === "working" ? workingView : doneView;
}

// Replace the view, keeping what a full redraw would lose: scroll position, keyboard focus and spoken updates.
function draw({ key, place, id, stage, announcement }, title, content) {
  const hadFocus = document.hasFocus() && view.contains(document.activeElement);
  const page = document.scrollingElement;
  if (shown.place) scrolls.set(shown.place, page.scrollTop);
  const heading = el("h1", { textContent: title, tabIndex: -1 });
  view.replaceChildren(heading, ...content.filter(Boolean));
  page.scrollTop = scrolls.get(place) ?? 0;
  if (hadFocus) heading.focus({ preventScroll: true });
  // Speak only when this video's own job moved on, not when you switch tabs.
  const status = document.getElementById("status");
  if (shown.id !== id) status.textContent = "";
  else if (shown.stage !== stage) status.textContent = announcement;
  shown = { key, place, id, stage };
}

async function refresh() {
  const turn = ++latestRefresh; // events overlap, so only the newest refresh may draw
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const id = videoId(tab?.url);
  const job = id && (await chrome.storage.session.get(`job:${id}`))[`job:${id}`];
  const settings = await loadSettings();
  if (turn !== latestRefresh) return;

  const hasKey = Boolean(settings.groqKey || settings.openrouterKey);
  const body = id ? pickView(job, id, hasKey) : noVideoView;
  const title = !id ? "YT Summarize" : job?.video?.title ?? tab.title.replace(/^\(\d+\) /, "").replace(/ - YouTube$/, "");
  const key = JSON.stringify([tab?.id, id, title, job, body.name]);
  if (key === shown.key) return; // keep focus and scroll when nothing changed
  clearInterval(ticker);
  if (body === doneView || job?.status === "error") chrome.action.setBadgeText({ text: "" });
  const announcement = !job ? "" : job.status === "working" ? stepNames(job)[job.step] : job.status === "done" ? "Summary ready" : job.message;
  draw({ key, place: `${id} ${body.name}`, id, stage: `${job?.status} ${job?.step}`, announcement }, title, body({ id, tab, job, settings }));
}

chrome.tabs.onActivated.addListener(refresh);
chrome.tabs.onUpdated.addListener(refresh);
chrome.storage.onChanged.addListener(refresh); // jobs, and keys added in settings
refresh();
