"""`cached_audio_path`: re-runs use the cached WAV and never hit the network
when it exists (yt-dlp's own skip check misses it — see fetch.py)."""
from __future__ import annotations

from pathlib import Path

import pytest

from sheetydrums import fetch


def test_cached_wav_is_returned_without_downloading(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(fetch, "_CACHE_DIR", tmp_path)
    (tmp_path / "abc123.wav").write_bytes(b"RIFF")

    def no_network(url: str) -> fetch.DownloadedAudio:
        raise AssertionError("should not download when the WAV is cached")

    monkeypatch.setattr(fetch, "_download_audio", no_network)
    assert fetch.cached_audio_path("abc123", "https://youtu.be/abc123") == tmp_path / "abc123.wav"


def test_missing_wav_falls_back_to_download(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(fetch, "_CACHE_DIR", tmp_path)
    fetched = tmp_path / "abc123.wav"
    calls: list[str] = []

    def fake_download(url: str) -> fetch.DownloadedAudio:
        calls.append(url)
        fetched.write_bytes(b"RIFF")
        return fetch.DownloadedAudio(path=fetched, video_id="abc123", title=None)

    monkeypatch.setattr(fetch, "_download_audio", fake_download)
    assert fetch.cached_audio_path("abc123", "https://youtu.be/abc123") == fetched
    assert calls == ["https://youtu.be/abc123"]
