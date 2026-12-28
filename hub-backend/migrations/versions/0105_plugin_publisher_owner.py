"""Record verified publisher ownership without attributing historical keys."""
import sqlalchemy as sa
from alembic import op

revision = "0105_plugin_publisher_owner"
down_revision = "0104_plugin_cover_image"
branch_labels = None
depends_on = None

TABLE = "automation_plugin_publisher_key"
INDEX = "ix_plugin_publisher_owner_org"


def upgrade():
    # Registration and publication history cannot prove which account owns a key.
    op.add_column(TABLE, sa.Column("owner_user_id", sa.String(36), nullable=True))
    op.add_column(TABLE, sa.Column("signer_kind", sa.String(16), nullable=False, server_default="legacy"))
    op.create_index(INDEX, TABLE, ["owner_user_id", "org_id"])


def downgrade():
    op.drop_index(INDEX, table_name=TABLE)
    op.drop_column(TABLE, "signer_kind")
    op.drop_column(TABLE, "owner_user_id")
