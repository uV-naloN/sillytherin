"""Which facts may be saved without a request, judged by the user's own words."""

import pytest

from sillytherin_agent.features.memory.rules import allows_unasked_save
from tests.features.memory.conftest import DECISION, DECISION_SAID

# The source is the user's own words


def allowed(
    fact=DECISION, source=DECISION_SAID, current=DECISION_SAID, prior=(), reply=""
):
    return allows_unasked_save(
        fact,
        source,
        user_text=current,
        prior_user_messages=prior,
        previous_reply=reply,
    )


def test_the_users_words_allow_a_save():
    assert allowed() is True


def test_spacing_case_and_curly_quotes_are_ignored():
    assert allowed(source="We’re  dropping the 2019 DATA") is True


def test_not_recalling_is_not_an_opt_out():
    current = "I don't remember the exact split, but " + DECISION_SAID
    assert allowed(current=current) is True


@pytest.mark.parametrize("source", ["", " "])
def test_a_missing_source_is_refused(source):
    assert allowed(source=source) is False


def test_words_from_a_page_are_refused():
    assert allowed(current="read this page") is False


def test_an_earlier_message_is_not_a_source():
    assert allowed(current="ok", prior=(DECISION_SAID,)) is False


def test_a_reworded_source_is_refused():
    assert allowed(source="2019 data dropped") is False


@pytest.mark.parametrize(
    "opt_out",
    [
        "don't remember this, but ",
        "don’t remember this, but ",
        "you don't need to remember this, but ",
    ],
)
def test_an_opt_out_is_respected(opt_out):
    assert allowed(current=opt_out + DECISION_SAID) is False


def test_no_user_message_allows_nothing():
    assert allowed(current="") is False


# Secret values are recognized
WITH_PASSWORD = DECISION_SAID + " and my password is abc123"


def test_a_decision_beside_a_password_is_allowed():
    assert allowed(current=WITH_PASSWORD) is True


def test_a_password_length_column_is_ordinary():
    text = "password_length is a feature"
    assert allowed(text, text, text) is True


def test_a_long_file_name_is_ordinary():
    text = "use XGBoost_run_2019_v2.csv"
    assert allowed(text, text, text) is True


@pytest.mark.parametrize(
    "earlier",
    ["the password is the same as before", "use my API key to pull the 2019 data"],
)
def test_an_ordinary_password_sentence_blocks_nothing(earlier):
    assert allowed(prior=(earlier,)) is True


@pytest.mark.parametrize(
    "reply",
    ["I set the max token length to 512.", "Your API key works. Shall I continue?"],
)
def test_mentioning_a_token_or_key_blocks_nothing(reply):
    assert allowed(reply=reply) is True


def test_a_bare_password_value_is_refused():
    assert allowed("abc123", current=WITH_PASSWORD) is False


def test_a_value_before_its_label_is_refused():
    current = "use abc123 as the password"
    assert allowed("The database uses abc123", "use abc123", current) is False


def test_a_password_without_digits_is_refused():
    current = DECISION_SAID + " and my password is hunter"
    assert allowed("The database uses hunter", current=current) is False


def test_a_password_from_an_earlier_message_is_refused():
    assert allowed("The database uses abc123", prior=("my password is abc123",)) is (
        False
    )


@pytest.mark.parametrize(
    "reply", ["What is the password?", "Please enter the API key."]
)
def test_the_answer_to_a_password_question_is_refused(reply):
    assert allowed("hunter2", "hunter2", "hunter2", reply=reply) is False


@pytest.mark.parametrize(
    "key",
    [
        "hf_AbCdEfGhIjKlMnOpQrSt1234",
        "9f86d081884c7d659a2feaa0c55ad015",
        "123e4567-e89b-12d3-a456-426614174000",
    ],
)
def test_a_long_random_key_is_refused(key):
    text = "use " + key
    assert allowed(text, text, text) is False
