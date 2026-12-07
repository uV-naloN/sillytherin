"""Pure workspace rules: text sniff, name filter, inside check, text decoding."""

import json

import pytest

from sillytherin_agent.features.workspace.models import WorkspaceFile
from sillytherin_agent.features.workspace.rules import (
    bad_range_error,
    check_range,
    cut_note,
    decode_prefix,
    decode_text,
    file_to_json,
    is_inside,
    looks_like_text,
    matches_pattern,
    number_lines,
    past_end_error,
    read_step_line,
    too_far_error,
)
from sillytherin_agent.shared.errors import WorkspaceError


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


# --- Rules ---


@pytest.mark.parametrize(
    ("start", "end", "expected"),
    [
        (None, None, (1, None)),
        (5000, 5100, (5000, 5100)),
        (3, None, (3, None)),
        (None, 4, (1, 4)),
        (7, 7, (7, 7)),
    ],
)
def test_check_range_fills_the_defaults(start, end, expected):
    assert check_range(start, end) == expected


def test_ranged_json_adds_the_line_keys():
    file = WorkspaceFile(".", "a.txt", 900, 101, "x\n" * 101, start_line=5000)
    shown = json.loads(file_to_json(file))
    assert set(shown) == {
        "root",
        "path",
        "kind",
        "size_bytes",
        "lines",
        "content",
        "start_line",
        "end_line",
    }
    assert (shown["start_line"], shown["end_line"]) == (5000, 5100)
    assert shown["content"].startswith("5000: x\n5001: x\n")


@pytest.mark.parametrize(
    ("text", "first", "expected"),
    [
        ("a\nb\n", 5000, "5000: a\n5001: b\n"),
        ("a\nb", 9, "9: a\n10: b"),
        ("a\r\nb\r\n", 1, "1: a\r\n2: b\r\n"),
    ],
)
def test_number_lines_prefixes_every_line(text, first, expected):
    assert number_lines(text, first) == expected


def test_unranged_json_is_unchanged():
    whole = json.loads(file_to_json(WorkspaceFile(".", "a.txt", 3, 1, "abc")))
    cut = json.loads(
        file_to_json(WorkspaceFile(".", "a.txt", 900, 1, "abc", True, 100))
    )
    six = {"root", "path", "kind", "size_bytes", "lines", "content"}
    assert set(whole) == six
    assert whole["content"] == cut["content"] == "abc"
    assert set(cut) == six | {"truncated", "bytes_read", "note"}


def test_ranged_cut_json_names_the_last_line_and_where_to_go_on():
    cut = WorkspaceFile(".", "big.log", 900_000, 5321, "x", True, 262144, 1)
    shown = json.loads(file_to_json(cut))
    assert shown["end_line"] == 5321
    assert "5,321" in shown["note"]
    assert "262,144" in shown["note"]
    assert "start_line 5,321" in shown["note"]


def test_ranged_json_past_the_end_has_file_lines_and_a_note():
    file = WorkspaceFile(".", "a.txt", 261, 6, "x\n" * 6, False, 0, 25, 30, True)
    shown = json.loads(file_to_json(file))
    assert shown["file_lines"] == 30
    assert "ends at line 30" in shown["note"]


def test_step_line_for_a_range():
    whole = WorkspaceFile(".", "big.log", 900_000, 101, "x", start_line=5000)
    cut = WorkspaceFile(".", "big.log", 900_000, 5321, "x", True, 262144, 1)
    assert read_step_line(whole) == "Read lines 5,000 to 5,100."
    assert read_step_line(cut) == "Read lines 1 to 5,321 (cut at 262,144 bytes)."


def test_whole_file_cut_note_names_the_range_arguments():
    note = cut_note(262144, 524288000)
    assert "specific part" in note
    assert "start_line" in note
    assert "end_line" in note


def test_decode_text_can_keep_a_bom():
    assert decode_text(b"\xef\xbb\xbfa", strip_bom=False) == "\ufeffa"
    assert decode_text(b"\xef\xbb\xbfa") == "a"


@pytest.mark.parametrize(("start", "end"), [(0, 10), (-1, None), (20, 10), (None, 0)])
def test_check_range_rejects_invalid_numbers(start, end):
    with pytest.raises(WorkspaceError) as caught:
        check_range(start, end)
    assert caught.value.code == "BAD_RANGE"
    assert caught.value.details == {"reason": "invalid"}


def test_too_far_error_holds_numbers_only():
    error = too_far_error(5_000_000, 12_345_678, 1_073_741_824)
    assert error.code == "BAD_RANGE"
    assert error.details == {
        "reason": "too_far",
        "scanned_bytes": 1_073_741_824,
        "lines_counted": 12_345_678,
    }
    assert "1,073,741,824" in error.message
    assert "earlier one" in error.message


def test_range_errors_hold_numbers_only():
    past = past_end_error(100, 30)
    invalid = bad_range_error()
    assert past.details == {"reason": "past_end", "file_lines": 30}
    assert invalid.details == {"reason": "invalid"}
    assert "which part" in past.message
    assert "which part" in invalid.message
