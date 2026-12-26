// Reads a saved summary page aloud with the browser's own speech engine. host.py embeds this file in every page it writes.
const synth = window.speechSynthesis;
const lang = document.documentElement.lang;
const ICONS = { // SVG paths in a 24 by 24 box
  play: "M8 5v14l11-7z",
  pause: "M6 5h4v14H6zM14 5h4v14h-4z",
  stop: "M6 6h12v12H6z",
  previousSentence: "M15.4 7.4 14 6l-6 6 6 6 1.4-1.4L10.8 12z",
  nextSentence: "M8.6 16.6 10 18l6-6-6-6-1.4 1.4 4.6 4.6z",
  previousSection: "M6 6h2v12H6zM9.5 12 18 18V6z",
  nextSection: "M16 6h2v12h-2zM14.5 12 6 18V6z",
  close: "M19 6.4 17.6 5 12 10.6 6.4 5 5 6.4 10.6 12 5 17.6 6.4 19 12 13.4 17.6 19 19 17.6 13.4 12z",
};
const STORE = "yt-summarize-reader"; // local storage, shared by every saved page in this browser
const DEFAULTS = { rate: 1, pitch: 1, volume: 1, shortcuts: true, voices: {} }; // voices: { language: voice name }
let settings = loadSettings();
let at = null; // index of the current sentence, or null when stopped
let current = null; // the utterance being spoken, or null when paused or stopped

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function loadSettings() {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORE)) };
  } catch {
    return DEFAULTS; // storage is blocked or damaged
  }
}

function saveSettings(changed) {
  settings = changed;
  try {
    localStorage.setItem(STORE, JSON.stringify(settings));
  } catch { /* storage is blocked, so the change lasts until the page closes */ }
  showSettings();
  if (current) play();
}

const baseLanguage = (tag) => tag.split(/[-_]/)[0];
const usableVoices = () => synth.getVoices().filter((v) => v.localService && baseLanguage(v.lang) === lang);

function chosenVoice() {
  const voices = usableVoices();
  return voices.find((v) => v.name === settings.voices[lang]) ?? voices.find((v) => v.default) ?? voices[0];
}

function setIcon(button, icon, label) {
  button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ICONS[icon]}"/></svg>`;
  button.ariaLabel = button.title = label;
}

function iconButton(icon, label, onclick) {
  const button = el("button", { type: "button", className: "icon", lang: "en", onclick });
  setIcon(button, icon, label);
  return button;
}

const splitter = new Intl.Segmenter(lang, { granularity: "sentence" });

/** Wrap each sentence of a block in a span. Timestamps stay outside. */
function wrapSentences(block) {
  const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
  const texts = [];
  while (walker.nextNode()) if (walker.currentNode.data.trim() && !walker.currentNode.parentElement.matches(".t")) texts.push(walker.currentNode);
  return texts.flatMap((text) => {
    const spans = [...splitter.segment(text.data)].map(({ segment }) => el("span", { textContent: segment }));
    text.replaceWith(...spans);
    return spans;
  });
}

/** The page as a list of { span, section }. A run of headings starts one section. */
function readPage() {
  const list = [];
  let section = -1, afterHeading = false;
  for (const block of document.querySelectorAll("h1, .tldr, h2, h3, li")) {
    const heading = block.matches("h1, h2, h3");
    if (heading && !afterHeading) section++;
    afterHeading = heading;
    const start = list.length;
    if (lang !== "en" && block.matches("h2")) continue; // these two headings are always in English
    list.push(...wrapSentences(block).map((span) => ({ span, section })));
    addReadFromHere(block, heading, start);
  }
  return list;
}

function addReadFromHere(block, heading, start) {
  const button = iconButton("play", "Read from here", () => openBar(start));
  button.classList.add("from-here");
  let line = block;
  if (heading) { // beside the heading, so its name stays just the heading text
    line = el("div");
    block.replaceWith(line);
    line.append(block);
  }
  line.classList.add("line");
  line.append(button);
}

/** Keep the reading in view, unless you scrolled away from the sentence before it. */
function follow(from, to, jumped) {
  const bottom = bar.getBoundingClientRect().top;
  const [before, target] = [from, to].map((s) => s?.span.getBoundingClientRect());
  const scrolledAway = before && (before.bottom < 0 || before.top > bottom);
  if ((scrolledAway && !jumped) || (target.top >= 0 && target.bottom <= bottom)) return;
  // Smooth scrolling stalls in a background tab.
  const instant = jumped || document.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches;
  to.span.scrollIntoView({ block: "center", behavior: instant ? "instant" : "smooth" });
}

function mark(index, jumped = true) {
  if (index !== null) follow(sentences[at], sentences[index], jumped);
  sentences[at]?.span.classList.remove("reading");
  at = index;
  sentences[at]?.span.classList.add("reading");
  progress.textContent = `Sentence ${(at ?? 0) + 1} of ${sentences.length}`;
}

function setCurrent(utterance) {
  current = utterance;
  setIcon(playButton, current ? "pause" : "play", current ? "Pause" : "Play");
}

function silence() {
  if (!current) return; // another page may be speaking, and cancel() would cut it off
  setCurrent(null);
  synth.cancel();
}

function stop() {
  silence();
  mark(null);
}

function speak(index, jumped) {
  mark(index, jumped);
  status.textContent = "";
  const utterance = new SpeechSynthesisUtterance(sentences[index].span.textContent.trim());
  const voice = chosenVoice(), { rate, pitch, volume } = settings;
  Object.assign(utterance, { voice, lang: voice.lang, rate, pitch, volume });
  utterance.onend = () => {
    if (utterance !== current) return;
    if (index + 1 < sentences.length) speak(index + 1, false);
    else stop();
  };
  utterance.onerror = ({ error }) => {
    if (utterance !== current) return;
    setCurrent(null);
    if (["interrupted", "canceled"].includes(error)) return stop(); // another page started speaking
    status.textContent = "This voice couldn't read the text. Pick another voice, then press Play.";
  };
  setCurrent(utterance);
  synth.speak(utterance);
}

function play(index = at ?? 0) {
  if (playButton.disabled) return;
  setCurrent(null);
  synth.cancel(); // also stops any other page
  speak(index, true);
}

function move(index) {
  if (current) play(index);
  else mark(index);
}

function moveSentence(step) {
  move(Math.min(Math.max((at ?? 0) + step, 0), sentences.length - 1));
}

function moveSection(step) {
  const from = at ?? 0, startOf = (section) => sentences.findIndex((s) => s.section === section);
  const { section } = sentences[from];
  if (step < 0) move(from > startOf(section) ? startOf(section) : Math.max(startOf(section - 1), 0));
  else move(startOf(Math.min(section + 1, sentences.at(-1).section)));
}

const toggle = () => current ? silence() : play();

const KEYS = {
  k: toggle, j: () => moveSentence(-1), l: () => moveSentence(1), J: () => moveSection(-1), L: () => moveSection(1), Escape: closeBar,
};

function onKey(event) {
  if (bar.hidden || !settings.shortcuts || event.ctrlKey || event.altKey || event.metaKey || event.target.closest("select, input")) return;
  const letter = event.shiftKey ? event.key.toUpperCase() : event.key.toLowerCase(); // whatever caps lock says
  const act = KEYS[event.key.length === 1 ? letter : event.key];
  if (!act) return;
  event.preventDefault();
  act();
}

function openBar(index) {
  bar.hidden = false;
  if (playButton.disabled) return closeButton.focus();
  playButton.focus();
  play(index);
}

function closeBar() {
  stop();
  bar.hidden = true;
  listenButton.focus();
}

function slider(name, label, min, max, format) {
  const output = el("output");
  const input = el("input", { type: "range", min, max, step: 0.1 });
  const describe = () => { output.textContent = input.ariaValueText = format(Number(input.value)); };
  input.addEventListener("input", describe);
  input.addEventListener("change", () => saveSettings({ ...settings, [name]: Number(input.value) }));
  const show = () => { input.value = settings[name]; describe(); };
  return { label: el("label", {}, label, input, output), show };
}

function showSettings() {
  const voice = chosenVoice();
  voiceSelect.replaceChildren(...usableVoices().map((v) => new Option(v.name, v.name, false, v === voice)));
  voiceSelect.disabled = playButton.disabled = !voice;
  status.textContent = voice ? "" : `This PC has no ${new Intl.DisplayNames("en", { type: "language" }).of(lang)} voice. `
    + "In Windows, open Settings > Time & language > Speech and look for one under Manage voices. "
    + "Windows doesn't have every language. After adding one, restart the browser.";
  shortcuts.checked = settings.shortcuts;
  for (const { show } of [speed, pitch, volume]) show();
}

const times = (value) => `${value.toFixed(1)}×`;
const speed = slider("rate", "Speed", 0.5, 3, times);
const pitch = slider("pitch", "Pitch", 0.5, 2, times);
const volume = slider("volume", "Volume", 0.1, 1, (value) => `${Math.round(value * 100)}%`);
const voiceSelect = el("select", { onchange: () => saveSettings({ ...settings, voices: { ...settings.voices, [lang]: voiceSelect.value } }) });
const shortcuts = el("input", { type: "checkbox", onchange: () => saveSettings({ ...settings, shortcuts: shortcuts.checked }) });
const closeButton = iconButton("close", "Close reader", closeBar);
const playButton = iconButton("play", "Play", toggle);
const progress = el("p", { className: "progress" });
const status = el("p", { role: "status" });
const bar = el("section", { className: "reader", ariaLabel: "Read aloud", lang: "en", hidden: true },
  el("div", { className: "controls" },
    iconButton("previousSection", "Previous section", () => moveSection(-1)),
    iconButton("previousSentence", "Previous sentence", () => moveSentence(-1)),
    playButton,
    iconButton("nextSentence", "Next sentence", () => moveSentence(1)),
    iconButton("nextSection", "Next section", () => moveSection(1)),
    iconButton("stop", "Stop", stop),
    progress,
    closeButton),
  status,
  el("div", { className: "options" }, el("label", {}, "Voice", voiceSelect), speed.label),
  el("details", {}, el("summary", { textContent: "More options" }),
    el("div", { className: "options" }, pitch.label, volume.label,
      el("button", { type: "button", textContent: "Reset to defaults", onclick: () => saveSettings(DEFAULTS) }),
      el("label", {}, "Keyboard shortcuts", shortcuts)),
    el("p", { className: "keys", textContent: "K: play or pause. J, L: previous or next sentence. Shift+J, Shift+L: previous or next section. Esc: close." })));
const listenButton = el("button", { type: "button", className: "listen", lang: "en", textContent: "Listen", onclick: () => openBar() });
let sentences = [];

if (synth) {
  sentences = readPage();
  document.querySelector("header div").append(listenButton);
  document.body.append(bar);
  showSettings();
  // Leave room under the page for the bar, whatever height it takes.
  new ResizeObserver(() => document.documentElement.style.setProperty("--bar", `${bar.offsetHeight}px`)).observe(bar);
  synth.addEventListener("voiceschanged", showSettings); // some browsers list their voices late
  document.addEventListener("keydown", onKey);
  window.addEventListener("pagehide", stop);
}
