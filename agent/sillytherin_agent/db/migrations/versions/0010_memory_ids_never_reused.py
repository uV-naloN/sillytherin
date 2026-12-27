"""Never give the id of a removed memory to another one: other chats may still hold the old id."""

from alembic import op

revision = "0010"
down_revision = "0009"
branch_labels = None
depends_on = None


def upgrade() -> None:
    with op.batch_alter_table(
        "memories", recreate="always", table_kwargs={"sqlite_autoincrement": True}
    ):
        pass


def downgrade() -> None:
    with op.batch_alter_table(
        "memories", recreate="always", table_kwargs={"sqlite_autoincrement": False}
    ):
        pass
