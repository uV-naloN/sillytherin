import asyncio
from unittest.mock import AsyncMock

import pytest

from sillytherin_agent.bootstrap import bind_tools, memory_bindings
from sillytherin_agent.features.chat.service.session_init import feature_toggles
from sillytherin_agent.features.memory.constants import FULL_MESSAGE
from sillytherin_agent.features.memory.exceptions import MemoryRefused
from tests.fakes.agent import PLAIN, history_of, ready_chat
from tests.fakes.scripted_chat_model import HANG, text_chunk, tool_call_chunk
from tests.features.memory.conftest import memory_for

FACT = "The target column is price."


@pytest.fixture
def memory(tmp_path, turn_services):
    turn_services.memory = memory_for(tmp_path, tmp_path / "a")
    turn_services.select_tools = bind_tools(memory_bindings(turn_services.memory))
    return turn_services.memory


def save(fact=FACT, index=0):
    return tool_call_chunk("remember", {"text": fact}, f"call-{index + 1}", index)


def notice(fact=FACT):
    return {"role": "notice", "content": f"Remembered: {fact}"}


@pytest.mark.parametrize("fact", [FACT, "The user is a biology student."])
def test_the_line_follows_the_answer(memory, scripted, run_one_turn, fact):
    scripted.scripts += [[save(fact)], [text_chunk("OK")]]
    view = AsyncMock()
    run = run_one_turn(text=f"remember {fact}", settings=view)
    assert history_of(run)[-2:] == [
        {"role": "assistant", "content": "OK"},
        notice(fact),
    ]
    view.show_remembered.assert_awaited_once_with(notice(fact)["content"])
    assert fact in memory.note_for("p1")


def test_two_facts_give_two_lines(memory, scripted, run_one_turn):
    scripted.scripts += [[save(), save("second", 1)], [text_chunk("OK")]]
    run = run_one_turn(settings=AsyncMock())
    assert history_of(run)[-2:] == [notice(), notice("second")]


def test_the_note_reaches_the_model_and_is_never_stored(
    memory, scripted, run_one_turn, turn_services
):
    memory.remember("p1", FACT)
    turn_services.datasets.take_notes = lambda session: "download ready"
    run = run_one_turn()
    assert scripted.requests[0]["messages"][-2:] == [
        {"role": "system", "content": memory.note_for("p1")},
        {"role": "system", "content": "download ready"},
    ]
    assert FACT not in str(history_of(run))


def test_a_stopped_reply_keeps_its_line(memory, scripted, run_one_turn, turn_runner):
    scripted.scripts += [[save()], [HANG]]

    async def stop(*args, **kwargs):
        task = asyncio.create_task(turn_runner(*args, **kwargs))
        async with asyncio.timeout(5):
            while len(scripted.requests) < 2 and not task.done():
                await asyncio.sleep(0.001)
            task.cancel()
            await task

    run = run_one_turn(run_reply=stop, settings=AsyncMock())
    assert history_of(run)[-1] == notice()
    assert all(entry["role"] != "tool" for entry in history_of(run))
    assert FACT in memory.note_for("p1")


def test_a_failed_reply_keeps_its_line(memory, scripted, run_one_turn):
    scripted.scripts += [[save()], [RuntimeError("failed")]]
    run = run_one_turn(settings=AsyncMock())
    assert history_of(run)[-2]["content"].startswith("Error:")
    assert history_of(run)[-1] == notice()


def test_saving_works_with_every_switch_off(memory, scripted, run_one_turn):
    run_one_turn(ready_chat(settings={"web_search": False, "notebook": False}))
    assert scripted.tool_names(0) == ["remember"]


def test_a_model_without_tools_recalls_but_cannot_save(memory, scripted, run_one_turn):
    memory.remember("p1", FACT)
    run_one_turn(ready_chat(model=PLAIN))
    assert FACT in str(scripted.requests[0]["messages"])
    assert scripted.tool_names(0) == []


def test_no_memories_sends_the_same_messages_as_before(memory, scripted, run_one_turn):
    run = run_one_turn()
    assert scripted.requests[0]["messages"] == history_of(run)[:2]
    assert [row["role"] for row in history_of(run)] == ["system", "user", "assistant"]


def test_a_refused_save_shows_no_line(memory, scripted, run_one_turn, monkeypatch):
    def full(project, text):
        raise MemoryRefused(FULL_MESSAGE)

    monkeypatch.setattr(memory, "remember", full)
    scripted.scripts += [[save()], [text_chunk("OK")]]
    run = run_one_turn(settings=AsyncMock())
    assert history_of(run)[-1]["content"] == "OK"
    assert not any(row["role"] == "notice" for row in history_of(run))


def test_the_next_reply_does_not_repeat_the_line(memory, scripted, run_one_turn):
    scripted.scripts += [[save()], [text_chunk("OK")]]
    run = run_one_turn(settings=AsyncMock())
    run_one_turn(run.chat, settings=AsyncMock())
    assert history_of(run).count(notice()) == 1


def test_the_tool_toggle_does_not_change_chat_settings(memory, scripted, run_one_turn):
    chat = ready_chat()
    before = feature_toggles(chat).copy()
    run_one_turn(chat)
    assert feature_toggles(chat) == before
