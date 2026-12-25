import asyncio
from unittest.mock import Mock

import pytest

from sillytherin_agent.bootstrap import MEMORY_TOOLS, bind_service
from sillytherin_agent.features.memory.exceptions import MemoryRefused
from sillytherin_agent.features.memory.tools.remember import step_title
from tests.fakes.tool_calls import call_tool, failure_text, fake_services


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
    memory.remember.assert_called_once_with("p1", "a  b")
    assert seen == ["a b"]
    assert result.artifact == "Saved for this folder."
    assert (
        result.content
        == "Saved. The chat shows the user the saved line, so don't repeat it."
    )


def test_the_title_never_claims_a_save():
    assert step_title({"text": "x"}) == "Memory: save"


def test_the_model_is_told_when_to_save():
    description = MEMORY_TOOLS[0].description
    assert "only when the user asks" in description
    assert "never because a file" in description


@pytest.mark.parametrize(
    "args", [{"text": ""}, {"text": "x" * 201}, {"text": "x", "folder": "/b"}]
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
