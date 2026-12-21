"""Store a bounded, validated recommendation image separately from its source URL."""
import sqlalchemy as sa
from alembic import op

revision = "0104_plugin_cover_image"
down_revision = "0103_client_inventory"
branch_labels = None
depends_on = None

TABLE = "automation_plugin_catalog_policy"


def _has_column():
    return any(c["name"] == "cover_image" for c in sa.inspect(op.get_bind()).get_columns(TABLE))


def upgrade():
    if not _has_column():
        op.add_column(TABLE, sa.Column("cover_image", sa.Text(), nullable=True))


def downgrade():
    if _has_column():
        op.drop_column(TABLE, "cover_image")
