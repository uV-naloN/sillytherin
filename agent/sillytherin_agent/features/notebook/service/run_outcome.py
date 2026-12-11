"""What a model-started run hands back besides text."""

from enum import Enum


class NotebookRunOutcome(Enum):
    RESTART_REQUIRED = "restart_required"
