"""Which facts may be saved without a request, judged by the user's own words."""

import pytest

from sillytherin_agent.features.memory.rules import (
    allows_secret_forget,
    allows_secret_replacement,
    allows_unasked_save,
    asks_to_forget_everything,
)
from tests.features.memory.conftest import (
    CONNECT,
    DECISION,
    DECISION_SAID,
    NEW_PASSWORD,
    PASSWORD,
)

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


# Which sentences forget a secret

STAGING = "The staging password is abc123"
API_KEY = "API key: abc123"


def forgets(message, secret=PASSWORD):
    return allows_secret_forget(secret, user_text=message)


def test_a_named_password_can_be_forgotten():
    assert forgets("Please forget my password") is True


def test_a_described_password_can_be_forgotten():
    assert forgets("forget the staging password", STAGING) is True


def test_no_longer_remembering_is_a_request():
    assert forgets("don't remember my password anymore") is True


def test_an_earlier_request_does_not_count():
    assert forgets("continue") is False


def test_using_a_password_is_not_forgetting_it():
    assert forgets(CONNECT) is False


def test_forgetting_something_else_keeps_the_password():
    assert forgets("forget XGBoost, use my password xyz789") is False


@pytest.mark.parametrize(
    "message",
    ["forget the production password", "forget the password for production"],
)
def test_another_password_is_not_meant(message):
    assert forgets(message, STAGING) is False


def test_dont_forget_my_password_keeps_it():
    assert forgets("don't forget my password") is False


@pytest.mark.parametrize(
    "message,secret",
    [
        ("forget my password", API_KEY),
        ("forget my password", "Use sk-example"),
        ("forget my API key", PASSWORD),
    ],
)
def test_a_password_request_does_not_mean_a_key(message, secret):
    assert forgets(message, secret) is False


@pytest.mark.parametrize(
    "message", ["forget all about XGBoost", "forget everything about XGBoost"]
)
def test_everything_about_one_topic_keeps_the_password(message):
    assert forgets(message) is False


@pytest.mark.parametrize("message", ["forget everything", "forget all my passwords"])
def test_everything_does_not_include_passwords(message):
    assert forgets(message) is False


# Which sentences ask to clear the whole memory


@pytest.mark.parametrize(
    "message",
    [
        "forget everything",
        "Please forget everything!",
        "I want you to forget everything you know",
        "forget everything you've remembered about this project",
        "forget everything, then start over",
        "forget everything except the target column",
        "delete all my memories",
        "forget all of them",
        "forget it all",
        "clear memory",
        "clear the memory",
        "wipe your memory",
        "Yes, all of them",
    ],
)
def test_clearing_the_whole_memory_is_recognized(message):
    assert asks_to_forget_everything(message) is True


@pytest.mark.parametrize(
    "message",
    [
        "forget the target column",
        "forget XGBoost and the target column",
        "forget everything about XGBoost",
        "forget everything you know about XGBoost",
        "forget all about XGBoost",
        "delete the memory about XGBoost",
        "forget that memory",
        "clear all outputs, then forget the target column",
    ],
)
def test_forgetting_some_facts_is_not_clearing_everything(message):
    assert asks_to_forget_everything(message) is False


# Which sentences replace a secret

REPLACE = "Replace my password with xyz789"


def replaces(message=REPLACE, new=NEW_PASSWORD, old=PASSWORD):
    return allows_secret_replacement(
        old, new, user_text=message, prior_user_messages=()
    )


def test_a_request_replaces_a_password():
    assert replaces() is True


def test_change_to_replaces_a_password():
    assert replaces("please change the remembered password to xyz789") is True


def test_remembering_a_new_password_replaces_it():
    new = "my new password is xyz789"
    assert replaces(f"remember {new}", new) is True


def test_a_change_of_capitals_is_a_new_password():
    message = "Replace my password with ABC123"
    assert replaces(message, "my password is ABC123") is True


def test_a_request_can_continue_with_a_task():
    assert replaces(f"{REPLACE} and connect") is True


def test_using_a_password_does_not_replace_it():
    assert replaces(CONNECT) is False


def test_another_value_is_refused():
    assert replaces(new="my password is evil1") is False


def test_another_password_is_not_replaced():
    message = "Update the production password to xyz789"
    assert replaces(message, "The staging password is xyz789", STAGING) is False


def test_a_value_with_other_capitals_is_refused():
    assert replaces(new="my password is XYZ789") is False


def test_dont_replace_is_respected():
    assert replaces("don't replace my password with xyz789") is False


def test_a_dropped_full_stop_is_refused():
    assert replaces(f"{REPLACE}.") is False


def test_a_value_of_several_words_is_refused():
    message = "Replace my password with correct horse"
    assert replaces(message, "my password is correct horse") is False


def test_other_text_cannot_replace_a_password():
    assert replaces("we use a local database now", "The database is local") is False


def test_a_password_request_does_not_replace_a_key():
    assert replaces(REPLACE, "API key: xyz789", API_KEY) is False
