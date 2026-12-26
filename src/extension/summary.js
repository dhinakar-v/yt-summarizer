import { askHelper } from "./helper.js";
import { canSpeak, loadSettings, recordSpeechUse, saveSettings, SPEECH, speechChoices } from "./settings.js";

// Shows a saved summary, and has the helper turn it into audio when you click Listen.
const PART_LENGTH = 1200; // characters. Shorter parts show progress sooner, and longer ones use fewer requests.
const SKIP = 10; // seconds
const ICONS = { // SVG paths in a 24 by 24 box
  play: "M8 5v14l11-7z",
  pause: "M6 5h4v14H6zM14 5h4v14h-4z",
  stop: "M6 6h12v12H6z",
  back: "M15.4 7.4 14 6l-6 6 6 6 1.4-1.4L10.8 12z",
  forward: "M8.6 16.6 10 18l6-6-6-6-1.4 1.4 4.6 4.6z",
  previous: "M6 6h2v12H6zM9.5 12 18 18V6z",
  next: "M16 6h2v12h-2zM14.5 12 6 18V6z",
  close: "M19 6.4 17.6 5 12 10.6 6.4 5 5 6.4 10.6 12 5 17.6 6.4 19 12 13.4 17.6 19 19 17.6 13.4 12z",
};
const id = new URLSearchParams(location.search).get("id");

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function setIcon(button, icon, label) {
  button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true"><path d="${ICONS[icon]}"/></svg>`;
  button.ariaLabel = button.title = label;
}

function iconButton(icon, label, onclick) {
  const button = el("button", { type: "button", className: "icon", onclick });
  setIcon(button, icon, label);
  return button;
}

const clock = (time) => {
  const t = Math.floor(time);
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, "0")}`;
};

/** What to say for a heading or point: no timestamp, and a full stop so that the voice pauses after it. */
function spokenText(node) {
  const copy = node.cloneNode(true);
  copy.querySelectorAll(".t").forEach((time) => time.remove());
  const text = copy.textContent.trim().replace(/\s+/g, " ");
  return /[.!?:।…]$/.test(text) ? text : `${text}.`;
}

/** The summary as parts to record, each a list of { node, text }. A part ends before a heading where it can. */
function splitIntoParts(main) {
  const groups = []; // a run of headings and what follows it
  let afterHeading = false;
  for (const node of main.querySelectorAll("h1, .tldr, h2, h3, li")) {
    const heading = node.matches("h1, h2, h3");
    if (heading && !afterHeading) groups.push([]);
    afterHeading = heading;
    groups.at(-1).push({ node, text: spokenText(node) });
  }
  const size = (blocks) => blocks.reduce((sum, { text }) => sum + text.length, 0);
  const parts = [[]];
  const startNewFor = (blocks) => { if (parts.at(-1).length && size(parts.at(-1)) + size(blocks) > PART_LENGTH) parts.push([]); };
  for (const group of groups) {
    if (size(group) <= PART_LENGTH) startNewFor(group);
    for (const block of group) {
      startNewFor([block]);
      parts.at(-1).push(block);
    }
  }
  return parts;
}

// Brave doesn't load audio in a tab you switched away from, unless the tab has played some before. Playing this when you
// choose Listen lets the summary start while you're in another tab.
const SILENCE = "data:audio/wav;base64,UklGRmAAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YTwAAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgIA=";

function createPlayer(parts) {
  let sounds = []; // one Audio per part, empty until they are made
  let madeWith = ""; // the services and voices `sounds` was made with
  let at = 0; // index of the current part
  let playing = false;
  let run = 0; // counts clicks on Listen and Close, so that a replaced run can tell and give up
  let busy = false; // whether a run is still getting the audio ready
  let request = null; // its helper request
  const options = {}; // listenSpeed, listenVolume and listenShortcuts, as in settings.js

  const total = () => sounds.reduce((sum, s) => sum + s.duration, 0);
  const startOf = (part) => sounds.slice(0, part).reduce((sum, s) => sum + s.duration, 0);

  function showPlace() {
    const place = startOf(at) + (sounds[at]?.currentTime ?? 0);
    position.max = total();
    position.value = place;
    time.textContent = position.ariaValueText = `${clock(place)} of ${clock(total())}`;
  }

  function setPlaying(on) {
    playing = on;
    setIcon(playButton, on ? "pause" : "play", on ? "Pause" : "Play");
  }

  /** Bring a part into view, unless you scrolled away from the one before it. */
  function follow(from, to) {
    const bottom = bar.getBoundingClientRect().top;
    const inView = ({ node }) => {
      const box = node.getBoundingClientRect();
      return box.bottom > 0 && box.top < bottom;
    };
    if (!from.some(inView) || inView(to[0])) return;
    const instant = document.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches; // smooth scrolling stalls in a hidden tab
    to[0].node.scrollIntoView({ block: "center", behavior: instant ? "instant" : "smooth" });
  }

  function mark(part) {
    for (const node of document.querySelectorAll(".reading")) node.classList.remove("reading");
    for (const { node } of parts[part] ?? []) node.classList.add("reading");
  }

  /** Go to a time inside a part, and keep playing if it was. */
  function goTo(part, seconds = 0) {
    sounds[at].pause();
    if (part !== at) {
      sounds[at].currentTime = 0;
      follow(parts[at], parts[part]);
    }
    at = part;
    sounds[at].currentTime = seconds;
    mark(at);
    showPlace();
    if (playing) play();
  }

  function play() {
    setPlaying(true);
    mark(at);
    sounds[at].play().catch((error) => {
      if (error.name !== "AbortError") setPlaying(false); // the browser can refuse sound until you click
    });
  }

  function pause() {
    setPlaying(false);
    sounds[at].pause();
  }

  function stop() {
    if (!sounds.length) return;
    pause();
    goTo(0);
    mark(null);
  }

  function seek(target) {
    const wanted = Math.min(Math.max(target, 0), total());
    let part = sounds.length - 1;
    while (part > 0 && startOf(part) > wanted) part--;
    goTo(part, wanted - startOf(part));
  }

  const skip = (seconds) => seek(startOf(at) + sounds[at].currentTime + seconds);
  const toggle = () => playing ? pause() : play();
  function movePart(step) {
    // Like a music player, going back first returns to the start of this part.
    const part = step < 0 && sounds[at].currentTime > 3 ? at : at + step;
    goTo(Math.min(Math.max(part, 0), sounds.length - 1));
  }

  const forget = (old) => old.forEach((sound) => URL.revokeObjectURL(sound.src));

  async function loadSound(mime, base64Slices, part) {
    const bytes = Uint8Array.from(atob(base64Slices.join("")), (c) => c.charCodeAt(0));
    const sound = new Audio(URL.createObjectURL(new Blob([bytes], { type: mime })));
    await new Promise((resolve, reject) => {
      sound.onloadedmetadata = resolve;
      sound.onerror = () => {
        forget([sound]);
        reject(new Error("The browser couldn't play the audio. Try another voice in settings."));
      };
    });
    sound.ontimeupdate = () => { if (part === at) showPlace(); };
    sound.onended = () => {
      if (!playing) return;
      if (part + 1 < sounds.length) goTo(part + 1);
      else stop();
    };
    return sound;
  }

  function showProgress(service, ready, all) {
    meter.value = ready / all;
    progressText.textContent = `Making the audio with ${SPEECH[service]}: ${ready} of ${all} parts, ${Math.round((ready / all) * 100)}%`;
  }

  /** Show one of the bar's three faces: "making", "player" or "problem". */
  function show(face, text = "") {
    makingBox.hidden = face !== "making";
    playerBox.hidden = face !== "player";
    problemButtons.hidden = face !== "problem";
    bar.hidden = false; // first, since screen readers skip changes to hidden text
    status.textContent = text;
    if (face === "problem") retryButton.focus();
  }

  function apply(changes) {
    Object.assign(options, changes);
    const { listenSpeed, listenVolume, listenShortcuts } = options;
    for (const sound of sounds) Object.assign(sound, { playbackRate: listenSpeed, volume: listenVolume });
    speed.set(listenSpeed);
    volume.set(listenVolume);
    shortcuts.checked = listenShortcuts;
  }

  /** Get every part from the helper. Returns false if this run was replaced meanwhile. */
  async function make(choices, isCurrent) {
    const received = []; // one { mime, slices } per part
    let result;
    request = askHelper({ type: "speak", id, texts: parts.map((blocks) => blocks.map((b) => b.text).join("\n")), speech: choices }, (message) => {
      const { type, service, ...rest } = message;
      if (type === "speech") showProgress(service, rest.ready, rest.total);
      else if (type === "used" || type === "refused") recordSpeechUse(message);
      else if (type === "audio") (received[rest.part] ??= { mime: rest.mime, slices: [] }).slices.push(rest.data);
      else result = message;
      return type === "spoken";
    });
    await request.done;
    const results = await Promise.allSettled(received.map(({ mime, slices }, part) => loadSound(mime, slices, part)));
    const loaded = results.filter((r) => r.status === "fulfilled").map((r) => r.value);
    const failed = results.find((r) => r.status === "rejected");
    if (failed || !isCurrent()) {
      forget(loaded);
      if (failed) throw failed.reason;
      return false;
    }
    forget(sounds);
    sounds = loaded;
    at = 0;
    credit.textContent = [`Voice by ${SPEECH[result.service]}.`, ...result.notes].join(" ");
    return true;
  }

  async function listen() {
    if (busy || (!bar.hidden && !playerBox.hidden)) return;
    const mine = ++run, isCurrent = () => mine === run;
    busy = true;
    new Audio(SILENCE).play().catch(() => {}); // if this is refused, the audio loads when you come back
    try {
      await prepareAndPlay(isCurrent);
    } catch (error) {
      if (isCurrent()) show("problem", error.message);
    }
    if (isCurrent()) busy = false;
  }

  async function prepareAndPlay(isCurrent) {
    const settings = await loadSettings(), choices = speechChoices(settings), wanted = JSON.stringify(choices);
    if (!isCurrent()) return;
    if (!choices.some(canSpeak)) {
      const names = choices.map(({ service }) => SPEECH[service]).join(" or ");
      return show("problem", `Add ${/^[AEIOU]/.test(names) ? "an" : "a"} ${names} API key in settings to listen.`);
    }
    if (!sounds.length || wanted !== madeWith) {
      show("making");
      progressText.textContent = "Starting…";
      meter.value = 0;
      cancelButton.focus();
      if (!await make(choices, isCurrent)) return;
      madeWith = wanted;
    }
    show("player");
    const { listenSpeed, listenVolume, listenShortcuts } = settings;
    apply({ listenSpeed, listenVolume, listenShortcuts });
    showPlace();
    playButton.focus();
    play();
  }

  function close() {
    run++;
    if (busy) request?.cancel();
    busy = false;
    stop();
    bar.hidden = true;
    listenButton.focus();
  }

  const KEYS = { k: toggle, j: () => skip(-SKIP), l: () => skip(SKIP), J: () => movePart(-1), L: () => movePart(1), Escape: close };
  document.addEventListener("keydown", (event) => {
    if (bar.hidden || playerBox.hidden || !shortcuts.checked || event.ctrlKey || event.altKey || event.metaKey || event.target.closest("input")) return;
    const letter = event.shiftKey ? event.key.toUpperCase() : event.key.toLowerCase(); // whatever caps lock says
    const act = KEYS[event.key.length === 1 ? letter : event.key];
    if (!act) return;
    event.preventDefault();
    act();
  });

  function slider(name, label, min, max, format) {
    const output = el("output");
    const input = el("input", { type: "range", min, max, step: 0.1 });
    const describe = () => { output.textContent = input.ariaValueText = format(Number(input.value)); };
    const set = (value) => { input.value = value; describe(); };
    input.addEventListener("input", describe);
    input.addEventListener("change", () => save({ [name]: Number(input.value) }));
    return { label: el("label", {}, label, input, output), set };
  }
  const save = (changes) => {
    apply(changes);
    saveSettings(changes);
  };

  const speed = slider("listenSpeed", "Speed", 0.5, 3, (value) => `${value.toFixed(1)}×`);
  const volume = slider("listenVolume", "Volume", 0, 1, (value) => `${Math.round(value * 100)}%`);
  const shortcuts = el("input", { type: "checkbox", onchange: () => save({ listenShortcuts: shortcuts.checked }) });
  const position = el("input", { type: "range", min: 0, step: "any", oninput: () => seek(Number(position.value)) });
  const time = el("span", { className: "time" });
  const credit = el("span");
  const playButton = iconButton("play", "Play", toggle);
  const settingsButton = () => el("button", { type: "button", textContent: "Open settings", onclick: () => chrome.runtime.openOptionsPage() });
  const cancelButton = el("button", { type: "button", textContent: "Cancel", onclick: close });
  const meter = el("progress", { max: 1, value: 0, ariaLabel: "Audio made" });
  const progressText = el("p", { role: "status" });
  const makingBox = el("div", { className: "controls" }, progressText, meter, cancelButton);
  const playerBox = el("div", {},
    el("div", { className: "controls" },
      iconButton("previous", "Previous part", () => movePart(-1)),
      iconButton("back", `Back ${SKIP} seconds`, () => skip(-SKIP)),
      playButton,
      iconButton("forward", `Forward ${SKIP} seconds`, () => skip(SKIP)),
      iconButton("next", "Next part", () => movePart(1)),
      iconButton("stop", "Stop", stop),
      el("label", { className: "position" }, el("span", { className: "sr-only", textContent: "Position" }), position),
      time,
      iconButton("close", "Close player", close)),
    el("div", { className: "options" }, speed.label, volume.label, el("label", {}, "Keyboard shortcuts", shortcuts)),
    el("p", { className: "note", textContent: "K: play or pause. J, L: back or forward 10 seconds. Shift+J, Shift+L: previous or next part. Esc: close." }),
    el("p", { className: "note" }, credit, " ", settingsButton()));
  const status = el("p", { role: "status", id: "listen-problem" });
  const retryButton = el("button", { type: "button", textContent: "Try again", onclick: listen });
  retryButton.setAttribute("aria-describedby", status.id);
  const problemButtons = el("div", { className: "options" },
    retryButton, settingsButton(),
    el("button", { type: "button", textContent: "Close", onclick: close }));
  const bar = el("section", { className: "player", ariaLabel: "Listen to the summary", lang: "en", hidden: true }, status, makingBox, playerBox, problemButtons);
  const listenButton = el("button", { type: "button", className: "listen", lang: "en", textContent: "Listen", onclick: listen });
  return { bar, listenButton };
}

async function openSummary() {
  let page = "";
  await askHelper({ type: "page", id }, ({ data, last }) => {
    page += data;
    return last;
  }).done;
  const saved = new DOMParser().parseFromString(page, "text/html"); // its scripts never run
  const main = saved.querySelector("main"), { lang } = saved.documentElement;
  document.documentElement.lang = lang;
  document.title = saved.title;
  document.head.prepend(saved.querySelector("style"));
  document.querySelector("main").replaceWith(main);
  if (lang !== "en") return; // the voices haven't been tried in the other languages yet
  const { bar, listenButton } = createPlayer(splitIntoParts(main));
  main.querySelector("header div").append(listenButton);
  main.after(bar);
  // Leave room under the page for the bar, whatever height it takes.
  new ResizeObserver(() => document.documentElement.style.setProperty("--bar", `${bar.offsetHeight}px`)).observe(bar);
}

openSummary().catch((error) => { document.getElementById("opening").textContent = error.message; });
