"""Add memories: the facts the user asked to remember, per opened folder."""

import sqlalchemy as sa
from alembic import op

revision = "0009"
down_revision = "0008"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "memories",
        sa.Column("pk", sa.Integer(), nullable=False),
        sa.Column("folder", sa.Text(), nullable=False),
        sa.Column("text", sa.Text(), nullable=False),
        sa.Column("created_at", sa.Text(), nullable=False),
        sa.CheckConstraint(
            "length(folder) >= 1", name=op.f("ck_memories_folder_not_empty")
        ),
        sa.CheckConstraint(
            "length(text) BETWEEN 1 AND 200", name=op.f("ck_memories_text_length")
        ),
        sa.PrimaryKeyConstraint("pk", name=op.f("pk_memories")),
        sa.UniqueConstraint("folder", "text", name=op.f("uq_memories_folder_text")),
    )


def downgrade() -> None:
    saved_memories = op.get_bind().scalar(sa.text("SELECT count(*) FROM memories"))
    if saved_memories:
        raise RuntimeError(
            "Remove the remembered facts before downgrading; existing memories were not deleted."
        )
    op.drop_table("memories")
