"""Add an optional Hub-scoped desktop inventory label without rewriting legacy IDs."""
import sqlalchemy as sa
from alembic import op

revision = "0103_client_inventory"
down_revision = "0102_merge_main_release_114"
branch_labels = None
depends_on = None


def _has_column():
    return any(c["name"] == "inventory_key" for c in sa.inspect(op.get_bind()).get_columns("client"))


def upgrade():
    if not _has_column():
        op.add_column("client", sa.Column("inventory_key", sa.String(64), nullable=True))


def downgrade():
    if _has_column():
        op.drop_column("client", "inventory_key")
