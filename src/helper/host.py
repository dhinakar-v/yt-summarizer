# /// script
# requires-python = ">=3.11"
# dependencies = ["yt-dlp[default]", "requests", "ptts>=0.10.2,<0.11"]
# ///
"""
Brave starts this for one job over native messaging; it exits when the job ends.

In:  {type: "summarize", url, language, source: "audio" | "captions", transcript?, settings}
     or {type: "load", id}  or  {type: "page", id}
     or {type: "speak", id, texts, speech: [{service: "fish" | "elevenlabs" | "openrouter" | "phonon", model, voice, key?}, ...]}
     settings: {audioPrimary, summaryPrimary: "groq" | "openrouter", and Key, AudioModel, Model for each provider}
Out: {type: "progress", step, source?} and {type: "limits", model, requests?: {limit, remaining, resetSeconds},
     tokensPerMinute?, retrySeconds?} for each Groq reply, then {type: "done", video, summary, source, transcriber, model, notes} or {type: "error", code, message, video?}
     "load" answers the saved {type: "done", request, ...} or {type: "none"}.
     "page" answers {type: "page", data, last}, where data is a slice of the saved page's HTML.
     "speak" makes one recording per text with the first service in `speech`, or all of them with the next if it fails.
     It reuses saved ones, and sends {type: "speech", service, ready, total} as they get ready and
     {type: "used", service, characters} for each new one or {type: "refused", service, retrySeconds} at a limit, then {type: "audio", part, mime, data, last}, where data is
     a slice of base64, and {type: "spoken", service, notes}.
"""

import base64
import functools
import hashlib
import html
import io
import json
import math
import os
import re
import shutil
import struct
import sys
import tempfile
import threading
import uuid
import wave
from concurrent.futures import ThreadPoolExecutor, as_completed
from http import HTTPStatus
from pathlib import Path

MAX_AUDIO_SECONDS = 30 * 60  # for every provider
MAX_UPLOAD_BYTES = 25_000_000
KEEP_VIDEOS = 50
LONG_SEGMENT_SECONDS = 60  # a transcription segment over this is split up
SHORT_SEGMENT_SECONDS = 10  # length of the pieces it is split into
SHORT_VIDEO_MINUTES = 5  # videos under this get fewer takeaways
OUT = Path(tempfile.gettempdir()) / "yt-summarize"
LANGUAGES = {
    "English": "en",
    "Hindi": "hi",
    "Tamil": "ta",
    "Telugu": "te",
    "Kannada": "kn",
    "Malayalam": "ml",
    "Bengali": "bn",
    "Marathi": "mr",
    "Gujarati": "gu",
    "Punjabi": "pa",
}
PROVIDERS = {
    "groq": {"name": "Groq", "url": "https://api.groq.com/openai/v1"},
    "openrouter": {"name": "OpenRouter", "url": "https://openrouter.ai/api/v1"},
}
SPEECH = {"fish": "Fish Audio", "elevenlabs": "ElevenLabs", "openrouter": "OpenRouter", "phonon": "Phonon"}
SPEECH_AT_ONCE = 2  # ElevenLabs allows two requests at a time on its free plan
# Phonon runs on this PC. Fixed versions, so that it works offline once downloaded and never changes by itself.
PHONON_MODELS = {"phonon-31m-en": "a924866d9e6e2ad91fc3c797d3ef28587f021026"}
PHONON_VOICES = "hf://gradium/phonon-voices@6eb682034a8b7ddf8b0cc14664975b93f1bcb403"
MIME = {".mp3": "audio/mpeg", ".wav": "audio/wav"}
SLICE = 150_000  # characters per message, since the browser accepts 1 MB and JSON can take six bytes for each
RULES = Path(__file__).with_name("summary_rules.md")


def strict_object(**properties):
    return {"type": "object", "properties": properties, "required": list(properties), "additionalProperties": False}


TEXT, TIME = {"type": "string"}, {"type": ["integer", "null"]}
SUMMARY_SCHEMA = strict_object(
    tldr=TEXT,
    takeaways={"type": "array", "items": strict_object(text=TEXT, t=TIME)},
    sections={"type": "array", "items": strict_object(title=TEXT, t=TIME, points={"type": "array", "items": TEXT})},
)
JSON_SHAPE = """
Reply with only this JSON object:
{"tldr": "...", "takeaways": [{"text": "...", "t": 12}], "sections": [{"title": "...", "t": 0, "points": ["..."]}]}"""


class JobError(Exception):
    def __init__(self, code, message, video=None):
        super().__init__(message)
        self.code, self.video = code, video


class ProviderError(JobError):
    """One provider couldn't do the job, so the other one may."""

    retry = 0  # seconds until its limit allows another try, when it says


def video_id(url):
    m = re.match(
        r"https?://(?:www\.|m\.|music\.)?(?:youtube\.com/(?:watch\?(?:[^#]*&)?v=|shorts/|live/|embed/)|youtu\.be/)"
        r"([\w-]{11})(?![\w-])",
        url,
    )
    if not m:
        raise JobError("bad_url", "This isn't a YouTube video page.")
    return m[1]


def parse_transcript(text):
    """Accept plain text, SRT, VTT, or text copied from YouTube's transcript panel."""
    stamp = re.compile(r"\[?(?:(\d+):)?(\d{1,2}):(\d{2})(?:[.,]\d+)?\]?(?:\s*-->.*)?(?:\s+|$)(.*)")
    lines = [line.strip() for line in text.splitlines()]
    segments, now = [], None
    for i, line in enumerate(lines):
        text = line
        is_cue_number = line.isdigit() and i + 1 < len(lines) and "-->" in lines[i + 1]
        if not line or line == "WEBVTT" or is_cue_number:
            continue
        if m := stamp.fullmatch(line):
            now = int(m[1] or 0) * 3600 + int(m[2]) * 60 + int(m[3])
            text = m[4]
        if text:
            segments.append({"t": now, "text": text})
    if not segments:
        raise JobError("empty", "That transcript is empty.")
    return segments


def ydl(**options):
    import yt_dlp  # noqa: PLC0415 - slow to load, and opening a saved summary doesn't need it

    node = shutil.which("node")
    return yt_dlp.YoutubeDL(
        {
            "quiet": True,
            "no_warnings": True,
            "noprogress": True,
            "noplaylist": True,
            "socket_timeout": 15,
            "js_runtimes": {"node": {"path": node}} if node else {"deno": {}},
            **options,
        },
    )


def fetch_video(vid):
    from yt_dlp.utils import DownloadError  # noqa: PLC0415 - see ydl

    try:
        with ydl() as y:
            info = y.extract_info(f"https://www.youtube.com/watch?v={vid}", download=False)
    except DownloadError as e:
        raise JobError("youtube", f"Couldn't read this video. {clean(e)}") from e
    if info.get("is_live") or not info.get("duration"):
        raise JobError("live", "Live and upcoming videos can't be summarized yet.")
    video = {
        "id": vid,
        "title": info["title"],
        "channel": info.get("channel") or info.get("uploader") or "",
        "duration": int(info["duration"]),
    }
    return video, caption_url(info)


def caption_url(info):
    """Pick captions in the spoken language, preferring ones a person wrote."""
    manual = {k: v for k, v in (info.get("subtitles") or {}).items() if k != "live_chat"}
    auto = info.get("automatic_captions") or {}
    spoken = info.get("language") or next((k[:-5] for k in auto if k.endswith("-orig")), "en")
    base = spoken.split("-")[0]
    same_language = [k for k in manual if k.split("-")[0] == base]
    tracks = (
        [manual[k] for k in same_language]
        + [auto[k] for k in (f"{spoken}-orig", spoken, base) if k in auto]
        + list(manual.values())
    )
    return next((f["url"] for track in tracks for f in track if f.get("ext") == "json3"), None)


def fetch_captions(url):
    """Return caption segments, or [] when the video has none or YouTube won't serve them."""
    if not url:
        return []
    try:
        with ydl() as y:
            events = json.loads(y.urlopen(url).read()).get("events", [])
    # yt-dlp raises many network error types, and the caller offers the paste box instead.
    except Exception as e:  # noqa: BLE001
        print(f"captions failed: {e}", file=sys.stderr)
        return []
    lines = [
        (e.get("tStartMs", 0) // 1000, " ".join("".join(s.get("utf8", "") for s in e.get("segs", [])).split()))
        for e in events
    ]
    return [{"t": t, "text": text} for t, text in lines if text]


def clean(error):
    return re.sub(r"\x1b\[[\d;]*m|^ERROR: ", "", str(error)).split("\n")[0][:300]


def check_key(name, key):
    key = (key or "").strip()
    if not key:
        raise ProviderError("no_key", f"{name} has no API key in settings.")
    if not re.fullmatch(r"[!-~]+", key):
        raise ProviderError("bad_key", f"The {name} API key in settings has characters that don't belong in a key.")
    return key


def refusal(name, status, error, headers):
    """The error to raise for a provider's error reply, with a message the user can act on."""
    metadata = error.get("metadata") or {}
    if status == HTTPStatus.UNAUTHORIZED:
        return ProviderError("bad_key", f"{name} rejected the API key in settings.")
    if status == HTTPStatus.PAYMENT_REQUIRED:
        return ProviderError("credit", f"Your {name} credit is too low for this model.")
    if status == HTTPStatus.REQUEST_ENTITY_TOO_LARGE:
        return ProviderError("too_long", f"This is too long for your {name} limit.")
    if status == HTTPStatus.TOO_MANY_REQUESTS and metadata.get("limit_source") == "upstream_provider_shared_pool":
        return ProviderError("busy", f"The chosen {name} model is overloaded right now.")
    if status == HTTPStatus.TOO_MANY_REQUESTS:
        wait = headers.get("retry-after", "")
        retry = int(wait) if wait.isdigit() else 0
        limited = ProviderError(
            "rate_limit",
            f"{name}'s limit is used up" + (f" for about {-(-retry // 60)} min." if retry else "."),
        )
        limited.retry = retry
        return limited
    detail = str(metadata.get("raw") or error.get("message"))[:200]
    return ProviderError(
        "bad_request" if status == HTTPStatus.BAD_REQUEST else "provider",
        f"{name} returned an error ({status}). {detail}",
    )


def first_success(options, attempt):
    """Try each option in turn. Returns (its result or None when all failed, the failures before it)."""
    failures = []
    for option in options:
        try:
            return attempt(option), failures
        except ProviderError as e:
            failures.append(e)
    return None, failures


def with_fallback(primary, attempt):
    """Try the primary provider, then the other one. Returns (attempt's result, notes on what failed)."""
    result, failures = first_success(sorted(PROVIDERS, key=lambda p: p != primary), attempt)
    if result is not None:
        return result, [str(e) for e in failures]
    codes = {e.code for e in failures}
    if codes == {"no_key"}:
        raise JobError("no_key", "Add a Groq or OpenRouter API key in settings.")
    raise ProviderError("bad_key" if codes & {"no_key", "bad_key"} else "providers", " ".join(map(str, failures)))


def whole(text):
    return int(text) if text and text.isdecimal() else None


def seconds(duration):
    """Read a Groq reset time such as "2m59.56s", rounded up."""
    m = re.fullmatch(r"(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?(?:(\d+(?:\.\d+)?)ms)?", duration or "")
    if not m or not m[0]:
        return None
    return math.ceil(sum(float(n or 0) * unit for n, unit in zip(m.groups(), (86400, 3600, 60, 1, 0.001), strict=True)))


def read_limits(headers):
    """Groq reports requests per day and tokens per minute, and only in reply headers. Leaves out what it can't read."""
    requests = {
        "limit": whole(headers.get("x-ratelimit-limit-requests")),
        "remaining": whole(headers.get("x-ratelimit-remaining-requests")),
        "resetSeconds": seconds(headers.get("x-ratelimit-reset-requests")),
    }
    limits = {
        "requests": None if None in requests.values() else requests,
        "tokensPerMinute": whole(headers.get("x-ratelimit-limit-tokens")),
        "retrySeconds": whole(headers.get("retry-after")),
    }
    return {name: value for name, value in limits.items() if value is not None}


def post(provider, path, settings, send, **request):
    """Call a provider, turning each failure into a message the user can act on."""
    import requests  # noqa: PLC0415 - slow to load, see ydl

    name = PROVIDERS[provider]["name"]
    key = check_key(name, settings.get(f"{provider}Key"))
    try:
        r = requests.post(
            PROVIDERS[provider]["url"] + path,
            headers={"Authorization": f"Bearer {key}"},
            timeout=(15, 180),
            **request,
        )
        body = r.json()
    except requests.JSONDecodeError:
        body = {}
    except requests.RequestException as e:
        raise ProviderError("network", f"{name} didn't reply.") from e
    # A reply without limits is still reported, so settings can tell "never used" from "Groq doesn't say".
    if provider == "groq" and ((limits := read_limits(r.headers)) or r.ok):
        send({"type": "limits", "model": (request.get("json") or request["data"])["model"], **limits})
    error = body.get("error")
    if r.ok and body and not error:
        return body
    # OpenRouter can report an upstream failure inside a 200 reply.
    error = error if isinstance(error, dict) else {"message": error or r.reason}
    raise refusal(name, error.get("code") if r.ok else r.status_code, error, r.headers)


def download_audio(video, folder):
    from yt_dlp.utils import DownloadError  # noqa: PLC0415 - see ydl

    try:
        with ydl(format="ba[abr<=80]/ba", outtmpl=str(Path(folder) / "audio.%(ext)s")) as y:
            y.extract_info(f"https://www.youtube.com/watch?v={video['id']}")
    except DownloadError as e:
        raise JobError("youtube", f"Couldn't download the audio. {clean(e)}") from e
    audio = next(Path(folder).glob("audio.*"))
    if audio.stat().st_size > MAX_UPLOAD_BYTES:
        raise JobError("too_big", "The audio file is over the 25 MB upload limit.")
    return audio


def transcribe(provider, settings, audio, send):
    """Returns (segments, transcriber label)."""
    model = settings[f"{provider}AudioModel"]

    def ask(**options):
        with audio.open("rb") as f:
            return post(
                provider,
                "/audio/transcriptions",
                settings,
                send,
                files={"file": (audio.name, f)},
                data={"model": model, **options},
            )

    try:
        body = ask(**{"response_format": "verbose_json", "timestamp_granularities[]": ["segment", "word"]})
    except ProviderError as e:
        if e.code != "bad_request":
            raise
        body = ask(response_format="json")  # some OpenRouter models only return plain text
    segments = read_transcription(body)
    if not segments:
        raise ProviderError("empty", f"{PROVIDERS[provider]['name']} found no speech in this video.")
    return segments, f"{model} on {PROVIDERS[provider]['name']}"


def read_transcription(body):
    """Some models return one huge segment, so rebuild short ones from the word times when needed."""
    segments, words = body.get("segments") or [], body.get("words") or []
    if words and any(s["end"] - s["start"] > LONG_SEGMENT_SECONDS for s in segments):
        segments = []
        for w in words:
            if segments and w["start"] - segments[-1]["start"] < SHORT_SEGMENT_SECONDS:
                segments[-1]["text"] += " " + w["word"].strip()
            else:
                segments.append({"start": w["start"], "text": w["word"].strip()})
    if not segments:
        segments = [{"start": None, "text": body.get("text") or ""}]
    cleaned = [(s["start"], re.sub(r"<\|[^|]*\|>", "", s["text"]).strip()) for s in segments]
    return [{"t": None if start is None else int(start), "text": text} for start, text in cleaned if text]


def parse_summary(text, duration):
    """Check a model's reply against the summary shape. Models without strict JSON support can get it wrong."""
    try:
        data = json.loads(text[text.index("{") : text.rindex("}") + 1])

        def time(t):
            return int(t) if isinstance(t, (int, float)) and 0 <= t <= duration else None

        summary = {
            "tldr": str(data["tldr"]).strip(),
            "takeaways": [{"text": str(x["text"]), "t": time(x.get("t"))} for x in data["takeaways"]],
            "sections": [
                {"title": str(x["title"]), "t": time(x.get("t")), "points": [str(p) for p in x["points"]]}
                for x in data["sections"]
            ],
        }
    except (ValueError, KeyError, TypeError, AttributeError):
        summary = {}
    if not all(summary.get(part) for part in ("tldr", "takeaways", "sections")):
        raise ProviderError("bad_summary", "The model's reply wasn't a usable summary.")
    return summary


def summary_messages(video, segments, language):
    minutes = video["duration"] / 60
    rules = RULES.read_text("utf-8")
    for name, value in {
        "language": language,
        "takeaways": "5 to 7" if minutes >= SHORT_VIDEO_MINUTES else "2 to 4",
        "sections": str(min(12, max(1, round(minutes / 3)))),
    }.items():
        rules = rules.replace("{" + name + "}", value)
    lines = [b["text"] if b["t"] is None else f"[{b['t']}] {b['text']}" for b in paragraphs(segments, span=15)]
    return [
        {"role": "system", "content": rules + JSON_SHAPE},
        {"role": "user", "content": f"Title: {video['title']}\nChannel: {video['channel']}\n\n" + "\n".join(lines)},
    ]


def write_summary(provider, settings, video, messages, send):
    """Returns (summary, model label)."""
    request = {"model": settings[f"{provider}Model"], "messages": messages, "temperature": 0.3}
    if provider == "groq" and request["model"].startswith("openai/gpt-oss"):
        request["reasoning_effort"] = "low"  # reasoning counts against Groq's small per-minute token limit
    strict = {"type": "json_schema", "json_schema": {"name": "summary", "strict": True, "schema": SUMMARY_SCHEMA}}
    try:
        body = post(provider, "/chat/completions", settings, send, json={**request, "response_format": strict})
    except ProviderError as e:
        if e.code != "bad_request":
            raise
        body = post(
            provider,
            "/chat/completions",
            settings,
            send,
            json={**request, "response_format": {"type": "json_object"}},
        )
    summary = parse_summary(body["choices"][0]["message"].get("content") or "", video["duration"])
    # openrouter/free picks a model itself, so report the one that answered.
    return summary, f"{body.get('model') or request['model']} on {PROVIDERS[provider]['name']}"


def clock(t):
    h, m, s = t // 3600, t // 60 % 60, t % 60
    return f"{h}:{m:02}:{s:02}" if h else f"{m}:{s:02}"


def paragraphs(segments, span=30):
    """Join short speech segments into blocks of about `span` seconds."""
    blocks = []
    for s in segments:
        if blocks and s["t"] is not None and blocks[-1]["t"] is not None and s["t"] - blocks[-1]["t"] < span:
            blocks[-1]["text"] += " " + s["text"]
        else:
            blocks.append(dict(s))
    return blocks


# One value per part of the page.
def render(video, segments, summary, language, source, transcriber, model):  # noqa: PLR0913, PLR0917
    e = html.escape
    origin = {"audio": f"the audio by {transcriber}", "captions": "YouTube captions", "pasted": "a pasted transcript"}[
        source
    ]
    watch = f"https://www.youtube.com/watch?v={video['id']}"

    def at(t):
        return "" if t is None else f'<a class="t" href="{watch}&amp;t={t}s">{clock(t)}</a> '

    takeaways = "".join(f"<li>{at(x['t'])}{e(x['text'])}</li>" for x in summary["takeaways"])
    sections = "".join(
        f"<section><h3>{at(x['t'])}{e(x['title'])}</h3><ul>{''.join(f'<li>{e(p)}</li>' for p in x['points'])}</ul></section>"
        for x in summary["sections"]
    )
    transcript = "".join(f"<p>{at(b['t'])}{e(b['text'])}</p>" for b in paragraphs(segments))
    return f"""<!doctype html>
<html lang="{LANGUAGES[language]}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>Summary: {e(video['title'])}</title><style>
:root{{color-scheme:light dark;--bg:#fff;--ink:#16181d;--mut:#5d6470;--line:#d9dce2;--acc:#0b6b5d}}
@media(prefers-color-scheme:dark){{:root{{--bg:#121417;--ink:#eceef1;--mut:#a0a7b2;--line:#343941;--acc:#5cc9b4}}}}
body{{margin:0;background:var(--bg);color:var(--ink);font:17px/1.65 "Segoe UI","Nirmala UI",system-ui,sans-serif;overflow-wrap:anywhere}}
main{{max-width:720px;margin:0 auto;padding:40px 20px 80px}}
header{{display:flex;gap:20px;align-items:center;flex-wrap:wrap}}header img{{width:200px;border-radius:8px;display:block}}
header div{{flex:1 1 300px}}h1{{font-size:26px;line-height:1.3;margin:0 0 6px}}h2{{font-size:20px;margin:40px 0 8px}}h3{{font-size:17px;margin:24px 0 4px}}
a{{color:var(--acc)}}.meta{{color:var(--mut);margin:0}}details+.meta{{margin-top:24px;font-size:.85em}}.tldr{{font-size:20px;margin:28px 0}}
ul{{margin:0;padding-left:22px}}li{{margin:6px 0}}.t{{font-size:.85em;font-weight:400;font-variant-numeric:tabular-nums}}
details{{margin-top:40px;border-top:1px solid var(--line);padding-top:16px}}summary{{cursor:pointer;font-weight:600}}</style></head><body><main>
<header><a href="{watch}"><img src="https://i.ytimg.com/vi/{video['id']}/mqdefault.jpg" alt="Watch on YouTube"></a>
<div><h1><a href="{watch}">{e(video['title'])}</a></h1><p class="meta">{e(video['channel'])}, {clock(video['duration'])}</p></div></header>
<p class="tldr">{e(summary['tldr'])}</p>
<h2>Key takeaways</h2><ul>{takeaways}</ul>
<h2>Sections</h2>{sections}
<details><summary>Full transcript</summary><div lang="">{transcript}</div></details>
<p class="meta">Summary by {e(model)}, from {e(origin)}.</p>
</main></body></html>"""


def transcribe_audio(video, settings, send):
    """Returns ((segments, transcriber), notes)."""
    if not any((settings.get(f"{p}Key") or "").strip() for p in PROVIDERS):
        raise JobError("no_key", "Add a Groq or OpenRouter API key in settings.")  # before a pointless download
    with tempfile.TemporaryDirectory() as folder:
        audio = download_audio(video, folder)
        send({"type": "progress", "step": 1, "source": "audio"})
        return with_fallback(settings["audioPrimary"], lambda p: transcribe(p, settings, audio, send))


def get_transcript(video, captions, wanted, settings, send):
    """
    Audio falls back to captions. Captions never fall back on their own.

    Returns (segments, source, transcriber, notes).
    """
    reason = ""
    if wanted == "audio":
        if video["duration"] > MAX_AUDIO_SECONDS:
            reason = "This video is over the 30 minute audio limit."
        else:
            try:
                (segments, transcriber), notes = transcribe_audio(video, settings, send)
            except JobError as e:
                if not isinstance(e, ProviderError) and e.code != "too_big":
                    raise
                reason = str(e)
            else:
                return segments, "audio", transcriber, notes
    send({"type": "progress", "step": 1, "source": "captions"})
    if segments := fetch_captions(captions):
        return segments, "captions", "", [reason] if reason else []
    raise JobError("no_captions", f"{reason} YouTube captions aren't available for this video.".strip(), video)


def run_job(request, send):
    vid, language, settings = video_id(request["url"]), request["language"], request["settings"]
    if language not in LANGUAGES:
        raise JobError("bad_language", f"Unsupported language: {language}")
    OUT.mkdir(exist_ok=True)
    cache = OUT / f"{vid}.json"  # Audio transcripts are kept, so a rerun doesn't spend the provider's limit again.
    saved = json.loads(cache.read_text("utf-8")) if cache.exists() else {}
    reusable = saved.get("transcriber") in {
        f"{settings[f'{p}AudioModel']} on {PROVIDERS[p]['name']}" for p in PROVIDERS
    }
    pasted = (request.get("transcript") or "").strip()

    send({"type": "progress", "step": 0, "source": "pasted" if pasted else request["source"]})
    transcriber, notes = "", []
    if not pasted and request["source"] == "audio" and reusable:
        video, segments, source, transcriber = saved["video"], saved["segments"], "audio", saved["transcriber"]
    else:
        video, captions = fetch_video(vid)
        if pasted:
            segments, source = parse_transcript(pasted), "pasted"
        else:
            segments, source, transcriber, notes = get_transcript(video, captions, request["source"], settings, send)
        if source == "audio":
            cache.write_text(
                json.dumps({"transcriber": transcriber, "video": video, "segments": segments}, ensure_ascii=False),
                "utf-8",
            )
    send({"type": "progress", "step": 2, "source": source})
    messages = summary_messages(video, segments, language)
    (summary, model), more = with_fallback(
        settings["summaryPrimary"],
        lambda p: write_summary(p, settings, video, messages, send),
    )
    (OUT / f"{vid}.html").write_text(render(video, segments, summary, language, source, transcriber, model), "utf-8")
    result = {
        "type": "done",
        "video": video,
        "summary": summary,
        "source": source,
        "transcriber": transcriber,
        "model": model,
        "notes": list(dict.fromkeys(notes + more)),
    }
    save_result(vid, {**result, "request": {k: request[k] for k in ("url", "language", "source")}})
    send(result)


def save_result(vid, result):
    """Keep finished summaries in the temp folder, and drop every file of all but the newest videos."""
    shutil.rmtree(audio_folder(vid), ignore_errors=True)  # it reads the summary this one replaces
    (OUT / f"{vid}.summary.json").write_text(json.dumps(result, ensure_ascii=False), "utf-8")
    newest = {}
    for file in OUT.iterdir():
        if m := re.fullmatch(r"([\w-]{11})\.(?:html|json|summary\.json)", file.name):
            newest[m[1]] = max(newest.get(m[1], 0), file.stat().st_mtime)
    for old in sorted(newest, key=newest.get, reverse=True)[KEEP_VIDEOS:]:
        for suffix in ("html", "json", "summary.json"):
            (OUT / f"{old}.{suffix}").unlink(missing_ok=True)
        shutil.rmtree(audio_folder(old), ignore_errors=True)


def load_result(vid):
    try:
        return json.loads((OUT / f"{vid}.summary.json").read_text("utf-8"))
    except (OSError, ValueError):
        return {"type": "none"}


def saved_page(vid):
    page = OUT / f"{vid}.html"
    if not re.fullmatch(r"[\w-]{11}", vid) or not page.exists():
        raise JobError("no_page", "The page is no longer in the temp folder. Summarize the video again.")
    return page


def send_sliced(send, message, data):
    for start in range(0, len(data), SLICE):
        send({**message, "data": data[start : start + SLICE], "last": start + SLICE >= len(data)})


def audio_folder(vid):
    return OUT / f"{vid}.audio"


def speech_request(speech, key, text):
    """Returns (url, headers, body) for one recording."""
    model, voice = speech["model"], speech["voice"]
    if speech["service"] == "fish":
        return (
            "https://api.fish.audio/v1/tts",
            {"Authorization": f"Bearer {key}", "model": model},
            {"text": text, "reference_id": voice, "format": "mp3", "mp3_bitrate": 128},
        )
    if speech["service"] == "elevenlabs":
        return (
            f"https://api.elevenlabs.io/v1/text-to-speech/{voice}?output_format=mp3_44100_128",
            {"xi-api-key": key},
            {"text": text, "model_id": model},
        )
    return (
        PROVIDERS["openrouter"]["url"] + "/audio/speech",
        {"Authorization": f"Bearer {key}"},
        {"model": model, "input": text, "voice": voice, "response_format": "pcm"},  # the one format HeyGen has
    )


def speech_refusal(name, reply):
    try:
        body = reply.json()
    except ValueError:
        body = {}
    body = body if isinstance(body, dict) else {"message": body}
    error = body.get("error") or body.get("detail") or body
    error = error if isinstance(error, dict) else {"message": error}
    # ElevenLabs answers 401 for more than a wrong key.
    if error.get("status") == "quota_exceeded":
        return ProviderError("credit", f"Your {name} credit is too low for this text.")
    if error.get("status") == "too_many_concurrent_requests":
        return ProviderError("busy", f"{name} is busy with your other recordings. Try again in a moment.")
    if error.get("status") == "missing_permissions":
        return ProviderError("bad_key", f"{name} refused the API key in settings. {error.get('message')}")
    return refusal(name, error.get("code") if reply.ok else reply.status_code, error, reply.headers)


def record(speech, key, text):
    """Ask a speech service to read the text. Returns (audio, file extension)."""
    if speech["service"] == "phonon":
        return record_here(speech, text), ".wav"
    import requests  # noqa: PLC0415 - slow to load, see ydl

    name = SPEECH[speech["service"]]
    url, headers, body = speech_request(speech, key, text)
    try:
        r = requests.post(url, headers=headers, json=body, timeout=(15, 300))
    except requests.RequestException as e:
        raise ProviderError("network", f"{name} didn't reply.") from e
    kind = r.headers.get("content-type", "")
    if not r.ok or "json" in kind:
        raise speech_refusal(name, r)
    if not r.content or not kind.startswith(("audio/", "application/octet-stream")):
        raise ProviderError("provider", f"{name} sent no audio.")
    return (to_wav(r.content, kind), ".wav") if "pcm" in kind else (r.content, ".mp3")


@functools.cache
def load_phonon(model):
    import ptts  # noqa: PLC0415 - only needed here

    ptts.set_num_threads(4)  # its default of every core is slower
    revision = PHONON_MODELS[model]
    return ptts.TTS(f"hf://gradium/{model}@{revision}", lang="en", quant="q8", voice_catalog=PHONON_VOICES)


def record_here(speech, text):
    """Have Phonon read the text on this PC. It downloads the model and each voice the first time they're used."""
    try:
        tts = load_phonon(speech["model"])
        samples = tts.synth(text, voice=speech["voice"])
    except OSError as e:
        advice = "It downloads them the first time, so check your connection and free disk space."
        raise ProviderError("network", f"Phonon couldn't get its voice files. {advice}") from e
    except Exception as e:
        raise ProviderError("provider", f"Phonon couldn't run on this PC. {clean(e)}") from e
    return to_wav((samples.clip(-1, 1) * 32767).astype("<i2").tobytes(), f"rate={tts.sample_rate}")


def to_wav(pcm, kind):
    """Browsers can't play raw samples. Their format is in the content type, such as "audio/pcm;rate=44100;channels=1"."""
    found = dict(re.findall(r"(rate|channels)=(\d+)", kind))
    file = io.BytesIO()
    with wave.open(file, "wb") as w:
        w.setnchannels(int(found.get("channels", 1)))
        w.setsampwidth(2)
        w.setframerate(int(found.get("rate", 24000)))
        w.writeframes(pcm)
    return file.getvalue()


def check_credits(key, needed):
    """Stop before spending credits on a summary ElevenLabs can't finish. Its models here cost one per character."""
    import requests  # noqa: PLC0415 - slow to load, see ydl

    try:
        r = requests.get("https://api.elevenlabs.io/v1/user/subscription", headers={"xi-api-key": key}, timeout=15)
        account = r.json()
        left = account["character_limit"] - account["character_count"]
    except (requests.RequestException, KeyError, TypeError):
        return  # the key may not be allowed to read this, and ElevenLabs refuses on its own when credits run out
    if needed > left:
        raise ProviderError("credit", f"This needs {needed:,} ElevenLabs credits and {left:,} are left.")


def saved_recording(folder, speech, text):
    """Returns (path without its extension, the saved file or None)."""
    parts = [speech["service"], speech["model"], speech["voice"], text]
    path = folder / hashlib.sha256(json.dumps(parts).encode()).hexdigest()[:32]
    return path, next((file for kind in MIME if (file := path.with_suffix(kind)).exists()), None)


def make_recording(speech, key, text, path):
    audio, kind = record(speech, key, text)
    file = path.with_suffix(kind)
    # Closing the page can stop the helper halfway through a write, and another tab can be making the same file.
    unfinished = path.with_suffix(f".{uuid.uuid4().hex}.part")
    try:
        unfinished.write_bytes(audio)
        unfinished.replace(file)
    except OSError as e:
        if not file.exists():
            raise JobError("storage", "Couldn't save the audio. Check for free disk space, then try again.") from e
    return file


def make_recordings(speech, texts, folder, send):
    """Have one service read every text, reusing what it read before. Returns the files in order."""
    service = speech["service"]
    paths, files = zip(*(saved_recording(folder, speech, text) for text in texts), strict=True)
    files, failures = list(files), []
    missing = [i for i, file in enumerate(files) if not file]
    here = service == "phonon"
    key = check_key(SPEECH[service], speech["key"]) if missing and not here else ""
    if missing and service == "elevenlabs":
        check_credits(key, sum(len(texts[i]) for i in missing))

    def report():
        send({"type": "speech", "service": service, "ready": sum(map(bool, files)), "total": len(texts)})

    def make(i):
        if failures:
            return None
        try:
            return make_recording(speech, key, texts[i], paths[i])
        except Exception as e:  # noqa: BLE001 - raised again below, once no more parts are being made
            failures.append(e)

    report()
    with ThreadPoolExecutor(1 if here else SPEECH_AT_ONCE) as pool:
        jobs = {pool.submit(make, i): i for i in missing}
        for job in as_completed(jobs):  # messages are only sent from this thread, so they can't mix
            i = jobs[job]
            files[i] = job.result()
            if files[i]:
                send({"type": "used", "service": service, "characters": len(texts[i])})
                report()
    if failures:
        if getattr(failures[0], "code", "") == "rate_limit":
            send({"type": "refused", "service": service, "retrySeconds": failures[0].retry})
        raise failures[0]
    return files


def speak(request, send):
    folder = audio_folder(saved_page(request["id"]).stem)
    folder.mkdir(exist_ok=True)
    choices = request["speech"]  # the primary service, then the fallback if there is one
    # Which of these choices read this summary before, so that listening again doesn't start over with the primary.
    wanted = [[c["service"], c["model"], c["voice"]] for c in choices] + [request["texts"]]
    reader = folder / f"{hashlib.sha256(json.dumps(wanted).encode()).hexdigest()[:32]}.reader"
    if reader.exists():
        choices = [c for c in choices if c["service"] == reader.read_text("utf-8")]
    files, failures = first_success(choices, lambda speech: make_recordings(speech, request["texts"], folder, send))
    if files is None:
        raise JobError(failures[0].code, " ".join(map(str, failures)))
    reader.write_text(choices[len(failures)]["service"], "utf-8")
    for part, file in enumerate(files):
        data = base64.b64encode(file.read_bytes()).decode()
        send_sliced(send, {"type": "audio", "part": part, "mime": MIME[file.suffix]}, data)
    send({"type": "spoken", "service": choices[len(failures)]["service"], "notes": [str(e) for e in failures]})


def exit_when_cancelled(pipe):
    while os.read(pipe, 1024):
        pass
    os._exit(0)


def watch_for_cancel():
    """Brave closes stdin when the panel cancels the job or the browser quits."""
    pipe = os.dup(0)
    # Windows holds up a library that looks at stdin while it loads, such as numpy, for as long as a read of it is waiting.
    empty = os.open(os.devnull, os.O_RDONLY)
    os.dup2(empty, 0)
    os.close(empty)
    threading.Thread(target=exit_when_cancelled, args=(pipe,), daemon=True).start()


def main():
    # Native messaging owns stdout, so send stray library prints to stderr.
    pipe, sys.stdout = sys.stdout.buffer, sys.stderr

    def send(message):
        data = json.dumps(message).encode()
        pipe.write(struct.pack("=I", len(data)) + data)
        pipe.flush()

    size = struct.unpack("=I", sys.stdin.buffer.read(4))[0]
    request = json.loads(sys.stdin.buffer.read(size))
    if request["type"] in {"summarize", "speak"}:
        watch_for_cancel()
    try:
        if request["type"] == "page":
            send_sliced(send, {"type": "page"}, saved_page(request["id"]).read_text("utf-8"))
        elif request["type"] == "speak":
            speak(request, send)
        elif request["type"] == "load":
            send(load_result(request["id"]))
        else:
            run_job(request, send)
    except JobError as e:
        send({"type": "error", "code": e.code, "message": str(e), "video": e.video})
    except Exception as e:
        send({"type": "error", "code": "crash", "message": f"The helper crashed. {type(e).__name__}: {clean(e)}"})
        raise


if __name__ == "__main__":
    main()
