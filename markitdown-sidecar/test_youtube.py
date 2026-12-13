"""Standalone tests for YouTube transcript fetching + classification.

No pytest / youtube_transcript_api / markitdown dependency — run directly:
    python3 test_youtube.py
Exits non-zero on the first failed assertion.
"""
from yt_transcript import fetch_snippets, _format_transcript


# --- fake youtube_transcript_api exceptions (classified by class __name__) ---
class IpBlocked(Exception):
    pass


class RequestBlocked(Exception):
    pass


class TranscriptsDisabled(Exception):
    pass


class NoTranscriptFound(Exception):
    pass


class _Snippet:
    def __init__(self, start, text):
        self.start = start
        self.text = text


class _Transcript:
    def __init__(self, snippets=None, lang="en", exc=None):
        self._snippets = snippets or []
        self.language_code = lang
        self._exc = exc

    def fetch(self):
        if self._exc:
            raise self._exc
        return self._snippets


class _FakeApi:
    """Configurable stand-in for YouTubeTranscriptApi."""

    def __init__(self, transcripts=None, list_exc=None, fetch_result=None, fetch_exc=None):
        self._transcripts = transcripts if transcripts is not None else []
        self._list_exc = list_exc
        self._fetch_result = fetch_result
        self._fetch_exc = fetch_exc

    def list(self, video_id):
        if self._list_exc:
            raise self._list_exc
        return list(self._transcripts)

    def fetch(self, video_id, languages=None):
        if self._fetch_exc:
            raise self._fetch_exc
        return self._fetch_result or []


def test_ok_returns_snippets_via_list_loop():
    t = _Transcript(snippets=[_Snippet(0.0, "hello"), _Snippet(2.0, "world")], lang="de")
    snippets, status = fetch_snippets(_FakeApi(transcripts=[t]), "vid", [])
    assert status == "ok", status
    assert snippets == [(0.0, "hello"), (2.0, "world")], snippets


def test_list_loop_fetch_429_is_blocked_not_none():
    # transcript EXISTS (list works) but the content fetch is rate-limited (429)
    t = _Transcript(exc=IpBlocked("429"), lang="de")
    snippets, status = fetch_snippets(_FakeApi(transcripts=[t]), "vid", [])
    assert snippets == [], snippets
    assert status == "blocked", status


def test_list_call_blocked_is_blocked():
    _, status = fetch_snippets(_FakeApi(list_exc=RequestBlocked("blocked")), "vid", [])
    assert status == "blocked", status


def test_transcripts_disabled_is_none():
    _, status = fetch_snippets(_FakeApi(list_exc=TranscriptsDisabled("no captions")), "vid", [])
    assert status == "none", status


def test_empty_list_is_none():
    _, status = fetch_snippets(_FakeApi(transcripts=[]), "vid", [])
    assert status == "none", status


def test_preferred_lang_ok():
    api = _FakeApi(fetch_result=[_Snippet(1.0, "x")])
    snippets, status = fetch_snippets(api, "vid", ["en"])
    assert status == "ok", status
    assert snippets == [(1.0, "x")], snippets


def test_preferred_lang_block_short_circuits():
    _, status = fetch_snippets(_FakeApi(fetch_exc=IpBlocked("429")), "vid", ["en"])
    assert status == "blocked", status


def test_preferred_lang_miss_falls_through_to_list():
    # requested 'en' not directly available, but German exists in the list -> ok
    t = _Transcript(snippets=[_Snippet(0.0, "hallo")], lang="de")
    api = _FakeApi(transcripts=[t], fetch_exc=NoTranscriptFound("no en"))
    snippets, status = fetch_snippets(api, "vid", ["en"])
    assert status == "ok", status
    assert snippets == [(0.0, "hallo")], snippets


class AuthenticationError(Exception):
    pass


class _Fallback:
    """Records calls; returns `result` or raises `exc`."""

    def __init__(self, result=None, exc=None):
        self.calls = []
        self._result = result if result is not None else []
        self._exc = exc

    def __call__(self, video_id, yt_langs):
        self.calls.append((video_id, yt_langs))
        if self._exc:
            raise self._exc
        return self._result


def test_blocked_uses_fallback():
    fb = _Fallback(result=[(0.0, "via fallback"), (3.5, "second")])
    api = _FakeApi(fetch_exc=RequestBlocked("blocked"))
    snippets, status = fetch_snippets(api, "vid", ["de", "en"], fb)
    assert status == "ok", status
    assert snippets == [(0.0, "via fallback"), (3.5, "second")], snippets
    assert fb.calls == [("vid", ["de", "en"])], fb.calls


def test_blocked_content_fetch_uses_fallback():
    # list works, the content fetch gets 429
    t = _Transcript(exc=IpBlocked("429"), lang="de")
    fb = _Fallback(result=[(1.0, "hallo")])
    snippets, status = fetch_snippets(_FakeApi(transcripts=[t]), "vid", [], fb)
    assert status == "ok", status
    assert snippets == [(1.0, "hallo")], snippets
    assert fb.calls == [("vid", [])], fb.calls


def test_blocked_without_fallback_stays_blocked():
    _, status = fetch_snippets(_FakeApi(list_exc=IpBlocked("429")), "vid", [], None)
    assert status == "blocked", status


def test_fallback_not_called_unless_blocked():
    ok = _Transcript(snippets=[_Snippet(0.0, "direct")])
    cases = [
        (_FakeApi(transcripts=[ok]), "ok"),
        (_FakeApi(list_exc=TranscriptsDisabled("no captions")), "none"),
        (_FakeApi(transcripts=[]), "none"),
        (_FakeApi(list_exc=ValueError("boom")), "error"),
    ]
    for api, expected in cases:
        fb = _Fallback(result=[(0.0, "should not be used")])
        snippets, status = fetch_snippets(api, "vid", [], fb)
        assert status == expected, (expected, status)
        assert fb.calls == [], fb.calls
        assert ("should not be used" not in [tx for _, tx in snippets]), snippets


def test_fallback_no_transcript_is_none():
    fb = _Fallback(exc=TranscriptsDisabled("no captions"))
    snippets, status = fetch_snippets(_FakeApi(list_exc=RequestBlocked("blocked")), "vid", [], fb)
    assert (snippets, status) == ([], "none"), (snippets, status)


def test_fallback_failure_stays_blocked():
    for fb in (_Fallback(exc=AuthenticationError("token rejected")), _Fallback(result=[])):
        snippets, status = fetch_snippets(_FakeApi(list_exc=RequestBlocked("blocked")), "vid", [], fb)
        assert (snippets, status) == ([], "blocked"), (snippets, status)
        assert len(fb.calls) == 1, fb.calls


def test_format_transcript_none_timecodes_per_snippet():
    out = _format_transcript([(0.0, "a"), (65.0, "b")], "vid", "none", 0)
    assert out == "a\n\nb", out


if __name__ == "__main__":
    tests = [v for k, v in sorted(globals().items()) if k.startswith("test_") and callable(v)]
    for t in tests:
        t()
        print(f"ok - {t.__name__}")
    print(f"\n{len(tests)} passed")
