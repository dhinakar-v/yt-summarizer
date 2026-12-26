import { loadSettings, saveSettings } from "./settings.js";

const MAX_AUDIO_SECONDS = 30 * 60;
const READING = { audio: "Transcribing the audio", captions: "Reading YouTube captions", pasted: "Reading your transcript" };
const ORIGIN = { audio: (job) => `the audio by ${job.transcriber}`, captions: () => "YouTube captions", pasted: () => "your transcript" };
const LANGUAGES = ["English", "Hindi", "Tamil", "Telugu", "Kannada", "Malayalam", "Bengali", "Marathi", "Gujarati", "Punjabi"];
const view = document.getElementById("view");
const drafts = new Map(); // videoId -> pasted transcript, kept while you switch tabs
let shown;
let latestRefresh = 0;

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

const start = (id, request) => chrome.runtime.sendMessage({ type: "start", id, request });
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
    ...LANGUAGES.map((name) => el("option", { textContent: name, selected: name === selected })));
  return { select, label: el("label", {}, "Summary in", select) };
}

function sourcePicker(selected) {
  const choice = (value, text) => el("label", {},
    el("input", { type: "radio", name: "source", value, checked: value === selected, onchange: () => saveSettings({ source: value }) }), text);
  return el("fieldset", {}, el("legend", { textContent: "Transcript from" }), choice("audio", "Audio"), choice("captions", "Captions"));
}

const settingsLink = () => el("button", { className: "link", textContent: "Settings", onclick: () => chrome.runtime.openOptionsPage() });

function readyView({ id, tab, settings }) {
  const { select, label } = languagePicker(settings.language);
  const sources = sourcePicker(settings.source);
  return [
    el("p", { className: "mut", textContent: "The summary appears here while the video keeps playing." }),
    sources, label,
    el("button", { className: "primary", textContent: "Summarize this video", onclick: () =>
      start(id, { url: tab.url, language: select.value, source: sources.querySelector(":checked").value }) }),
    el("footer", {}, settingsLink()),
  ];
}

function workingView({ job }) {
  return [el("ol", {}, ...["Getting the video", READING[job.source ?? job.request.source], "Writing the summary"].map((name, i) =>
    el("li", { textContent: name, className: i < job.step ? "ok" : i === job.step ? "now" : "" })))];
}

// No captions: offer audio when it wasn't tried and the video is short enough, and always offer the paste box.
function noCaptionsView({ id, tab, job }) {
  const { select, label } = languagePicker(job.request.language);
  const box = el("textarea", { value: drafts.get(id) ?? "", placeholder: "Paste the transcript here", ariaLabel: "Transcript",
    oninput: () => drafts.set(id, box.value) });
  const begin = (extra) => start(id, { url: tab.url, language: select.value, source: job.request.source, ...extra });
  const canUseAudio = job.request.source === "captions" && job.video.duration <= MAX_AUDIO_SECONDS;
  return [
    el("p", { className: "error", textContent: job.message }),
    canUseAudio && el("button", { className: "primary", textContent: "Use audio instead", onclick: () => begin({ source: "audio" }) }),
    el("p", { textContent: canUseAudio ? "Or paste a transcript:" : "Paste a transcript to summarize it anyway:" }),
    box, label,
    el("button", { className: "primary", textContent: "Summarize transcript", onclick: () =>
      box.value.trim() ? begin({ transcript: box.value }) : box.focus() }),
    el("footer", {}, el("button", { className: "link", textContent: "Start over", onclick: () => clearJob(id) })),
  ];
}

function errorView({ id, job }) {
  const needsKey = ["no_key", "bad_key"].includes(job.code);
  return [
    el("p", { className: "error", textContent: job.message }),
    needsKey && el("button", { className: "primary", textContent: "Open settings", onclick: () => chrome.runtime.openOptionsPage() }),
    el("button", { className: "primary", textContent: "Try again", onclick: () => start(id, job.request) }),
    el("footer", {}, el("button", { className: "link", textContent: "Start over", onclick: () => clearJob(id) }), !needsKey && settingsLink()),
  ];
}

function doneView({ id, tab, job }) {
  const { tldr, takeaways, sections } = job.summary;
  const note = el("p", { className: "error", hidden: true });
  return [
    el("p", { textContent: tldr }),
    el("h2", { textContent: "Key takeaways" }),
    el("ul", {}, ...takeaways.map((x) => el("li", {}, seekButton(tab.id, x.t), x.text))),
    el("h2", { textContent: "Sections" }),
    ...sections.flatMap((x) => [
      el("h3", {}, seekButton(tab.id, x.t), x.title),
      el("ul", {}, ...x.points.map((p) => el("li", { textContent: p }))),
    ]),
    el("p", { className: "mut small", textContent: `Summary by ${job.model}, from ${ORIGIN[job.source](job)}.` }),
    job.notes.length > 0 && el("p", { className: "mut small", textContent: `A fallback was used. ${job.notes.join(" ")}` }),
    el("footer", {}, note,
      el("button", { className: "primary", textContent: "Open full page", onclick: async () => {
        const problem = await chrome.runtime.sendMessage({ type: "open", id });
        note.hidden = !problem;
        note.textContent = problem ?? "";
      } }),
      el("button", { className: "link", textContent: "Summarize again", onclick: () => clearJob(id) })),
  ];
}

async function refresh() {
  const turn = ++latestRefresh; // events overlap, so only the newest refresh may draw
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (turn !== latestRefresh) return;
  const id = videoId(tab?.url);
  if (!id) {
    shown = undefined;
    view.replaceChildren(el("h1", { textContent: "YT Summarize" }), el("p", { className: "mut", textContent: "Open a YouTube video to summarize it." }));
    return;
  }
  const job = (await chrome.storage.session.get(`job:${id}`))[`job:${id}`];
  const settings = await loadSettings();
  if (turn !== latestRefresh) return;
  const title = job?.video?.title ?? tab.title.replace(/^\(\d+\) /, "").replace(/ - YouTube$/, "");
  const key = JSON.stringify([tab.id, id, title, job]);
  if (key === shown) return; // keep focus and scroll when nothing changed
  shown = key;
  const body = !job ? readyView : job.status === "working" ? workingView : job.status === "done" ? doneView
    : job.code === "no_captions" ? noCaptionsView : errorView;
  view.replaceChildren(el("h1", { textContent: title }), ...body({ id, tab, job, settings }).filter(Boolean));
}

chrome.tabs.onActivated.addListener(refresh);
chrome.tabs.onUpdated.addListener(refresh);
chrome.storage.session.onChanged.addListener(refresh);
refresh();
