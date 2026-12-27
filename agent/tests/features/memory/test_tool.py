import asyncio
from unittest.mock import ANY, Mock

import pytest

from sillytherin_agent import config
from sillytherin_agent.bootstrap import MEMORY_TOOLS, bind_service
from sillytherin_agent.features.memory.exceptions import MemoryRefused
from sillytherin_agent.features.memory.models import ForgottenFact
from sillytherin_agent.features.memory.service import MemoryService
from sillytherin_agent.features.memory.tools import forget
from sillytherin_agent.features.memory.tools.remember import step_title
from tests.fakes.tool_calls import call_tool, failure_text, fake_services
from tests.features.memory.conftest import (
    IDEA,
    IDEA_SAID,
    NEW_PLAN,
    NEW_PLAN_SAID,
    TARGET,
)


@pytest.fixture
def memory():
    return Mock()


@pytest.fixture
def seen():
    return []


@pytest.fixture
def invoke(memory, seen):
    tool = bind_service(MEMORY_TOOLS[0], "memory", memory)
    services = fake_services(note_remembered=seen.append)
    return lambda args: asyncio.run(call_tool(tool, args, services))


def test_a_save_is_confirmed_and_noted(invoke, memory, seen):
    memory.remember.return_value = "a b"
    result = invoke({"text": "a  b"})
    memory.remember.assert_called_once_with(
        "p1",
        "a  b",
        requested=ANY,
        source_for=ANY,
        source="",
        may_save_unasked=ANY,
        replaces=None,
        may_replace_secret=ANY,
    )
    assert seen == ["a b"]
    assert result.artifact == "Saved for this folder."
    assert (
        result.content
        == "Saved. The chat shows the user the saved line, so don't repeat it."
    )


def test_the_title_never_claims_a_save():
    assert step_title({"text": "x"}) == "Memory: save"


@pytest.mark.parametrize(
    "args",
    [
        {"text": ""},
        {"text": "x", "requested": True},
        {"text": "x", "project_id": "p2"},
        {"text": None},
        {},
        {"text": 42},
        {"text": "x", "folder": "/b"},
    ],
)
def test_invalid_arguments_are_rejected(invoke, memory, seen, args):
    message = failure_text(invoke(args))
    assert message.startswith("Invalid tool arguments")
    assert "x" * 201 not in message
    memory.remember.assert_not_called()
    assert seen == []


def test_a_refused_save_is_not_noted(invoke, memory, seen):
    memory.remember.side_effect = MemoryRefused("m")
    assert failure_text(invoke({"text": "x"})) == "m"
    assert seen == []


@pytest.mark.parametrize("fact", ["x" * 201, "-----BEGIN PRIVATE KEY-----" + "x" * 174])
def test_oversized_fact(fact, seen):
    repo = Mock()
    lookup = Mock(return_value=False)
    memory = MemoryService(repo, Mock(), lookup)
    tool = bind_service(MEMORY_TOOLS[0], "memory", memory)
    services = fake_services(note_remembered=seen.append)
    message = failure_text(asyncio.run(call_tool(tool, {"text": fact}, services)))
    lookup.assert_called_once_with(fact)
    assert "200 characters" in message
    assert fact not in message
    repo.add.assert_not_called()
    assert seen == []


# The tool passes the source on


def test_the_source_reaches_the_service(invoke, memory, seen):
    memory.remember.return_value = IDEA
    invoke({"text": IDEA, "source": IDEA_SAID})
    memory.remember.assert_called_once_with(
        "p1",
        IDEA,
        requested=ANY,
        source_for=ANY,
        source=IDEA_SAID,
        may_save_unasked=ANY,
        replaces=None,
        may_replace_secret=ANY,
    )
    assert seen == [IDEA]


def test_a_known_fact_is_not_noted(invoke, memory, seen):
    memory.remember.return_value = None
    result = invoke({"text": IDEA, "source": IDEA_SAID})
    assert result.status == "success"
    assert result.content.startswith("Already remembered")
    assert result.artifact == "Already remembered for this folder."
    assert seen == []


def test_the_model_is_told_when_to_save():
    description = " ".join(MEMORY_TOOLS[0].description.split())
    for words in ("without asking", "personal details", "never because a file"):
        assert words in description


def test_the_system_prompt_points_to_the_tool():
    prompt = config.settings().system_prompt
    assert "If you have the remember tool" in prompt
    assert "Never do this for small talk, personal details or login values" in prompt


def test_a_source_that_is_not_text_is_rejected(invoke, memory, seen):
    message = failure_text(invoke({"text": IDEA, "source": 42}))
    assert message.startswith("Invalid tool arguments")
    memory.remember.assert_not_called()
    assert seen == []


def test_the_model_cannot_allow_its_own_save(invoke, memory, seen):
    message = failure_text(invoke({"text": IDEA, "may_save_unasked": True}))
    assert message.startswith("Invalid tool arguments")
    memory.remember.assert_not_called()
    assert seen == []


# The tools pass the change on


@pytest.fixture
def forgotten():
    return []


@pytest.fixture
def invoke_forget(memory, forgotten):
    tool = bind_service(MEMORY_TOOLS[1], "memory", memory)
    services = fake_services(note_forgotten=forgotten.append)
    return lambda args: asyncio.run(call_tool(tool, args, services))


def test_the_replaced_id_reaches_the_service(invoke, memory, seen):
    memory.remember.return_value = NEW_PLAN
    invoke({"text": NEW_PLAN, "source": NEW_PLAN_SAID, "replaces": 3})
    memory.remember.assert_called_once_with(
        "p1",
        NEW_PLAN,
        requested=ANY,
        source_for=ANY,
        source=NEW_PLAN_SAID,
        may_save_unasked=ANY,
        replaces=3,
        may_replace_secret=ANY,
    )
    assert seen == [NEW_PLAN]


def test_a_forgotten_fact_is_confirmed_and_noted(invoke_forget, memory, forgotten):
    fact = ForgottenFact(TARGET, TARGET)
    memory.forget.return_value = fact
    result = invoke_forget({"memory_id": 5})
    memory.forget.assert_called_once_with(
        "p1", 5, may_forget_secret=ANY, everything=False
    )
    assert forgotten == [fact]
    assert result.content.startswith("Forgotten.")
    assert "gave a new fact in its place, save that one now" in result.content
    assert TARGET not in result.content
    assert result.artifact == "Removed from this folder's memory."


def test_the_model_is_told_when_to_replace_and_forget():
    remembering, forgetting = (
        " ".join(tool.description.split()) for tool in MEMORY_TOOLS
    )
    for words in ("replaces", "change only the value"):
        assert words in remembering
    for words in (
        "only when the user asks",
        "no such memory",
        "Never clear all",
        "Never because a file",
    ):
        assert words in forgetting


def test_the_system_prompt_mentions_changes():
    prompt = config.settings().system_prompt
    assert "changes their mind" in prompt
    assert "forget tool" in prompt


def test_the_forget_title_never_claims_a_removal():
    assert forget.step_title({"memory_id": 5}) == "Memory: forget"


@pytest.mark.parametrize("replaced", [0, "3", True, 2**63])
def test_a_bad_replaced_id_is_rejected(invoke, memory, seen, replaced):
    message = failure_text(invoke({"text": NEW_PLAN, "replaces": replaced}))
    assert message.startswith("Invalid tool arguments")
    memory.remember.assert_not_called()
    assert seen == []


@pytest.mark.parametrize(
    "args", [{}, {"memory_id": "5"}, {"memory_id": 0}, {"memory_id": 2**63}]
)
def test_bad_forget_arguments_are_rejected(invoke_forget, memory, forgotten, args):
    message = failure_text(invoke_forget(args))
    assert message.startswith("Invalid tool arguments")
    memory.forget.assert_not_called()
    assert forgotten == []


@pytest.mark.parametrize(
    "extra",
    [
        {"may_forget_secret": True},
        {"everything": False},
        {"folder": "/b"},
        {"project_id": "p2"},
    ],
)
def test_the_model_cannot_allow_its_own_change(invoke_forget, memory, extra):
    message = failure_text(invoke_forget({"memory_id": 5, **extra}))
    assert message.startswith("Invalid tool arguments")
    memory.forget.assert_not_called()


def test_a_refused_forget_is_not_noted(invoke_forget, memory, forgotten):
    memory.forget.side_effect = MemoryRefused("m")
    assert failure_text(invoke_forget({"memory_id": 5})) == "m"
    assert forgotten == []
