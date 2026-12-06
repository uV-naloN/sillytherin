"""Pure workspace rules: text sniff, name filter, inside check, text decoding."""

import json

from sillytherin_agent.features.workspace.models import WorkspaceFile
from sillytherin_agent.features.workspace.rules import (
    cut_note,
    decode_prefix,
    decode_text,
    file_to_json,
    is_inside,
    looks_like_text,
    matches_pattern,
    read_step_line,
)


def test_empty_file_is_text():
    assert looks_like_text(b"") is True


def test_utf8_with_accents_is_text():
    assert looks_like_text("café ✓".encode()) is True


def test_character_cut_at_the_sniff_limit_is_text():
    assert looks_like_text(b"a" * 4095 + "é".encode()[:1]) is True


def test_nul_byte_is_not_text():
    assert looks_like_text(b"abc\x00def") is False


def test_invalid_utf8_is_not_text():
    assert looks_like_text(b"\xff\xfe\xfa") is False


def test_pattern_ignores_case():
    assert matches_pattern("plot.PNG", "*.png") is True


def test_sibling_with_the_same_prefix_is_outside():
    assert is_inside("/w/lab", "/w/lab-old") is False


def test_decodes_utf8():
    assert decode_text("café ✓".encode()) == "café ✓"


def test_strips_a_utf8_bom():
    assert decode_text(b"\xef\xbb\xbfhi") == "hi"


def test_decoding_a_nul_byte_gives_none():
    assert decode_text(b"a\x00b") is None


def test_latin1_bytes_are_not_text():
    assert decode_text("café".encode("latin-1")) is None


# --- Cut-file rules ---


def test_decode_prefix_returns_text_and_bytes_used():
    assert decode_prefix(b"abc") == ("abc", 3)


def test_decode_prefix_holds_back_an_incomplete_character():
    assert decode_prefix("aé".encode()[:2]) == ("a", 1)


def test_cut_note_states_both_sizes():
    note = cut_note(262144, 524288000)
    assert "262,144" in note
    assert "524,288,000" in note
    assert "specific part" in note


def test_whole_file_json_has_no_cut_keys():
    shown = json.loads(file_to_json(WorkspaceFile(".", "a.txt", 3, 1, "abc")))
    assert set(shown) == {"root", "path", "kind", "size_bytes", "lines", "content"}


def test_cut_file_json_adds_three_keys():
    cut = WorkspaceFile(".", "a.txt", 900, 1, "abc", True, 100)
    shown = json.loads(file_to_json(cut))
    assert set(shown) == {
        "root",
        "path",
        "kind",
        "size_bytes",
        "lines",
        "content",
        "truncated",
        "bytes_read",
        "note",
    }
    assert shown["truncated"] is True


def test_step_line_says_cut():
    cut = WorkspaceFile(".", "big.log", 900_000, 5321, "x", True, 262144)
    assert read_step_line(cut) == "Read 5,321 lines (cut at 262,144 bytes)."


def test_decode_prefix_rejects_invalid_utf8():
    assert decode_prefix(b"a\xffb") is None


def test_decode_prefix_rejects_a_nul_byte():
    assert decode_prefix(b"a\x00b") is None
