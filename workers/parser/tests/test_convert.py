from __future__ import annotations

import json
from pathlib import Path

import pytest

from lvs_parser import convert
from lvs_parser.convert import ConvertError


@pytest.fixture
def no_sleep(monkeypatch: pytest.MonkeyPatch) -> list[float]:
    slept: list[float] = []
    monkeypatch.setattr("time.sleep", slept.append)
    return slept


def test_powerpoint_start_failure_is_retried(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, no_sleep: list[float]) -> None:
    calls: list[int] = []

    def flaky(src: Path, out_dir: Path, timeout: float) -> Path:
        calls.append(1)
        if len(calls) < 3:
            raise ConvertError("PowerPoint export failed: (-2146959355, '伺服器執行失敗', None, None)")
        return out_dir / "deck.pdf"

    monkeypatch.setattr(convert, "_powerpoint_export_once", flaky)
    assert convert.powerpoint_convert_to_pdf(tmp_path / "deck.pptx", tmp_path) == tmp_path / "deck.pdf"
    assert len(calls) == 3
    assert no_sleep == list(convert.POWERPOINT_RETRY_DELAYS)


def test_powerpoint_gives_up_after_the_last_retry(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, no_sleep: list[float]) -> None:
    def broken(src: Path, out_dir: Path, timeout: float) -> Path:
        raise ConvertError("PowerPoint export failed: boom")

    monkeypatch.setattr(convert, "_powerpoint_export_once", broken)
    with pytest.raises(ConvertError, match="boom"):
        convert.powerpoint_convert_to_pdf(tmp_path / "deck.pptx", tmp_path)
    assert len(no_sleep) == len(convert.POWERPOINT_RETRY_DELAYS)


def test_powerpoint_timeout_is_not_retried(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, no_sleep: list[float]) -> None:
    calls: list[int] = []

    def slow(src: Path, out_dir: Path, timeout: float) -> Path:
        calls.append(1)
        raise ConvertError(f"PowerPoint export timed out after {timeout}s")

    monkeypatch.setattr(convert, "_powerpoint_export_once", slow)
    with pytest.raises(ConvertError, match="timed out"):
        convert.powerpoint_convert_to_pdf(tmp_path / "deck.pptx", tmp_path, timeout=1)
    assert len(calls) == 1 and no_sleep == []


def test_libreoffice_deck_export_asks_for_hidden_slides(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    targets: list[str] = []

    def fake(src: Path, out_dir: Path, target: str, timeout: float = 300) -> Path:
        targets.append(target)
        return out_dir / "deck.pdf"

    monkeypatch.setattr(convert, "soffice_convert", fake)
    convert.soffice_deck_to_pdf(tmp_path / "deck.pptx", tmp_path)
    assert targets == [convert.PDF_WITH_HIDDEN_SLIDES]
    assert "ExportHiddenSlides" in targets[0]


def test_libreoffice_without_filter_options_gets_the_plain_export(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    targets: list[str] = []

    def fake(src: Path, out_dir: Path, target: str, timeout: float = 300) -> Path:
        targets.append(target)
        if target != "pdf":
            raise ConvertError("soffice conversion to pdf failed (rc=1): unknown filter")
        return out_dir / "deck.pdf"

    monkeypatch.setattr(convert, "soffice_convert", fake)
    assert convert.soffice_deck_to_pdf(tmp_path / "deck.pptx", tmp_path) == tmp_path / "deck.pdf"
    assert targets == [convert.PDF_WITH_HIDDEN_SLIDES, "pdf"]


def test_libreoffice_timeout_is_not_tried_twice(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    calls: list[str] = []

    def slow(src: Path, out_dir: Path, target: str, timeout: float = 300) -> Path:
        calls.append(target)
        raise ConvertError(f"soffice timed out after {timeout}s")

    monkeypatch.setattr(convert, "soffice_convert", slow)
    with pytest.raises(ConvertError, match="timed out"):
        convert.soffice_deck_to_pdf(tmp_path / "deck.pptx", tmp_path, timeout=1)
    assert len(calls) == 1


def test_page_count_mismatch_never_pairs_images_by_position(monkeypatch: pytest.MonkeyPatch, tmp_path: Path, sample_pptx: Path) -> None:
    """A PDF with fewer pages than slides (hidden slides left out): every slide gets a text rendering."""
    import pymupdf

    from lvs_parser import cli

    short_pdf = tmp_path / "short.pdf"
    doc = pymupdf.open()
    doc.new_page(width=960, height=540)  # one page for a deck of several slides
    doc.save(short_pdf)
    doc.close()

    monkeypatch.setattr(cli, "powerpoint_available", lambda: False)
    monkeypatch.setattr(cli, "soffice_binary", lambda: "soffice")
    monkeypatch.setattr(cli, "soffice_version", lambda binary: "LibreOffice test")
    monkeypatch.setattr(cli, "soffice_deck_to_pdf", lambda src, out_dir, timeout=300: short_pdf)
    out = tmp_path / "out"
    manifest = json.loads(cli.parse_file(sample_pptx, out, dpi=50, thumb_width=80).read_text(encoding="utf-8"))
    assert manifest["pageCount"] > 1
    for page in manifest["pages"]:
        content = json.loads((out / page["contentPath"]).read_text(encoding="utf-8"))
        assert content["renderFidelity"] == "fallback"
    assert any("not paired by position" in w for w in manifest["meta"]["warnings"])
