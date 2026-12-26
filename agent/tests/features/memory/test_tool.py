import asyncio
from unittest.mock import ANY, Mock

import pytest

from sillytherin_agent import config
from sillytherin_agent.bootstrap import MEMORY_TOOLS, bind_service
from sillytherin_agent.features.memory.exceptions import MemoryRefused
from sillytherin_agent.features.memory.service import MemoryService
from sillytherin_agent.features.memory.tools.remember import step_title
from tests.fakes.tool_calls import call_tool, failure_text, fake_services
from tests.features.memory.conftest import IDEA, IDEA_SAID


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
        "p1", "a  b", requested=ANY, source_for=ANY, source="", may_save_unasked=ANY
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
