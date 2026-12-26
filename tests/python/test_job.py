"""The helper's jobs from request to reply, with YouTube and the providers faked at the network edge."""

import base64
import io
import json
import os
import struct
import subprocess
import sys
import threading
import wave
from contextlib import nullcontext
from pathlib import Path
from types import SimpleNamespace

import numpy as np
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


def test_a_page_is_sent_in_messages_the_browser_accepts(talk, monkeypatch, tmp_path):
    monkeypatch.setattr(host, "OUT", tmp_path)
    page = "<main>" + "தமிழ் " * 100_000 + "</main>"
    (tmp_path / f"{VID}.html").write_text(page, "utf-8")
    parts, _ = talk({"type": "page", "id": VID})
    assert "".join(p["data"] for p in parts) == page
    assert [p["last"] for p in parts] == [False] * (len(parts) - 1) + [True]
    assert max(len(json.dumps(p)) for p in parts) < 1024 * 1024  # the browser drops the helper above this
    for missing in ("aaaaaaaaaaa", f"../{VID}"):
        [failed], _ = talk({"type": "page", "id": missing})
        assert failed["code"] == "no_page"


SPEAK = {"type": "speak", "id": VID, "texts": ["First part.", "Second part."]}
FISH = {"service": "fish", "model": "s3-pro-free", "voice": "sarah", "key": "fish-key"}
ELEVEN = {"service": "elevenlabs", "model": "eleven_v4", "voice": "roger", "key": "eleven-key"}
OPENROUTER = {"service": "openrouter", "model": "heygen/voice:free", "voice": "nadine", "key": "or-key"}


def sound(content=b"mp3", kind="audio/mpeg"):
    return reply(body=content, headers={"content-type": kind})


@pytest.fixture
def voices(monkeypatch, tmp_path):
    """Fake speech services. `answer(text)` gives each reply, and `credit` is what ElevenLabs says about the account."""
    monkeypatch.setattr(host, "OUT", tmp_path)
    (tmp_path / f"{VID}.html").touch()
    fake = SimpleNamespace(calls=[], answer=lambda text: sound(text.encode()), credit=reply(401, {}))

    def post(url, headers, json, timeout):
        fake.calls.append((url, headers, json))
        answer = fake.answer(json.get("text") or json.get("input"))
        if isinstance(answer, Exception):
            raise answer
        return answer

    def get(_url, headers, timeout):
        if isinstance(fake.credit, Exception):
            raise fake.credit
        return fake.credit

    monkeypatch.setattr(requests, "post", post)
    monkeypatch.setattr(requests, "get", get)
    return fake


def audio_in(replies):
    parts = {}
    for m in replies:
        if m["type"] == "audio":
            parts[m["part"]] = parts.get(m["part"], "") + m["data"]
    return [base64.b64decode(parts[i]) for i in sorted(parts)]


def test_a_summary_is_spoken_in_parts_and_reported_once_all_are_ready(talk, voices):
    replies, _ = talk({**SPEAK, "speech": [FISH]})
    assert audio_in(replies) == [b"First part.", b"Second part."]
    kinds = [m["type"] for m in replies]
    assert kinds.index("audio") > max(i for i, kind in enumerate(kinds) if kind == "speech")
    assert [(m["ready"], m["total"]) for m in replies if m["type"] == "speech"] == [(0, 2), (1, 2), (2, 2)]
    assert sorted(m["characters"] for m in replies if m["type"] == "used") == [11, 12]
    assert replies[-1] == {"type": "spoken", "service": "fish", "notes": []}


def test_saved_audio_is_reused_until_the_voice_or_the_summary_changes(talk, voices):
    talk({**SPEAK, "speech": [FISH]})
    replies, _ = talk({**SPEAK, "speech": [FISH]})
    assert len(voices.calls) == 2
    assert audio_in(replies) == [b"First part.", b"Second part."]
    assert not [m for m in replies if m["type"] == "used"]
    talk({**SPEAK, "speech": [{**FISH, "voice": "ethan"}]})
    assert len(voices.calls) == 4
    host.save_result(VID, {"type": "done"})
    talk({**SPEAK, "speech": [FISH]})
    assert len(voices.calls) == 6


def test_after_a_failure_only_the_missing_part_is_made(talk, voices):
    voices.answer = lambda text: sound(text.encode()) if "First" in text else reply(500, {"message": "down"})
    replies, crash = talk({**SPEAK, "speech": [FISH]})
    assert (replies[-1]["type"], replies[-1]["code"], crash) == ("error", "provider", None)
    assert "Fish Audio returned an error (500). down" in replies[-1]["message"]
    assert not audio_in(replies)
    voices.calls.clear()
    voices.answer = lambda text: sound(text.encode())
    assert audio_in(talk({**SPEAK, "speech": [FISH]})[0]) == [b"First part.", b"Second part."]
    assert [body["text"] for _, _, body in voices.calls] == ["Second part."]


def test_each_service_gets_its_own_kind_of_request(talk, voices):
    one = {**SPEAK, "texts": ["Hi."]}
    for speech in (FISH, ELEVEN):
        talk({**one, "speech": [speech]})
    fish, eleven = voices.calls
    assert fish[0] == "https://api.fish.audio/v1/tts"
    assert fish[1] == {"Authorization": "Bearer fish-key", "model": "s3-pro-free"}
    assert (fish[2]["text"], fish[2]["reference_id"], fish[2]["format"]) == ("Hi.", "sarah", "mp3")
    assert eleven[0].startswith("https://api.elevenlabs.io/v1/text-to-speech/roger")
    assert eleven[1] == {"xi-api-key": "eleven-key"}
    assert eleven[2] == {"text": "Hi.", "model_id": "eleven_v4"}


def test_raw_audio_from_openrouter_becomes_a_playable_wav(talk, voices):
    voices.answer = lambda _text: sound(b"\x01\x02" * 8, "audio/pcm;rate=44100;channels=1")
    replies, _ = talk({**SPEAK, "texts": ["Hi."], "speech": [OPENROUTER]})
    [(url, headers, body)] = voices.calls
    assert url == "https://openrouter.ai/api/v1/audio/speech"
    assert headers == {"Authorization": "Bearer or-key"}
    assert (body["model"], body["input"], body["voice"]) == ("heygen/voice:free", "Hi.", "nadine")
    assert next(m["mime"] for m in replies if m["type"] == "audio") == "audio/wav"
    with wave.open(io.BytesIO(audio_in(replies)[0])) as w:
        assert (w.getframerate(), w.getnchannels(), w.getsampwidth(), w.getnframes()) == (44100, 1, 2, 8)


@pytest.mark.parametrize(
    ("speech", "answer", "code", "text"),
    [
        (
            FISH,
            reply(429, {"message": "slow"}, {"retry-after": "90"}),
            "rate_limit",
            "Fish Audio's limit is used up for about 2 min.",
        ),
        (FISH, reply(402, {"message": "pay"}), "credit", "Your Fish Audio credit is too low"),
        (FISH, reply(401, b"<html>"), "bad_key", "Fish Audio rejected the API key"),
        (FISH, requests.ConnectionError("x"), "network", "Fish Audio didn't reply."),
        (FISH, sound(b""), "provider", "Fish Audio sent no audio."),
        (
            ELEVEN,
            reply(401, {"detail": {"status": "quota_exceeded", "message": "x"}}),
            "credit",
            "ElevenLabs credit is too low",
        ),
        (
            ELEVEN,
            reply(401, {"detail": {"status": "missing_permissions", "message": "Missing text_to_speech."}}),
            "bad_key",
            "Missing text_to_speech.",
        ),
        (ELEVEN, reply(422, {"detail": [{"msg": "bad voice"}]}), "provider", "bad voice"),
        (
            OPENROUTER,
            reply(200, {"error": {"code": 429, "message": "x"}}, {"content-type": "application/json"}),
            "rate_limit",
            "OpenRouter's limit is used up",
        ),
        (FISH, sound(b"<html>", "text/html"), "provider", "Fish Audio sent no audio."),
        (FISH, reply(500, ["odd"]), "provider", "Fish Audio returned an error (500)."),
        (
            ELEVEN,
            reply(429, {"detail": {"status": "too_many_concurrent_requests", "message": "x"}}),
            "busy",
            "ElevenLabs is busy with your other recordings",
        ),
        ({**FISH, "key": " "}, None, "no_key", "Fish Audio has no API key in settings."),
    ],
)
def test_speech_failures_are_explained(talk, voices, speech, answer, code, text):  # noqa: PLR0913, PLR0917
    voices.answer = lambda _text: answer
    replies, crash = talk({**SPEAK, "speech": [speech]})
    assert (replies[-1]["type"], replies[-1]["code"], crash) == ("error", code, None)
    assert text in replies[-1]["message"]


def test_elevenlabs_credits_are_checked_before_any_are_spent(talk, voices):
    voices.credit = reply(body={"character_count": 9990, "character_limit": 10000})
    replies, _ = talk({**SPEAK, "speech": [ELEVEN]})
    assert replies[-1]["code"] == "credit"
    assert "needs 23 ElevenLabs credits and 10 are left" in replies[-1]["message"]
    assert not voices.calls
    voices.credit = reply(body={"character_count": 0, "character_limit": 10000})
    assert talk({**SPEAK, "speech": [ELEVEN]})[0][-1]["type"] == "spoken"


@pytest.mark.parametrize(
    "credit",
    [
        reply(401, {"detail": {}}),
        requests.ConnectionError("x"),
        reply(body=b"<html>"),
        reply(body={"character_limit": None, "character_count": 1}),
    ],
)
def test_unreadable_elevenlabs_credits_do_not_stop_it(talk, voices, credit):
    voices.credit = credit
    assert talk({**SPEAK, "speech": [ELEVEN]})[0][-1]["type"] == "spoken"


PHONON = {"service": "phonon", "model": "phonon-31m-en", "voice": "Maeve"}


@pytest.fixture
def phonon(monkeypatch):
    """A fake of the package that runs the voice model on this PC. Set `error` to have it fail."""
    fake = SimpleNamespace(loaded=[], read=[], error=None, sample_rate=24000)

    def load(model, **options):
        if fake.error:
            raise fake.error
        fake.loaded.append((model, options))
        return fake

    def synth(text, voice):
        fake.read.append((text, voice))
        return np.array([0, 0.5, -2], dtype="float32")

    fake.synth = synth
    monkeypatch.setitem(sys.modules, "ptts", SimpleNamespace(TTS=load, set_num_threads=lambda _n: None))
    host.load_phonon.cache_clear()
    yield fake
    host.load_phonon.cache_clear()


def test_phonon_reads_on_this_pc_without_a_key_or_a_request(talk, voices, phonon):
    replies, _ = talk({**SPEAK, "speech": [PHONON]})
    assert sorted(phonon.read) == [("First part.", "Maeve"), ("Second part.", "Maeve")]
    assert voices.calls == []
    [(model, options)] = phonon.loaded  # once for all parts
    assert model.startswith("hf://gradium/phonon-31m-en@")
    assert (options["lang"], options["quant"]) == ("en", "q8")
    with wave.open(io.BytesIO(audio_in(replies)[0])) as w:
        assert (w.getframerate(), w.getnchannels()) == (24000, 1)
        assert struct.unpack("<3h", w.readframes(3)) == (0, 16383, -32767)  # too loud a sample is cut off, not wrapped
    assert {"type": "used", "service": "phonon", "characters": 11} in replies
    assert replies[-1] == {"type": "spoken", "service": "phonon", "notes": []}


@pytest.mark.parametrize(
    ("error", "message"),
    [
        (OSError("cannot fetch"), "Phonon couldn't get its voice files."),
        (ImportError("DLL load failed"), "Phonon couldn't run on this PC. DLL load failed"),
        (RuntimeError("bad shape"), "Phonon couldn't run on this PC. bad shape"),
    ],
)
def test_the_fallback_reads_when_phonon_cannot(talk, voices, phonon, error, message):
    phonon.error = error
    replies, _ = talk({**SPEAK, "speech": [PHONON, FISH]})
    assert replies[-1]["service"] == "fish"
    assert message in replies[-1]["notes"][0]


def test_phonon_takes_over_from_a_service_that_fails(talk, voices, phonon):
    voices.answer = lambda _text: reply(429, {"message": "slow"})
    replies, _ = talk({**SPEAK, "speech": [FISH, PHONON]})
    assert (replies[-1]["service"], len(phonon.read)) == ("phonon", 2)


def by_service(voices, **answers):
    """Answer each service differently, told apart by its address."""
    post = requests.post
    names = {"api.fish.audio": "fish", "api.elevenlabs.io": "elevenlabs"}

    def routed(url, **request):
        voices.answer = answers[names[url.split("/")[2]]]
        return post(url, **request)

    return routed


def test_the_fallback_reads_the_whole_summary_and_says_why(talk, voices, monkeypatch):
    spoken = {"fish": lambda t: sound(b"fish " + t.encode()), "elevenlabs": lambda t: sound(b"eleven " + t.encode())}
    refused = reply(429, {"message": "slow"})
    broken = {**spoken, "fish": lambda t: spoken["fish"](t) if "First" in t else refused}
    both = {**SPEAK, "speech": [FISH, ELEVEN]}
    with monkeypatch.context() as patch:
        patch.setattr(host, "SPEECH_AT_ONCE", 1)
        patch.setattr(requests, "post", by_service(voices, **broken))
        replies, _ = talk(both)
    assert audio_in(replies) == [b"eleven First part.", b"eleven Second part."]
    assert replies[-1] == {"type": "spoken", "service": "elevenlabs", "notes": ["Fish Audio's limit is used up."]}
    assert [m["service"] for m in replies if m["type"] == "used"] == ["fish", "elevenlabs", "elevenlabs"]


def test_what_the_fallback_read_is_reused_until_the_choices_change(talk, voices, monkeypatch):
    working = {"fish": lambda _text: sound(b"fish"), "elevenlabs": lambda _text: sound(b"eleven")}
    down = {**working, "fish": lambda _text: reply(500, {"message": "down"})}
    with monkeypatch.context() as patch:
        patch.setattr(requests, "post", by_service(voices, **down))
        talk({**SPEAK, "speech": [FISH, ELEVEN]})
    voices.calls.clear()
    replies, _ = talk({**SPEAK, "speech": [{**FISH, "key": ""}, {**ELEVEN, "key": ""}]})  # saved audio needs no key
    assert (audio_in(replies), replies[-1]["service"], voices.calls) == ([b"eleven"] * 2, "elevenlabs", [])
    replies, _ = talk({**SPEAK, "speech": [{**FISH, "voice": "ethan"}, ELEVEN]})
    assert replies[-1]["service"] == "fish"


def test_a_summary_redone_while_it_is_recorded_stops_the_recording(talk, voices, monkeypatch):
    monkeypatch.setattr(host, "SPEECH_AT_ONCE", 1)

    def answer(text):
        host.save_result(VID, {"type": "done"})
        return sound(text.encode())

    voices.answer = answer
    replies, crash = talk({**SPEAK, "texts": ["1", "2", "3", "4"], "speech": [FISH, ELEVEN]})
    assert (replies[-1]["code"], crash, len(voices.calls)) == ("storage", None, 1)


def test_the_same_part_recorded_twice_at_once_is_fine(talk, voices):
    both = threading.Barrier(2, timeout=5)

    def answer(text):
        both.wait()
        return sound(text.encode())

    voices.answer = answer
    replies, _ = talk({**SPEAK, "texts": ["Same.", "Same."], "speech": [FISH]})
    assert audio_in(replies) == [b"Same.", b"Same."]


def test_a_recording_another_tab_has_open_is_kept(tmp_path, voices, monkeypatch):
    def locked(_self, _target):
        raise PermissionError

    path = tmp_path / "part"
    monkeypatch.setattr(host.Path, "replace", locked)
    with pytest.raises(host.JobError, match="Couldn't save the audio"):
        host.make_recording(FISH, "k", "Hi.", path)
    path.with_suffix(".mp3").touch()
    assert host.make_recording(FISH, "k", "Hi.", path) == path.with_suffix(".mp3")


def test_the_fallback_is_left_alone_while_the_primary_works(talk, voices):
    replies, _ = talk({**SPEAK, "speech": [FISH, ELEVEN]})
    assert replies[-1]["service"] == "fish"
    assert {url for url, _, _ in voices.calls} == {"https://api.fish.audio/v1/tts"}


def test_when_both_services_fail_both_reasons_are_given(talk, voices):
    voices.answer = lambda _text: reply(429, {"message": "slow"})
    replies, _ = talk({**SPEAK, "speech": [FISH, {**ELEVEN, "key": ""}]})
    assert replies[-1]["type"] == "error"
    assert replies[-1]["message"] == "Fish Audio's limit is used up. ElevenLabs has no API key in settings."


def test_a_limit_refusal_is_reported_with_when_to_retry(talk, voices):
    voices.answer = lambda _text: reply(429, {"message": "slow"}, {"retry-after": "90"})
    replies, _ = talk({**SPEAK, "speech": [FISH]})
    assert [m for m in replies if m["type"] == "refused"] == [
        {"type": "refused", "service": "fish", "retrySeconds": 90},
    ]


def test_no_more_parts_are_asked_for_after_a_refusal(talk, voices, monkeypatch):
    monkeypatch.setattr(host, "SPEECH_AT_ONCE", 1)
    voices.answer = lambda _text: reply(429, {"message": "slow"})
    talk({**SPEAK, "texts": ["1", "2", "3", "4"], "speech": [FISH]})
    assert len(voices.calls) == 1


def test_speech_is_only_made_for_a_real_video_id(talk, voices):
    replies, _ = talk({**SPEAK, "id": f"../{VID}", "speech": [FISH]})
    assert (replies[-1]["code"], voices.calls) == ("no_page", [])


class ExitedError(Exception):
    pass


def test_helper_exits_when_the_browser_closes_the_pipe(monkeypatch):
    chunks = [b"ignored", b""]

    def leave(code):
        raise ExitedError(code)

    monkeypatch.setattr(host.os, "read", lambda _fd, _size: chunks.pop(0))
    monkeypatch.setattr(host.os, "_exit", leave)
    with pytest.raises(ExitedError, match="0"):
        host.exit_when_cancelled(0)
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
    monkeypatch.setattr(host, "watch_for_cancel", lambda: None)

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


def test_messages_over_native_messaging(talk, youtube, provider):
    provider.replies = [summary_reply()]
    request = {"type": "summarize", "url": URL, "language": "English", "source": "captions", "settings": SETTINGS}
    replies, _ = talk(request)
    assert [r["type"] for r in replies] == ["progress", "progress", "progress", "limits", "done"]
    assert talk({"type": "load", "id": VID})[0][0]["summary"] == SUMMARY
    assert "Elephants." in talk({"type": "page", "id": VID})[0][0]["data"]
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


def test_a_library_can_load_while_the_helper_waits_for_a_cancel():
    """On Windows, numpy never finishes loading while another thread is reading the process's own stdin."""
    code = "import host, time; host.watch_for_cancel(); time.sleep(0.2); import numpy; print('loaded', flush=True); time.sleep(20)"
    env = {**os.environ, "PYTHONPATH": str(Path(host.__file__).parent)}
    pipes = {"stdin": subprocess.PIPE, "stdout": subprocess.PIPE}
    with subprocess.Popen([sys.executable, "-c", code], env=env, **pipes) as helper:  # noqa: S603 - fixed code
        stuck = threading.Timer(15, helper.kill)
        stuck.start()
        assert helper.stdout.readline().strip() == b"loaded"
        helper.stdin.close()  # what Brave does to cancel
        assert helper.wait(5) == 0
        stuck.cancel()
