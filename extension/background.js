import { loadSettings } from "./settings.js";

// One Job per video, stored in session storage under "job:<videoId>". The panel only reads jobs; this file writes them.
// Job = { status: "working", request, step, source? } | { status: "done", request, video, summary, source, transcriber, model, notes }
//     | { status: "error", request, code, message, video }
const HOST = "com.yt_summarize.helper";
const running = new Set();

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });

const save = (id, job) => chrome.storage.session.set({ [`job:${id}`]: job });

function hostError(raw = "") {
  if (/not found|forbidden/i.test(raw)) return "The helper isn't installed. Run install.ps1, then try again.";
  return `The helper stopped unexpectedly. ${raw}`;
}

// A job marked "working" with no live port was cut off when this worker last stopped.
const ready = chrome.storage.session.get().then((all) => Promise.all(
  Object.entries(all).filter(([key, job]) => key.startsWith("job:") && job.status === "working")
    .map(([key, job]) => save(key.slice(4), { status: "error", request: job.request, code: "interrupted", message: "This was interrupted." }))));

async function start(id, request) {
  if (running.has(id)) return;
  running.add(id);
  await ready;
  save(id, { status: "working", request, step: 0 });
  let finished = false;
  const finish = (job) => {
    if (finished) return;
    finished = true;
    running.delete(id);
    save(id, { ...job, request });
  };
  const port = chrome.runtime.connectNative(HOST);
  port.onMessage.addListener(({ type, ...rest }) => {
    if (type === "progress") save(id, { status: "working", request, ...rest });
    else finish({ status: type, ...rest });
  });
  port.onDisconnect.addListener(() =>
    finish({ status: "error", code: "host", message: hostError(chrome.runtime.lastError?.message) }));
  // Settings go to the helper but not into the saved job, so keys stay out of session storage.
  port.postMessage({ type: "summarize", ...request, settings: await loadSettings() });
}

chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (message.type === "start") {
    start(message.id, message.request);
  } else if (message.type === "open") {
    chrome.runtime.sendNativeMessage(HOST, { type: "open", id: message.id }, (answer) =>
      reply(answer ? answer.message : hostError(chrome.runtime.lastError?.message)));
    return true;
  }
});
