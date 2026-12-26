// Talks to the Python helper. Its docstring in host.py lists the messages.
export const HOST = "com.yt_summarize.helper";

export function hostError(raw = "") {
  if (/not found|forbidden/i.test(raw)) return "The helper isn't installed. Run install.ps1, then try again.";
  return `The helper stopped unexpectedly. ${raw}`;
}

/** Send one request and pass each reply to `onMessage` until that returns true. Cancelling stops the helper. */
export function askHelper(request, onMessage) {
  const port = chrome.runtime.connectNative(HOST);
  let over = false;
  const done = new Promise((resolve, reject) => {
    const end = (settle, value) => {
      over = true;
      settle(value);
    };
    port.onMessage.addListener((message) => {
      if (over) return;
      if (message.type === "error") end(reject, new Error(message.message));
      else if (onMessage(message)) end(resolve);
    });
    port.onDisconnect.addListener(() => end(reject, new Error(hostError(chrome.runtime.lastError?.message))));
  });
  port.postMessage(request);
  const cancel = () => {
    over = true;
    port.disconnect(); // the helper exits when its input closes
  };
  return { done, cancel };
}
