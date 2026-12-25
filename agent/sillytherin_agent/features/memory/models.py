"""The memories table: one row per remembered fact, keyed by the real path of the opened folder."""

from sqlalchemy import (
    CheckConstraint,
    Column,
    Integer,
    Table,
    Text,
    UniqueConstraint,
)

from sillytherin_agent.db.base import metadata
from sillytherin_agent.features.memory.constants import MEMORY_TEXT_MAX

# No foreign key: deleting a chat or a project must not delete a folder's memory
memories = Table(
    "memories",
    metadata,
    Column("pk", Integer, primary_key=True),
    Column("folder", Text, nullable=False),
    Column("text", Text, nullable=False),
    Column("created_at", Text, nullable=False),
    CheckConstraint("length(folder) >= 1", name="folder_not_empty"),
    CheckConstraint(
        f"length(text) BETWEEN 1 AND {MEMORY_TEXT_MAX}", name="text_length"
    ),
    UniqueConstraint("folder", "text"),
)
