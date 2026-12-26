import { loadSettings, saveLimits } from "./settings.js";

// One Job per video, stored in session storage under "job:<videoId>". The helper also keeps finished ones in the
// Windows temp folder, and `restore` brings them back after a restart. The panel only reads jobs; this file writes them.
// Job = { status: "working", request, startedAt, step, source? } | { status: "done", request, video, summary, source, transcriber, model, notes }
//     | { status: "error", request, code, message, video }
const HOST = "com.yt_summarize.helper";
const running = new Map(); // videoId -> function that cancels its job

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
chrome.action.setBadgeBackgroundColor({ color: "#0b6b5d" });
chrome.action.setBadgeTextColor({ color: "#ffffff" });

const save = (id, job) => chrome.storage.session.set({ [`job:${id}`]: job });

function hostError(raw = "") {
  if (/not found|forbidden/i.test(raw)) return "The helper isn't installed. Run install.ps1, then try again.";
  return `The helper stopped unexpectedly. ${raw}`;
}

// A job marked "working" with no live port was cut off when this worker last stopped.
const ready = chrome.storage.session.get().then((all) => Promise.all(
  Object.entries(all).filter(([key, job]) => key.startsWith("job:") && job.status === "working")
    .map(([key, job]) => save(key.slice(4), { status: "error", request: job.request, code: "interrupted", message: "Brave stopped this job before it finished. Try again." }))));

async function start(id, request) {
  if (running.has(id)) return;
  let finished = false, port, previous;
  const close = () => {
    finished = true;
    running.delete(id);
  };
  running.set(id, () => {
    close();
    port?.disconnect(); // the helper exits when its input closes
    if (previous?.status === "done") save(id, previous);
    else chrome.storage.session.remove(`job:${id}`);
  });
  await ready;
  previous = (await chrome.storage.session.get(`job:${id}`))[`job:${id}`];
  const settings = await loadSettings();
  if (finished) return;

  const working = { status: "working", request, startedAt: Date.now() };
  save(id, { ...working, step: 0 });
  const finish = (job) => {
    if (finished) return;
    close();
    // The panel clears this when it shows the result.
    chrome.action.setBadgeText({ text: job.status === "done" ? "✓" : "!" });
    save(id, { ...job, request });
  };
  port = chrome.runtime.connectNative(HOST);
  port.onMessage.addListener(({ type, ...rest }) => {
    if (finished) return;
    if (type === "progress") save(id, { ...working, ...rest });
    else if (type === "limits") {
      const { model, ...limits } = rest;
      saveLimits(model, limits);
    }
    else finish({ status: type, ...rest });
  });
  port.onDisconnect.addListener(() =>
    finish({ status: "error", code: "host", message: hostError(chrome.runtime.lastError?.message) }));
  // Settings go to the helper but not into the saved job, so keys stay out of session storage.
  port.postMessage({ type: "summarize", ...request, settings });
}

async function restore(id) {
  const saved = await chrome.runtime.sendNativeMessage(HOST, { type: "load", id }).catch(() => null);
  if (saved?.type !== "done" || running.has(id) || (await chrome.storage.session.get(`job:${id}`))[`job:${id}`]) return;
  const { type: status, ...rest } = saved;
  await save(id, { status, ...rest });
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.type === "start") {
    start(message.id, message.request);
  } else if (message.type === "cancel") {
    running.get(message.id)?.();
  } else if (message.type === "restore") {
    restore(message.id).finally(() => reply());
    return true;
  } else if (message.type === "open") {
    chrome.runtime.sendNativeMessage(HOST, { type: "open", id: message.id }, (answer) =>
      reply(answer ? answer.message : hostError(chrome.runtime.lastError?.message)));
    return true;
  }
});
