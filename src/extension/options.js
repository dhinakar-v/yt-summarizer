import { canSpeak, clearLimits, DEFAULTS, LIMITS, loadSettings, saveSettings, SPEECH, SPEECH_USE, speechChoices } from "./settings.js";

const $ = (id) => document.getElementById(id);
const MIN_CONTEXT = 32000; // leaves out speech, safety and other models that can't hold a transcript

const JOBS = { audio: "AudioModel", summary: "Model" }; // job -> the setting that holds its model
const SPEECH_MODEL = "SpeechModel"; // the same for a service that reads summaries aloud
const byId = (models) => models.map((m) => m.id).sort();
const isFree = (m) => Number(m.pricing.prompt) === 0 && Number(m.pricing.completion) === 0;
const freeFirst = (models) => ({ Free: byId(models.filter(isFree)), Paid: byId(models.filter((m) => !isFree(m))) });

// `models` returns { group label: model ids } for a job's dropdown, and `voices` returns [{ id, name }].
const PROVIDERS = {
  groq: {
    name: "Groq",
    testUrl: "https://api.groq.com/openai/v1/models",
    suffixes: ["AudioModel", "Model"],
    needsKeyToList: true,
    async models(suffix, key) {
      const { data } = await getJson("https://api.groq.com/openai/v1/models", key);
      return { Models: byId(data.filter((m) => suffix === "AudioModel" ? m.id.startsWith("whisper")
        : m.context_window >= MIN_CONTEXT && !m.id.includes("safeguard"))) };
    },
  },
  openrouter: {
    name: "OpenRouter",
    testUrl: "https://openrouter.ai/api/v1/key",
    suffixes: ["AudioModel", "Model", SPEECH_MODEL],
    async models(suffix) {
      if (suffix === "AudioModel") {
        const { data } = await getJson("https://openrouter.ai/api/v1/models?output_modalities=transcription");
        return freeFirst(data.filter((m) => !m.id.endsWith(":batch")));
      }
      if (suffix === SPEECH_MODEL) return { Free: byId(await openrouterVoiceModels()) };
      const { data } = await getJson("https://openrouter.ai/api/v1/models");
      return freeFirst(data.filter((m) => m.context_length >= MIN_CONTEXT && m.architecture.output_modalities.join() === "text"));
    },
    async voices(settings) {
      const model = (await openrouterVoiceModels()).find((m) => m.id === settings.openrouterSpeechModel);
      return (model ? voicesOf(model) : []).map((id) => ({ id, name: id[0].toUpperCase() + id.slice(1) }));
    },
  },
  fish: {
    name: SPEECH.fish,
    testUrl: "https://api.fish.audio/wallet/self/api-credit", // most keys can't read this, but only a real one is told so
    suffixes: [SPEECH_MODEL],
    models: async () => ({ Free: ["s3-pro-free"] }), // Fish bills a name it doesn't know as its paid model
    needsKeyForVoices: true,
    async voices({ fishKey }) {
      // Designed and licensed voices only, which leaves out copies of real people that users uploaded.
      const query = "language=en&sort_by=score&page_size=40&source=voice_design&source=licensed";
      const { items } = await getJson(`https://api.fish.audio/model?${query}`, fishKey);
      return items.map(({ _id, title, tags }) => ({ id: _id, name: tags.length ? `${title} (${tags.slice(0, 3).join(", ")})` : title }));
    },
  },
  elevenlabs: {
    name: SPEECH.elevenlabs,
    testUrl: "https://api.elevenlabs.io/v1/user/subscription",
    suffixes: [SPEECH_MODEL],
    headers: (key) => ({ "xi-api-key": key }),
    models: async () => ({ Models: ["eleven_v4", "eleven_v3", "eleven_multilingual_v2"] }), // one credit per character each
    needsKeyForVoices: true,
    async voices({ elevenlabsKey }) {
      const url = "https://api.elevenlabs.io/v1/voices";
      const { voices } = await getJson(url, elevenlabsKey, PROVIDERS.elevenlabs.headers).catch((e) => {
        if (!e.lacksPermission) throw e;
        return getJson(url); // anyone can list the standard voices
      });
      return voices.map(({ voice_id, name }) => ({ id: voice_id, name }));
    },
  },
  phonon: { // runs on this PC, so it has no key
    name: SPEECH.phonon,
    suffixes: [SPEECH_MODEL],
    models: async () => ({ "On this PC": ["phonon-31m-en"] }),
    voices: async () => Object.entries(PHONON_VOICES).flatMap(([kind, names]) => names.map((name) => ({ id: name, name: `${name} (${kind})` }))),
  },
};

// Phonon's English voices, apart from its fairy-tale characters. The helper uses a fixed version of the catalog, so they don't change.
const PHONON_VOICES = {
  "British, female": ["Maeve", "Freya", "Pippa", "Elodie-Rose", "Imogen", "Lottie", "Bryony", "Tilly"],
  "British, male": ["Alfie", "Hugh", "Edwin", "Spencer", "Toby", "Teddy", "Reuben"],
  "American, female": ["Zoey", "Juniper", "Everly", "Harper", "Hadley", "Delia", "Marlowe", "Brooklyn"],
  "American, male": ["Easton", "Micah", "Trevor", "Russell", "Preston", "Miles", "Sterling"],
};

const voicesOf = (model) => model.output_modalities[0].supported_parameters.voice?.values ?? [];
async function openrouterVoiceModels() {
  const { data } = await getJson("https://openrouter.ai/api/v1/audio/speech/models");
  return data.filter((m) => m.id.endsWith(":free") && voicesOf(m).length);
}

async function getJson(url, key, headers = (key) => ({ Authorization: `Bearer ${key}` })) {
  const reply = await fetch(url, key ? { headers: headers(key) } : {});
  if (reply.ok) return reply.json();
  const body = await reply.json().catch(() => null);
  // The key is real, but isn't allowed to do this. ElevenLabs and Fish Audio each have their own way to say so.
  const lacksPermission = body?.detail?.status === "missing_permissions" || body?.code === "api_key_scope_forbidden";
  throw Object.assign(new Error(`Error ${reply.status}`), { status: reply.status, lacksPermission });
}

// Lookups overlap, so only the latest one for each part of the page may change it.
const latest = {};
function startLookup(part) {
  const turn = latest[part] = (latest[part] ?? 0) + 1;
  return () => latest[part] === turn;
}

const rejected = (error) => [401, 403].includes(error.status) && !error.lacksPermission;
const NO_USER_ACCESS = "This key can't read your credits. In ElevenLabs, set its User permission to Access.";

function setStatus(id, text, kind = "") {
  $(id).textContent = text;
  $(id).className = `status ${kind}`;
  showRow($(id));
}

/** Show lines of { text, kind } together, so that only the ones about a problem stand out. `brief` is for the closed row. */
function setLines(id, lines, brief = "") {
  $(id).replaceChildren(...lines.filter(({ text }) => text).flatMap(({ text, kind = "" }, i) =>
    [i ? " " : "", Object.assign(document.createElement("span"), { className: `line ${kind}`, textContent: text })]));
  const card = $(id).closest(".card");
  if (card) card.dataset.brief = brief;
  showRow($(id));
}

/** Each card's row says what is chosen and what is left, and repeats every problem inside, so that a closed card hides none. */
function showRow(node) {
  const card = node.closest(".card");
  if (!card) return;
  const chosen = [...card.querySelectorAll("select")].at(-1)?.selectedOptions[0]?.textContent; // the voice, if it has one
  card.querySelector(".brief").textContent = [chosen, card.dataset.brief].filter(Boolean).join(" · ");
  card.querySelector(".problem").textContent = [...card.querySelectorAll(".body .bad")].map((line) => line.textContent).join(" ");
}

/** Name each card's role, and put the ones in use first. `roles` is [[an id inside the card, its role]]. */
function arrange(list, roles) {
  const cards = roles.map(([id, role]) => {
    const card = $(id).closest(".card");
    card.querySelector(".role").textContent = role;
    card.classList.toggle("unused", role === "Not in use");
    return card;
  });
  if (cards.some((card, i) => $(list).children[i] !== card)) $(list).append(...cards);
}

const NO_KEY = "No API key";
const flagKey = (provider) => setStatus(`${provider}Status`, `${PROVIDERS[provider].name} rejected this key.`, "bad");

async function fillModels(provider, suffix) {
  const id = provider + suffix, select = $(id), status = `${id}Status`, { name, models, needsKeyToList } = PROVIDERS[provider];
  const isLatest = startLookup(id);
  const { [id]: chosen, [`${provider}Key`]: key } = await loadSettings();
  if (!isLatest()) return;
  const option = (model) => new Option(model, model, false, model === chosen);
  select.replaceChildren(option(chosen));
  if (needsKeyToList && !key) return setStatus(status, `Add a ${name} key to see its other models.`);
  try {
    const groups = await models(suffix, key);
    if (!isLatest()) return;
    const listed = Object.values(groups).flat().includes(chosen);
    select.replaceChildren(...(listed ? [] : [option(chosen)]), ...Object.entries(groups).map(([label, ids]) => {
      const group = Object.assign(document.createElement("optgroup"), { label });
      group.append(...ids.map(option));
      return group;
    }));
    setStatus(status, listed ? "" : `${name} no longer lists this model. Pick another one.`, listed ? "" : "bad");
  } catch (e) {
    if (isLatest() && needsKeyToList && rejected(e)) flagKey(provider);
    if (isLatest()) setStatus(status, rejected(e) ? `${name} rejected the saved key, so its models can't be listed.`
      : `Couldn't load the model list from ${name}. Reload this page to try again.`, "bad");
  }
}

const DEFAULT_VOICES = { [DEFAULTS.fishVoice]: "Sarah", [DEFAULTS.elevenlabsVoice]: "Sarah" };
const voiceName = (id) => DEFAULT_VOICES[id] ? `${DEFAULT_VOICES[id]} (default)` : `Saved voice (${id})`;

async function fillVoices(service) {
  const id = `${service}Voice`, select = $(id), status = `${id}Status`, { name, voices, needsKeyForVoices } = PROVIDERS[service];
  const isLatest = startLookup(id), settings = await loadSettings(), chosen = settings[id];
  if (!isLatest()) return;
  select.replaceChildren(new Option(voiceName(chosen), chosen));
  if (needsKeyForVoices && !settings[`${service}Key`]) return setStatus(status, `Add a${/^[AEIOU]/.test(name) ? "n" : ""} ${name} key to see its voices.`);
  try {
    const found = await voices(settings), listed = found.some((v) => v.id === chosen);
    if (!isLatest()) return;
    select.replaceChildren(...(listed ? [] : [new Option(voiceName(chosen), chosen)]), ...found.map((v) => new Option(v.name, v.id)));
    select.value = chosen;
    setStatus(status, listed ? "" : `${name} no longer lists this voice. Pick another one.`, listed ? "" : "bad");
  } catch (e) {
    if (isLatest()) setStatus(status, rejected(e) ? `${name} rejected the saved key, so its voices can't be listed.`
      : `Couldn't load the voices from ${name}. Reload this page to try again.`, "bad");
  }
}

const count = (n) => n.toLocaleString();
const clock = (time, zone) => new Date(time).toLocaleString([],
  { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", hourCycle: "h12", timeZoneName: zone });
const resetTime = (time) => clock(time, "shortOffset"); // such as "27 Dec, 5:30 am GMT+5:30"

// Both providers' daily requests read the same way.
const requestsLeft = ({ remaining, limit }, resets, note = "") => ({ kind: remaining > 0 ? "" : "bad",
  text: `${count(remaining)} of ${count(limit)} daily requests left${note}. Resets ${resetTime(resets)}.` });

function groqLimits(suffix, limits) {
  if (!limits) return { lines: [{ text: `Limits show here after Groq's next ${suffix === "AudioModel" ? "transcription" : "summary"}.` }] };
  const { at, requests, tokensPerMinute, retrySeconds = 0 } = limits, lines = [], now = Date.now();
  const retry = at + retrySeconds * 1000, resets = at + (requests?.resetSeconds ?? 0) * 1000;
  if (retry > now) lines.push({ text: `Limit reached. Try again after ${resetTime(retry)}.`, kind: "bad" });
  if (requests) lines.push(resets > now ? requestsLeft(requests, resets)
    : { text: `Limit of ${count(requests.limit)} daily requests. Last reset ${resetTime(resets)}.` });
  if (tokensPerMinute) lines.push({ text: `${count(tokensPerMinute)} tokens per minute.` });
  if (requests && resets > now) lines.push({ text: `Last checked ${clock(at)}.` });
  const brief = requests && resets > now ? `${count(requests.remaining)} of ${count(requests.limit)} requests left` : "";
  return { lines, brief, link: !requests };
}

async function showGroqLimits() {
  const settings = await loadSettings();
  for (const suffix of PROVIDERS.groq.suffixes) {
    if (!settings.groqKey) {
      setLines(`groq${suffix}Limits`, [], NO_KEY);
      continue;
    }
    const id = LIMITS + settings[`groq${suffix}`];
    const { lines, brief, link } = groqLimits(suffix, (await chrome.storage.local.get(id))[id]);
    setLines(`groq${suffix}Limits`, lines, brief);
    if (link) $(`groq${suffix}Limits`).append(" ", Object.assign(document.createElement("a"),
      { href: "https://console.groq.com/settings/limits", target: "_blank", textContent: "See this model's limits on Groq" }));
  }
}

const dollars = (n) => n.toLocaleString("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 4 });

function openrouterLimits(model, { free_model_daily_requests: free, usage_daily, usage_monthly, limit, limit_remaining, limit_reset }) {
  if (/[:/]free$/.test(model)) {
    if (!free) return { text: "OpenRouter doesn't report a free request limit for this key." };
    return { ...requestsLeft(free, new Date().setUTCHours(24, 0, 0, 0), ", shared by all free models"),
      brief: `${count(free.remaining)} of ${count(free.limit)} free requests left` };
  }
  const brief = `${dollars(usage_daily)} spent today`, spent = `This key spent ${dollars(usage_daily)} today and ${dollars(usage_monthly)} this month.`;
  if (limit === null) return { text: spent, brief };
  return { brief, text: `${spent} ${dollars(limit_remaining)} left of its ${dollars(limit)} ${limit_reset ? `${limit_reset} ` : ""}cap.`,
    kind: limit_remaining > 0 ? "" : "bad" };
}

async function showOpenRouterLimits() {
  const isLatest = startLookup("openrouterLimits");
  const { openrouterKey: key } = await loadSettings(), { suffixes } = PROVIDERS.openrouter;
  const show = (suffix, lines, brief) => setLines(`openrouter${suffix}Limits`, lines, brief);
  if (!isLatest()) return;
  if (!key) return suffixes.forEach((suffix) => show(suffix, [], NO_KEY));
  let found;
  try {
    const { data } = await getJson(PROVIDERS.openrouter.testUrl, key);
    const settings = await loadSettings();
    const use = await speechUse("openrouter");
    found = suffixes.map((suffix) => {
      const line = openrouterLimits(settings[`openrouter${suffix}`], data);
      return { brief: line.brief, lines: suffix === SPEECH_MODEL ? [use.refusal, line, use.today] : [line] };
    });
  } catch (e) {
    const text = rejected(e) ? "OpenRouter rejected the saved key, so your usage can't be shown."
      : "Couldn't load your usage from OpenRouter. Reload this page to try again.";
    found = suffixes.map(() => ({ lines: [{ text, kind: "bad" }] }));
    if (isLatest() && rejected(e)) flagKey("openrouter");
  }
  if (!isLatest()) return;
  suffixes.forEach((suffix, i) => show(suffix, found[i].lines, found[i].brief));
}

/** What this browser recorded about a speech service: its refusals and what it made today. */
async function speechUse(service) {
  const id = SPEECH_USE + service, saved = (await chrome.storage.local.get(id))[id];
  const isToday = saved?.day === new Date().toDateString(), { requests, characters } = isToday ? saved : { requests: 0, characters: 0 };
  const { refusedAt = 0, retrySeconds = 0 } = saved ?? {}, retry = refusedAt + retrySeconds * 1000;
  const recordings = `${count(requests)} ${requests === 1 ? "recording" : "recordings"}`;
  return {
    brief: `${recordings} today`,
    refusal: retry > Date.now() ? { text: `Limit reached. Try again after ${resetTime(retry)}.`, kind: "bad" }
      : new Date(refusedAt).toDateString() !== new Date().toDateString() ? { text: "" } : { text: `Last refused for its limit ${clock(refusedAt)}.` },
    today: { text: `${recordings} and ${count(characters)} characters today in this browser.` },
  };
}

async function showFishLimits() {
  const { fishKey } = await loadSettings(), { refusal, today, brief } = await speechUse("fish");
  if (!fishKey) return setLines("fishSpeechModelLimits", [], NO_KEY);
  setLines("fishSpeechModelLimits", [refusal, today, { text: "Fish Audio doesn't publish a limit or a reset time for its free model." }], brief);
}

async function showPhononUse() {
  const { today } = await speechUse("phonon");
  setLines("phononSpeechModelLimits", [{ text: "No limit, since it runs on this PC." }, today], "No limit");
}

async function showElevenLabsLimits() {
  const isLatest = startLookup("elevenlabsLimits"), { elevenlabsKey: key } = await loadSettings();
  const show = (lines, brief) => setLines("elevenlabsSpeechModelLimits", lines, brief);
  if (!isLatest()) return;
  if (!key) return show([], NO_KEY);
  let credits;
  try {
    const account = await getJson(PROVIDERS.elevenlabs.testUrl, key, PROVIDERS.elevenlabs.headers);
    const { character_count: used, character_limit: limit, next_character_count_reset_unix: resets } = account, left = Math.max(limit - used, 0);
    credits = { brief: `${count(left)} of ${count(limit)} credits left`, text: `${count(left)} of ${count(limit)} credits left, and each character uses one.${resets ? ` Resets ${resetTime(resets * 1000)}.` : ""}`, kind: left > 0 ? "" : "bad" };
  } catch (e) {
    if (isLatest() && rejected(e)) flagKey("elevenlabs");
    credits = { kind: "bad", text: e.lacksPermission ? NO_USER_ACCESS : rejected(e) ? "ElevenLabs rejected the saved key, so your usage can't be shown."
      : "Couldn't load your usage from ElevenLabs. Reload this page to try again." };
  }
  const { refusal, today } = await speechUse("elevenlabs");
  if (isLatest()) show([refusal, credits, today], credits.brief);
}

/** Who reads summaries aloud. Only the primary does, unless it fails. */
async function showListen() {
  const settings = await loadSettings(), { listenPrimary: first, listenFallback: second } = settings;
  $("listenPrimary").value = first;
  $("listenFallback").value = second;
  for (const option of $("listenFallback").options) option.disabled = option.value === first;
  const roles = { [first]: "Primary", ...(second !== "none" && { [second]: "Fallback" }) };
  const others = Object.keys(SPEECH).filter((service) => !roles[service]);
  arrange("listenCards", [...Object.keys(roles), ...others].map((service) => [`${service}SpeechModel`, roles[service] ?? "Not in use"]));
  const choices = speechChoices(settings), missing = choices.filter((choice) => !canSpeak(choice)).map(({ service }) => SPEECH[service]);
  const plan = `${SPEECH[first]} reads your summaries. ${second === "none" ? "There is no fallback."
    : `If it fails or hits a limit, ${SPEECH[second]} reads the whole summary instead.`}`;
  const advice = !missing.length ? { text: "" }
    : missing.length === choices.length ? { text: `To listen, add a key above for ${missing.join(" or ")}, or choose Phonon, which needs none.` }
    : { text: `${missing[0]} has no key. Add one above.`, kind: "bad" };
  setLines("listenStatus", [{ text: plan }, advice]);
}

async function pickPrimary() {
  const { listenPrimary: before, listenFallback } = await loadSettings(), listenPrimary = $("listenPrimary").value;
  await saveSettings({ listenPrimary, listenFallback: listenFallback === listenPrimary ? before : listenFallback });
}

async function showFallback(job) {
  const settings = await loadSettings(), first = $(`${job}Primary`).value, second = first === "groq" ? "openrouter" : "groq";
  const [main, other] = [first, second].map((p) => PROVIDERS[p].name);
  arrange(`${job}Cards`, [[first + JOBS[job], "Primary"], [second + JOBS[job], "Fallback"]]);
  const hasMain = Boolean(settings[`${first}Key`]), hasOther = Boolean(settings[`${second}Key`]);
  const text = hasMain && hasOther ? `If it fails or hits a limit, ${other} is used instead.`
    : hasMain ? `No fallback yet. Add your ${other} key above to have one.`
    : hasOther ? `${main} has no key, so ${other} does this job.`
    : "Add a Groq or OpenRouter key above to start. One is enough.";
  setStatus(`${job}Fallback`, text);
  $("start").hidden = hasMain || hasOther;
}

async function testKey(provider) {
  const { name, testUrl, headers } = PROVIDERS[provider], status = `${provider}Status`;
  setStatus(status, "Checking…");
  try {
    await getJson(testUrl, (await loadSettings())[`${provider}Key`], headers).catch((e) => {
      if (provider !== "fish" || !e.lacksPermission) throw e;
    });
    setStatus(status, `${name} accepted this key.`, "good");
  } catch (e) {
    setStatus(status, e.lacksPermission ? NO_USER_ACCESS : rejected(e) ? `${name} rejected this key.` : `Couldn't check with ${name}. ${e.message}`, "bad");
  }
}

function mask(key) {
  if (key.length < 16) return "••••••••";
  return `${key.match(/^(gsk_|sk-or-v1-|sk-fish-|sk_)/)?.[0] ?? ""}••••••••${key.slice(-4)}`;
}

// A saved key is only ever shown masked. To change it, delete it and paste the new one.
function showKey(provider, key) {
  const field = document.querySelector(`.key[data-provider=${provider}]`);
  field.querySelector(".add").hidden = Boolean(key);
  field.querySelector(".saved").hidden = !key;
  field.querySelector(".masked").textContent = key ? mask(key) : "";
  $(`${provider}Key`).value = "";
  field.dataset.brief = key ? mask(key) : NO_KEY;
  showRow(field);
}

async function setKey(provider, key) {
  await saveSettings({ [`${provider}Key`]: key });
  if (provider === "groq" && !key) await clearLimits();
  showKey(provider, key);
  const { needsKeyToList, needsKeyForVoices, suffixes } = PROVIDERS[provider];
  if (needsKeyToList) suffixes.forEach((suffix) => fillModels(provider, suffix));
  if (needsKeyForVoices) fillVoices(provider);
  Object.keys(JOBS).forEach(showFallback);
}

for (const field of document.querySelectorAll("select, .card input")) {
  const name = field.id.replace(/Key$/, "");
  const lines = [`${name}Status`, `${name}Limits`, `${name.replace("Primary", "Fallback")}`].filter((id) => $(id)?.matches(".status"));
  field.setAttribute("aria-describedby", (lines.length ? lines : ["listenStatus"]).join(" "));
}
const settings = await loadSettings();
for (const provider of ["groq", "openrouter"]) {
  document.querySelector(`.key[data-provider=${provider}]`).open = !settings.groqKey && !settings.openrouterKey;
}
for (const [provider, { name }] of Object.entries(PROVIDERS)) {
  const field = document.querySelector(`.key[data-provider=${provider}]`);
  if (!field) continue;
  showKey(provider, settings[`${provider}Key`]);
  field.querySelector(".add").addEventListener("submit", async (event) => {
    event.preventDefault();
    const key = $(`${provider}Key`).value.trim();
    if (!key) return setStatus(`${provider}Status`, "Paste a key first.", "bad");
    await setKey(provider, key);
    field.querySelector(".test").focus();
    testKey(provider);
  });
  field.querySelector(".test").addEventListener("click", () => testKey(provider));
  field.querySelector(".delete").addEventListener("click", async () => {
    if (!confirm(`Delete the ${name} key from this extension? It stays active in your ${name} account.`)) return;
    await setKey(provider, "");
    $(`${provider}Key`).focus();
    setStatus(`${provider}Status`, "Key deleted.");
  });
}
for (const job of Object.keys(JOBS)) {
  $(`${job}Primary`).value = settings[`${job}Primary`];
  $(`${job}Primary`).addEventListener("change", () => showFallback(job));
  showFallback(job);
}
showListen();
$("listenPrimary").addEventListener("change", pickPrimary);
for (const select of document.querySelectorAll("select:not(#listenPrimary)")) {
  select.addEventListener("change", () => {
    showRow(select);
    saveSettings({ [select.id]: select.value });
  });
}
showGroqLimits();
showOpenRouterLimits();
showFishLimits();
showElevenLabsLimits();
showPhononUse();
chrome.storage.onChanged.addListener((changes) => {
  const changed = Object.entries(changes), jobEnded = changed.some(([key, { newValue }]) =>
    key.startsWith("job:") && ["done", "error"].includes(newValue?.status));
  const about = (service) => changed.some(([key]) => key.startsWith(service) || key === SPEECH_USE + service);
  if (about("groq")) showGroqLimits();
  if (jobEnded || about("openrouter")) showOpenRouterLimits();
  if (about("fish")) showFishLimits();
  if (about("elevenlabs")) showElevenLabsLimits();
  if (about("phonon")) showPhononUse();
  if (changed.some(([key]) => /^listen(Primary|Fallback)$|^(fish|elevenlabs|openrouter)Key$/.test(key))) showListen();
  if (changed.some(([key]) => key === "openrouterSpeechModel")) fillVoices("openrouter");
});
await Promise.all([
  ...Object.entries(PROVIDERS).flatMap(([provider, { suffixes }]) => suffixes.map((suffix) => fillModels(provider, suffix))),
  ...Object.keys(SPEECH).map(fillVoices),
]);
