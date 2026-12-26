import json
import os
import time
from pathlib import Path

import pytest

import host
from host import (
    JobError,
    ProviderError,
    caption_url,
    get_transcript,
    parse_summary,
    parse_transcript,
    read_transcription,
    render,
    summary_messages,
    video_id,
    with_fallback,
)


@pytest.mark.parametrize(
    "url",
    [
        "https://www.youtube.com/watch?v=jNQXAC9IVRw",
        "https://www.youtube.com/watch?list=PL1&v=jNQXAC9IVRw&t=3s",
        "https://youtu.be/jNQXAC9IVRw?si=x",
        "https://m.youtube.com/shorts/jNQXAC9IVRw",
    ],
)
def test_video_urls(url):
    assert video_id(url) == "jNQXAC9IVRw"


@pytest.mark.parametrize(
    "url",
    ["https://www.youtube.com/", "https://evil.example/watch?v=jNQXAC9IVRw", "file:///c:/x", "https://youtu.be/short"],
)
def test_other_urls_are_rejected(url):
    with pytest.raises(JobError):
        video_id(url)


@pytest.mark.parametrize(
    ("text", "expected"),
    [
        ("just words\nmore words", [(None, "just words"), (None, "more words")]),
        ("0:05\nhello\n1:02:03\nbye", [(5, "hello"), (3723, "bye")]),
        ("[1:05] hello", [(65, "hello")]),
        ("1\n00:00:05,500 --> 00:00:07,000\nhello\n\n2\n00:01:00,000 --> 00:01:02,000\n42", [(5, "hello"), (60, "42")]),
        ("WEBVTT\n\n00:05.000 --> 00:07.000\nhello", [(5, "hello")]),
    ],
)
def test_pasted_transcripts(text, expected):
    assert [(s["t"], s["text"]) for s in parse_transcript(text)] == expected


def test_page_escapes_text_from_the_video():
    bad = "<script>alert(1)</script>"
    page = render(
        {"id": "jNQXAC9IVRw", "title": bad, "channel": bad, "duration": 19},
        [{"t": 0, "text": bad}],
        {"tldr": bad, "takeaways": [{"text": bad, "t": None}], "sections": [{"title": bad, "t": 4, "points": [bad]}]},
        "Tamil",
        "audio",
        bad,
        bad,
    )
    assert "alert(1)" in page
    assert bad not in page
    assert page.count("<script") == 1  # the reader's own
    assert "watch?v=jNQXAC9IVRw&amp;t=4s" in page


def test_page_carries_the_reader_and_matches_the_sample_the_reader_tests_use():
    page = render(
        {"id": "jNQXAC9IVRw", "title": "Me at the zoo", "channel": "jawed", "duration": 19},
        [{"t": 0, "text": "All right, so here we are."}],
        {
            "tldr": "Jawed visits the zoo. He likes elephants.",
            "takeaways": [{"text": "Trunks are long.", "t": 5}, {"text": "That is cool.", "t": None}],
            "sections": [
                {"title": "The elephants", "t": 4, "points": ["They stand behind him. He points at them."]},
                {"title": "The ending", "t": 17, "points": ["He has little more to say."]},
            ],
        },
        "English",
        "captions",
        "",
        "a-model",
    )
    helper = Path(host.__file__).parent
    script, style = ((helper / name).read_text("utf-8") for name in ("reader.js", "reader.css"))
    assert script in page
    assert style in page
    assert "</script" not in script
    sample = Path(__file__).parents[1] / "js" / "summary.html"
    assert page.replace(script, "").replace(style, "") == sample.read_text("utf-8")


def track(name):
    return [{"ext": "vtt", "url": "wrong"}, {"ext": "json3", "url": name}]


@pytest.mark.parametrize(
    ("info", "expected"),
    [
        (
            {
                "language": "ta",
                "subtitles": {"en": track("en"), "ta": track("ta")},
                "automatic_captions": {"ta": track("auto")},
            },
            "ta",
        ),
        (
            {
                "language": "hi",
                "subtitles": {"en": track("en")},
                "automatic_captions": {"en": track("x"), "hi": track("auto")},
            },
            "auto",
        ),
        ({"automatic_captions": {"en": track("translated"), "ta-orig": track("orig")}}, "orig"),
        ({"language": "ta", "subtitles": {"live_chat": track("chat"), "en": track("en")}}, "en"),
        ({}, None),
    ],
)
def test_caption_choice(info, expected):
    assert caption_url(info) == expected


SPOKEN, CAPTIONS = [{"t": 0, "text": "spoken"}], [{"t": 0, "text": "captions"}]


@pytest.mark.parametrize(
    ("wanted", "seconds", "groq_error", "captions", "expected"),
    [
        ("audio", 1800, None, CAPTIONS, "audio"),
        ("audio", 1801, None, CAPTIONS, "captions"),
        ("audio", 60, ProviderError, CAPTIONS, "captions"),
        ("audio", 60, JobError, CAPTIONS, "failed"),
        ("audio", 60, ProviderError, [], "no_captions"),
        ("audio", 1801, None, [], "no_captions"),
        ("captions", 60, None, CAPTIONS, "captions"),
        ("captions", 60, None, [], "no_captions"),
    ],
)
def test_audio_or_captions(monkeypatch, wanted, seconds, groq_error, captions, expected):  # noqa: PLR0913, PLR0917
    def groq(video, settings, send):
        if groq_error:
            raise groq_error("failed", "failed")
        return (SPOKEN, "whisper"), []

    monkeypatch.setattr(host, "transcribe_audio", groq)
    monkeypatch.setattr(host, "fetch_captions", lambda _url: captions)
    try:
        result = get_transcript({"duration": seconds}, "url", wanted, {}, lambda _message: None)[1]
    except JobError as e:
        result = e.code
    assert result == expected


VIDEO = {"id": "jNQXAC9IVRw", "title": "Title", "channel": "Channel", "duration": 1726}
SUMMARY = {"tldr": "x", "takeaways": [{"text": "a", "t": 5}], "sections": [{"title": "b", "t": 0, "points": ["c"]}]}


@pytest.mark.parametrize(
    ("primary", "broken", "expected", "notes"),
    [
        ("groq", {}, "groq", []),
        ("openrouter", {}, "openrouter", []),
        ("groq", {"groq": "rate_limit"}, "openrouter", ["groq rate_limit"]),
        ("openrouter", {"openrouter": "busy"}, "groq", ["openrouter busy"]),
        ("groq", {"openrouter": "busy"}, "groq", []),
        ("groq", {"groq": "too_long", "openrouter": "busy"}, "providers", None),
        ("groq", {"groq": "rate_limit", "openrouter": "no_key"}, "bad_key", None),
        ("groq", {"groq": "no_key", "openrouter": "no_key"}, "no_key", None),
    ],
)
def test_primary_then_secondary(primary, broken, expected, notes):
    def attempt(provider):
        if provider in broken:
            raise ProviderError(broken[provider], f"{provider} {broken[provider]}")
        return provider

    if notes is None:
        with pytest.raises(JobError) as failure:
            with_fallback(primary, attempt)
        assert failure.value.code == expected
    else:
        assert with_fallback(primary, attempt) == (expected, notes)


def test_transcription_shapes():
    short = {"segments": [{"start": 1.5, "end": 4, "text": " hello "}], "words": [{"word": "x", "start": 0, "end": 1}]}
    assert read_transcription(short) == [{"t": 1, "text": "hello"}]
    giant = {
        "segments": [{"start": 0, "end": 900, "text": "all"}],
        "words": [
            {"word": "<|speaker:0|>"},
            {"word": "one", "start": 0},
            {"word": "two", "start": 5},
            {"word": "three", "start": 12},
        ][1:],
    }
    assert read_transcription(giant) == [{"t": 0, "text": "one two"}, {"t": 12, "text": "three"}]
    assert read_transcription({"text": "<|speaker:0|> plain"}) == [{"t": None, "text": "plain"}]
    assert read_transcription({"text": ""}) == []


def test_rules_are_filled_in_for_the_video():
    rules = summary_messages(VIDEO, SPOKEN, "Tamil")[0]["content"]
    assert "Write everything in Tamil" in rules
    assert "about 10, in" in rules
    assert "5 to 7 items" in rules


def test_model_replies_are_checked():
    late = {**SUMMARY, "takeaways": [{"text": "a", "t": 9999}]}
    assert parse_summary("```json\n" + json.dumps(late) + "\n```", 1726)["takeaways"][0]["t"] is None
    for bad in ("", "sorry", "{}", json.dumps({**SUMMARY, "sections": []}), json.dumps({**SUMMARY, "sections": ["x"]})):
        with pytest.raises(JobError):
            parse_summary(bad, 1726)


def test_saved_summaries_keep_only_the_newest_videos(monkeypatch, tmp_path):
    monkeypatch.setattr(host, "OUT", tmp_path)
    monkeypatch.setattr(host, "KEEP_VIDEOS", 2)
    (tmp_path / "notes.json").write_text("not ours")
    for age, vid in ((3, "aaaaaaaaaaa"), (2, "bbbbbbbbbbb")):
        for suffix in ("html", "json", "summary.json"):
            file = tmp_path / f"{vid}.{suffix}"
            file.write_text('{"type": "done"}')
            os.utime(file, (time.time() - age * 86400,) * 2)
    host.save_result("ccccccccccc", {"type": "done", "summary": "new"})
    assert host.load_result("ccccccccccc")["summary"] == "new"
    assert host.load_result("bbbbbbbbbbb")["type"] == "done"
    assert host.load_result("aaaaaaaaaaa") == {"type": "none"}
    assert not list(tmp_path.glob("aaaaaaaaaaa*"))
    assert (tmp_path / "notes.json").exists()
