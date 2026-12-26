"""The helper's jobs from request to reply, with YouTube and the providers faked at the network edge."""

import io
import json
import os
import struct
import subprocess
import sys
from contextlib import nullcontext
from types import SimpleNamespace

import pytest
import requests
from yt_dlp.utils import DownloadError

import host

VID = "jNQXAC9IVRw"
URL = f"https://www.youtube.com/watch?v={VID}"
SETTINGS = {
    "groqKey": "gsk_test",
    "openrouterKey": "sk-or-test",
    "audioPrimary": "groq",
    "summaryPrimary": "groq",
    "groqAudioModel": "whisper",
    "openrouterAudioModel": "or-whisper",
    "groqModel": "openai/gpt-oss-120b",
    "openrouterModel": "openrouter/free",
}
INFO = {
    "title": "Me at the zoo",
    "channel": "jawed",
    "duration": 19.4,
    "language": "en",
    "subtitles": {"en": [{"ext": "json3", "url": "https://captions.test/en"}]},
}
CAPTIONS = {"events": [{"tStartMs": 1500, "segs": [{"utf8": "All right,\n"}, {"utf8": "so"}]}, {"tStartMs": 9000}]}
SUMMARY = {
    "tldr": "Elephants.",
    "takeaways": [{"text": "Long trunks", "t": 5}],
    "sections": [{"title": "Zoo", "t": 0, "points": ["Trunks"]}],
}
SPEECH = {"segments": [{"start": 1.2, "end": 4, "text": " spoken words "}]}

GROQ_HEADERS = {
    "x-ratelimit-limit-requests": "1000",
    "x-ratelimit-remaining-requests": "988",
    "x-ratelimit-reset-requests": "2m59.56s",
    "x-ratelimit-limit-tokens": "8000",
}


def reply(status=200, body=None, headers=None, reason="Reason"):
    r = requests.Response()
    r.status_code, r.reason = status, reason
    r._content = body if isinstance(body, bytes) else json.dumps(body).encode()
    r.headers.update(headers or {})
    return r


def summary_reply(**extra):
    return reply(body={"choices": [{"message": {"content": json.dumps(SUMMARY)}}], **extra})


class YouTube:
    """Stands in for yt_dlp.YoutubeDL."""

    def __init__(self):
        self.info, self.captions, self.audio, self.error = INFO, CAPTIONS, b"audio", None

    def open(self, **options):
        def extract_info(_url, download=True):  # noqa: FBT002 - yt-dlp's own signature
            if self.error:
                raise DownloadError(self.error)
            if download:
                host.Path(options["outtmpl"].replace("%(ext)s", "m4a")).write_bytes(self.audio)
            return self.info

        def urlopen(_url):
            if self.captions is None:
                raise OSError("blocked")
            return io.BytesIO(json.dumps(self.captions).encode())

        return nullcontext(SimpleNamespace(extract_info=extract_info, urlopen=urlopen))


@pytest.fixture
def youtube(monkeypatch, tmp_path):
    fake = YouTube()
    monkeypatch.setattr(host, "ydl", fake.open)
    monkeypatch.setattr(host, "OUT", tmp_path / "out")
    return fake


@pytest.fixture
def provider(monkeypatch):
    """Queue replies with provider.replies; the calls made are kept in provider.calls."""
    fake = SimpleNamespace(replies=[], calls=[])

    def post(url, **request):
        fake.calls.append((url, request))
        answer = fake.replies.pop(0)
        if isinstance(answer, Exception):
            raise answer
        return answer

    monkeypatch.setattr(requests, "post", post)
    return fake


def run(**request):
    sent = []
    settings = SETTINGS | request.pop("settings", {})
    host.run_job(
        {"url": URL, "language": "English", "source": "captions", "settings": settings, **request},
        sent.append,
    )
    return sent


def error_of(**request):
    with pytest.raises(host.JobError) as failure:
        run(**request)
    return failure.value


def test_captions_to_saved_summary(youtube, provider):
    provider.replies = [summary_reply()]
    sent = run()
    progress, done = [m for m in sent if m["type"] == "progress"], sent[-1]
    assert [(p["step"], p["source"]) for p in progress] == [(0, "captions"), (1, "captions"), (2, "captions")]
    assert done["type"] == "done"
    assert done["summary"] == SUMMARY
    assert done["video"] == {"id": VID, "title": "Me at the zoo", "channel": "jawed", "duration": 19}
    assert done["model"] == "openai/gpt-oss-120b on Groq"
    url, request = provider.calls[0]
    assert url == "https://api.groq.com/openai/v1/chat/completions"
    assert request["headers"] == {"Authorization": "Bearer gsk_test"}
    assert "[1] All right, so" in request["json"]["messages"][1]["content"]
    saved = host.load_result(VID)
    assert saved["request"] == {"url": URL, "language": "English", "source": "captions"}
    assert "gsk_test" not in json.dumps(saved)
    assert "Me at the zoo" in (host.OUT / f"{VID}.html").read_text("utf-8")


def test_audio_transcript_is_reused_on_a_rerun(youtube, provider):
    provider.replies = [reply(body=SPEECH), summary_reply(), summary_reply()]
    first = run(source="audio")[-1]
    assert (first["source"], first["transcriber"]) == ("audio", "whisper on Groq")
    youtube.error = "YouTube must not be asked again"
    assert run(source="audio")[-1]["transcriber"] == "whisper on Groq"
    paths = [url.removeprefix("https://api.groq.com/openai/v1") for url, _ in provider.calls]
    assert paths == ["/audio/transcriptions", "/chat/completions", "/chat/completions"]


def test_pasted_transcript_is_used_instead_of_captions(youtube, provider):
    provider.replies = [summary_reply()]
    done = run(transcript="0:05 pasted words")[-1]
    assert done["source"] == "pasted"
    assert "[5] pasted words" in provider.calls[0][1]["json"]["messages"][1]["content"]


def test_other_provider_takes_over_and_says_why(youtube, provider):
    provider.replies = [reply(429, {}, {"retry-after": "61"}), summary_reply(model="picked/by-router")]
    done = run()[-1]
    assert done["notes"] == ["Groq's limit is used up for about 2 min."]
    assert done["model"] == "picked/by-router on OpenRouter"


def limits_in(sent):
    return [message for message in sent if message["type"] == "limits"]


def test_groq_limits_are_reported_with_a_summary(youtube, provider):
    provider.replies = [summary_reply()]
    provider.replies[0].headers.update(GROQ_HEADERS)
    sent = run()
    assert limits_in(sent) == [
        {
            "type": "limits",
            "model": "openai/gpt-oss-120b",
            "requests": {"limit": 1000, "remaining": 988, "resetSeconds": 180},
            "tokensPerMinute": 8000,
        },
    ]
    assert sent[-1]["type"] == "done"


def test_a_groq_refusal_reports_when_to_retry_even_if_openrouter_takes_over(youtube, provider):
    provider.replies = [reply(429, {}, {"retry-after": "61"}), summary_reply()]
    sent = run()
    assert limits_in(sent) == [{"type": "limits", "model": "openai/gpt-oss-120b", "retrySeconds": 61}]
    assert sent[-1]["model"].endswith("on OpenRouter")


def test_a_groq_reply_without_limits_still_says_the_model_answered(youtube, provider):
    provider.replies = [reply(body=SPEECH), summary_reply()]
    assert limits_in(run(source="audio")) == [
        {"type": "limits", "model": "whisper"},
        {"type": "limits", "model": "openai/gpt-oss-120b"},
    ]


@pytest.mark.parametrize(
    "headers",
    [
        {"x-ratelimit-limit-requests": "1000"},
        GROQ_HEADERS | {"x-ratelimit-remaining-requests": "many", "x-ratelimit-limit-tokens": "8k"},
        GROQ_HEADERS | {"x-ratelimit-reset-requests": "soon", "x-ratelimit-limit-tokens": ""},
        {"retry-after": "Wed, 21 Oct 2026 07:28:00 GMT"},
    ],
)
def test_limits_that_cannot_be_read_never_break_a_job(youtube, provider, headers):
    provider.replies = [summary_reply()]
    provider.replies[0].headers.update(headers)
    sent = run()
    assert limits_in(sent) == [{"type": "limits", "model": "openai/gpt-oss-120b"}]
    assert sent[-1]["summary"] == SUMMARY


def test_openrouter_replies_report_no_limits(youtube, provider):
    provider.replies = [summary_reply()]
    provider.replies[0].headers.update(GROQ_HEADERS)
    assert limits_in(run(settings={"summaryPrimary": "openrouter"})) == []


def test_models_without_strict_json_are_asked_again(youtube, provider):
    bad = reply(400, {"error": {"message": "no schema"}})
    provider.replies = [bad, summary_reply()]
    run()
    assert [c[1]["json"]["response_format"]["type"] for c in provider.calls] == ["json_schema", "json_object"]


def test_models_without_timestamps_are_asked_again(youtube, provider):
    provider.replies = [reply(400, {"error": "no verbose_json"}), reply(body={"text": "plain"}), summary_reply()]
    assert run(source="audio")[-1]["source"] == "audio"
    assert [c[1]["data"]["response_format"] for c in provider.calls[:2]] == ["verbose_json", "json"]


def test_silent_and_oversized_audio_fall_back_to_captions(youtube, provider, monkeypatch):
    provider.replies = [reply(body={"text": ""}), reply(body={"text": ""}), summary_reply()]
    done = run(source="audio")[-1]
    assert done["source"] == "captions"
    assert "Groq found no speech" in done["notes"][0]
    monkeypatch.setattr(host, "MAX_UPLOAD_BYTES", 1)
    provider.replies = [summary_reply()]
    assert "25 MB" in run(source="audio")[-1]["notes"][0]


@pytest.mark.parametrize(
    ("answer", "code", "text"),
    [
        (reply(401, {}), "bad_key", "rejected the API key"),
        (reply(402, {}), "credit", "credit is too low"),
        (reply(413, {}), "too_long", "too long"),
        (reply(429, {}), "rate_limit", "limit is used up."),
        (reply(429, {"error": {"metadata": {"limit_source": "upstream_provider_shared_pool"}}}), "busy", "overloaded"),
        (reply(200, {"error": {"code": 402, "message": "x"}}), "credit", "credit is too low"),
        (reply(503, b"<html>"), "provider", "error (503). Reason"),
        (reply(500, {"error": {"message": "m", "metadata": {"raw": "upstream"}}}), "provider", "upstream"),
        (requests.ConnectionError(), "network", "didn't reply"),
    ],
)
def test_provider_failures_are_explained(provider, answer, code, text):
    provider.replies = [answer]
    with pytest.raises(host.ProviderError, match="Groq") as failure:
        host.post("groq", "/x", SETTINGS, [].append, json={"model": "m"})
    assert failure.value.code == code
    assert text in str(failure.value)


def test_other_errors_on_the_summary_or_transcript_are_not_retried(youtube, provider):
    provider.replies = [reply(500, {})] * 4
    assert error_of().code == "providers"
    assert len(provider.calls) == 2
    youtube.captions = None
    assert error_of(source="audio").code == "no_captions"
    assert len(provider.calls) == 4


def test_unusable_keys_never_reach_the_network(youtube, provider):
    assert error_of(settings={"groqKey": "", "openrouterKey": " "}).code == "no_key"
    assert error_of(source="audio", settings={"groqKey": "", "openrouterKey": ""}).code == "no_key"
    assert error_of(settings={"groqKey": "two words", "openrouterKey": ""}).code == "bad_key"
    assert provider.calls == []


@pytest.mark.parametrize("captions", [None, {"events": []}])
def test_missing_captions_offer_the_video_for_pasting(youtube, captions):
    youtube.captions = captions
    failure = error_of()
    assert failure.code == "no_captions"
    assert failure.video["title"] == "Me at the zoo"
    youtube.info = INFO | {"subtitles": {}}
    assert error_of().code == "no_captions"


def test_videos_that_cannot_be_summarized(youtube):
    assert error_of(language="Klingon").code == "bad_language"
    youtube.info = INFO | {"is_live": True}
    assert error_of().code == "live"
    youtube.error = "ERROR: Private video\nmore"
    failure = error_of()
    assert (failure.code, str(failure)) == ("youtube", "Couldn't read this video. Private video")


def test_failed_audio_download(youtube, tmp_path):
    youtube.error = "ERROR: gone"
    with pytest.raises(host.JobError, match=r"Couldn't download the audio\. gone"):
        host.download_audio({"id": VID}, tmp_path)


@pytest.mark.parametrize(
    ("node", "expected"),
    [("C:/node.exe", {"node": {"path": "C:/node.exe"}}), (None, {"deno": {}})],
)
def test_youtube_downloader_uses_node_when_installed(monkeypatch, node, expected):
    monkeypatch.setattr(host.shutil, "which", lambda _name: node)
    with host.ydl(format="ba") as y:
        assert y.params["js_runtimes"] == expected
        assert y.params["format"] == "ba"


def test_empty_pasted_transcript():
    with pytest.raises(host.JobError, match="empty"):
        host.parse_transcript(" \n")


def test_long_videos_show_hours():
    assert (host.clock(59), host.clock(3723)) == ("0:59", "1:02:03")


def test_opening_a_page(monkeypatch, tmp_path):
    opened = []
    monkeypatch.setattr(host, "OUT", tmp_path)
    monkeypatch.setattr(host.webbrowser, "open", opened.append)
    page = tmp_path / f"{VID}.html"
    page.touch()
    host.open_page(VID)
    assert opened == [page.as_uri()]
    for missing in ("aaaaaaaaaaa", f"../{VID}"):
        with pytest.raises(host.JobError, match="no longer in the temp folder"):
            host.open_page(missing)


class ExitedError(Exception):
    pass


def test_helper_exits_when_the_browser_closes_the_pipe(monkeypatch):
    chunks = [b"ignored", b""]

    def leave(code):
        raise ExitedError(code)

    monkeypatch.setattr(host.os, "read", lambda _fd, _size: chunks.pop(0))
    monkeypatch.setattr(host.os, "_exit", leave)
    with pytest.raises(ExitedError, match="0"):
        host.exit_when_cancelled()
    assert chunks == []


def frame(message):
    data = json.dumps(message).encode()
    return struct.pack("=I", len(data)) + data


def unframe(data):
    messages = []
    while data:
        size = struct.unpack("=I", data[:4])[0]
        messages.append(json.loads(data[4 : 4 + size]))
        data = data[4 + size :]
    return messages


@pytest.fixture
def talk(monkeypatch):
    """Run main() on one native message and return (its replies, the exception it raised)."""
    monkeypatch.setattr(host, "exit_when_cancelled", lambda: None)

    def talk(message):
        pipe = io.BytesIO()
        monkeypatch.setattr(sys, "stdin", SimpleNamespace(buffer=io.BytesIO(frame(message))))
        monkeypatch.setattr(sys, "stdout", SimpleNamespace(buffer=pipe))
        crash = None
        try:
            host.main()
        except Exception as e:  # noqa: BLE001 - the test asserts on it
            crash = e
        return unframe(pipe.getvalue()), crash

    return talk


def test_messages_over_native_messaging(talk, youtube, provider, monkeypatch):
    provider.replies = [summary_reply()]
    request = {"type": "summarize", "url": URL, "language": "English", "source": "captions", "settings": SETTINGS}
    replies, _ = talk(request)
    assert [r["type"] for r in replies] == ["progress", "progress", "progress", "limits", "done"]
    assert talk({"type": "load", "id": VID})[0][0]["summary"] == SUMMARY
    monkeypatch.setattr(host.webbrowser, "open", lambda _url: None)
    assert talk({"type": "open", "id": VID}) == ([{"type": "opened"}], None)
    [failed], crash = talk({"type": "open", "id": "aaaaaaaaaaa"})
    assert (failed["type"], failed["code"], crash) == ("error", "no_page", None)
    replies, crash = talk({"type": "summarize", "url": URL})
    assert replies[-1]["code"] == "crash"
    assert isinstance(crash, KeyError)


def test_the_script_answers_as_a_real_process(tmp_path):
    process = subprocess.run(  # noqa: S603 - runs our own script
        [sys.executable, host.__file__],
        input=frame({"type": "load", "id": VID}),
        capture_output=True,
        check=True,
        env=os.environ | {"TEMP": str(tmp_path), "TMP": str(tmp_path), "TMPDIR": str(tmp_path)},
        timeout=60,
    )
    assert unframe(process.stdout) == [{"type": "none"}]
