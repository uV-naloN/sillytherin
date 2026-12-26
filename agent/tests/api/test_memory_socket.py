"""Memory across tabs, restarts and reopened chats on a shared database."""

from contextlib import contextmanager
from functools import partial

import pytest
from starlette.testclient import TestClient

from sillytherin_agent.api.app import ServerSettings, create_app
from sillytherin_agent.api.broadcast.chat_list import ChatListRegistry
from sillytherin_agent.api.chats.sessions import ChatSessions
from sillytherin_agent.bootstrap import AppContainer, build_turn_services
from sillytherin_agent.db import engine as db
from sillytherin_agent.features.chat.service.turn import run_turn
from sillytherin_agent.features.chat_history.service import ChatHistoryService
from sillytherin_agent.features.memory.repository import SqlMemories
from sillytherin_agent.features.memory.service import MemoryService
from sillytherin_agent.features.projects.service import session_project
from sillytherin_agent.features.provider_keys.repository import SqlProviderKeys
from sillytherin_agent.features.workspace.service import WorkspaceFiles
from sillytherin_agent.shared.clock import utc_now
from tests.fakes.app import OWN_PAGE, PORT, events_until, open_tab, send_message
from tests.fakes.scripted_chat_model import reasoning_chunk, text_chunk, tool_call_chunk
from tests.features.chat_history.test_reopen_chat import open_saved_tab
from tests.features.memory.conftest import IDEA, IDEA_SAID

FACT = "The target column is price."


@pytest.fixture
def app_on(services, saved_chats, title_writer, model, tmp_path):
    @contextmanager
    def opened(name):
        folder = tmp_path / name
        folder.mkdir(exist_ok=True)
        files = WorkspaceFiles(services.root, folder)
        memory = MemoryService(
            SqlMemories(services.root, utc_now),
            lambda project: files.root_for(project).path,
            services.actions.provider_keys.contains_saved_key,
        )
        turn = build_turn_services(
            notebook=services.notebook,
            datasets=services.datasets,
            project_for=partial(session_project, root=services.root),
            kaggle_status=services.actions.kaggle_account.status,
            looked=services.actions.looked,
            openrouter_key=partial(
                services.actions.provider_keys.key_for, "openrouter"
            ),
            search=services.actions.search,
            workspace=files,
            memory=memory,
        )
        sessions = ChatSessions(
            services.actions,
            partial(run_turn, services=turn),
            grace_seconds=0.2,
            chat_history=ChatHistoryService(saved_chats, title_writer),
            chat_lists=ChatListRegistry(),
        )
        app = create_app(
            ServerSettings(port=PORT, page_dir=tmp_path / "page"),
            AppContainer(services.workspace, sessions),
        )
        try:
            with TestClient(app, base_url=OWN_PAGE) as client:
                yield client
        finally:
            db.close_database(services.root)

    return opened


def remember(tab, model, fact=FACT, confirmation=None):
    model.scripts += [
        [reasoning_chunk("Saving."), tool_call_chunk("remember", {"text": fact})],
        [text_chunk("OK")],
    ]
    send_message(tab, f"remember {fact}")
    events = events_until(tab, "chat.message")
    assert events[-1]["text"] == "Remembered: " + (confirmation or fact)
    return events


def ask(client, model):
    with open_tab(client) as tab:
        tab.receive_json()
        send_message(tab, "what is the target column?")
        events_until(tab, "reply.ended")
        return model.requests[-1]["messages"]


@pytest.fixture
def saved(app_on, model):
    with app_on("a") as client, open_tab(client) as tab:
        chat_id = tab.receive_json()["chat_id"]
        remember(tab, model)
    return chat_id


def test_the_page_gets_the_line_after_the_reply(app_on, model):
    with app_on("a") as client, open_tab(client) as tab:
        tab.receive_json()
        events = remember(tab, model)
        assert "reply.ended" in [event["type"] for event in events[:-1]]


def test_a_new_chat_knows_the_fact(app_on, model):
    with app_on("a") as client, open_tab(client) as tab:
        tab.receive_json()
        remember(tab, model)
        assert FACT in str(ask(client, model))


def test_the_fact_survives_a_restart(saved, app_on, model):
    with app_on("a") as client:
        assert FACT in str(ask(client, model))


def test_a_reopened_chat_shows_the_line_and_its_work(saved, app_on):
    with app_on("a") as client, open_saved_tab(client, saved, "default") as tab:
        lines = tab.receive_json()["messages"]
        assert [line["role"] for line in lines] == ["user", "assistant", "notice"]
        assert lines[2]["text"] == "Remembered: " + FACT
        assert lines[1]["group"]["label"]
        assert lines[1]["group"]["thinking"] == "Saving."


def test_a_reopened_chat_uses_the_open_folder(saved, app_on, model, services, tmp_path):
    with app_on("b") as client, open_saved_tab(client, saved, "default") as tab:
        assert tab.receive_json()["chat_id"] == saved
        remember(tab, model, "Use LightGBM.")
        assert all(
            FACT not in msg["content"]
            for msg in model.requests[-2]["messages"]
            if msg["role"] == "system"
        )
        repo = SqlMemories(services.root, utc_now)
        assert repo.texts(str(tmp_path / "b")) == ["Use LightGBM."]
        assert repo.texts(str(tmp_path / "a")) == [FACT]


def test_another_folder_does_not_know_the_fact(saved, app_on, model):
    with app_on("b") as client:
        assert FACT not in str(ask(client, model))
    with app_on("a") as client:
        assert FACT in str(ask(client, model))


@pytest.mark.parametrize("folder", ["a", "b"])
def test_password_recall_after_restart(app_on, model, folder):
    with app_on("a") as client, open_tab(client) as tab:
        tab.receive_json()
        remember(tab, model, "my password is abc123", "Password saved for this folder.")
    with app_on(folder) as client:
        assert ("abc123" in str(ask(client, model))) == (folder == "a")


@pytest.mark.parametrize(
    "fact,confirmation",
    [
        ("my password is abc123", "Password saved for this folder."),
        ("opaque.123", "Access key saved for this folder."),
        ("unknown.123", "Fact saved for this folder."),
    ],
)
def test_safe_confirmation_survives_reopening(
    app_on, model, services, monkeypatch, caplog, fact, confirmation
):
    if fact == "opaque.123":
        SqlProviderKeys(services.root, utc_now).put("exa", fact)
    if fact == "unknown.123":

        def unavailable(text):
            raise OSError(text)

        monkeypatch.setattr(
            services.actions.provider_keys, "contains_saved_key", unavailable
        )
    with app_on("a") as client, open_tab(client) as tab:
        chat_id = tab.receive_json()["chat_id"]
        remember(tab, model, fact, confirmation)
    with app_on("a") as client, open_saved_tab(client, chat_id, "default") as tab:
        messages = tab.receive_json()["messages"]
        assert [m["text"] for m in messages if m["role"] == "notice"] == [
            "Remembered: " + confirmation
        ]
        assert fact in str(ask(client, model))
    assert fact.split()[-1] not in caplog.text


# Later chats know an unasked fact


@pytest.fixture
def saved_unasked(app_on, model):
    call = tool_call_chunk("remember", {"text": IDEA, "source": IDEA_SAID})
    model.scripts += [[call], [text_chunk("OK")]]
    with app_on("a") as client, open_tab(client) as tab:
        chat_id = tab.receive_json()["chat_id"]
        send_message(tab, IDEA_SAID)
        assert events_until(tab, "chat.message")[-1]["text"] == "Remembered: " + IDEA
    return chat_id


def test_a_new_chat_knows_an_unasked_fact(saved_unasked, app_on, model):
    with app_on("a") as client:
        assert IDEA in str(ask(client, model))


def test_a_reopened_chat_shows_the_unasked_line(saved_unasked, app_on):
    with (
        app_on("a") as client,
        open_saved_tab(client, saved_unasked, "default") as tab,
    ):
        assert tab.receive_json()["messages"][-1]["text"] == "Remembered: " + IDEA


def test_another_folder_does_not_know_an_unasked_fact(saved_unasked, app_on, model):
    with app_on("b") as client:
        assert IDEA not in str(ask(client, model))
