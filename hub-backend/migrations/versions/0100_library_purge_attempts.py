"""Record outstanding permanent deletions before touching object storage."""
import sqlalchemy as sa
from alembic import op

revision = "0100_library_purge_attempts"
down_revision = "0099_main_mcp_task_receipts"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("library_item", sa.Column("purge_attempts", sa.Integer(), nullable=True))
    op.add_column("library_item", sa.Column("purge_failure_token", sa.String(36), nullable=True))


def downgrade():
    if op.get_bind().scalar(sa.text("SELECT 1 FROM library_item WHERE purge_attempts IS NOT NULL LIMIT 1")):
        raise RuntimeError("Retry unfinished library purges before downgrading")
    op.drop_column("library_item", "purge_failure_token")
    op.drop_column("library_item", "purge_attempts")
