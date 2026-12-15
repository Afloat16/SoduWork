"""Keep equivalent migrations from the main and 1.14 histories from replaying DDL."""
from alembic import op


def record_offline_heads(*, ctx, heads, **kwargs):
    # In SQL generation mode there is no alembic_version table to query.
    ctx.opts["offline_applied_heads"] = tuple(heads)


def counterpart_applied(revision):
    ctx = op.get_context()
    heads = ctx.opts.get("offline_applied_heads")
    if heads is None:
        heads = ctx.get_current_heads()
    return any(node.revision == revision for head in heads
               for node in ctx.script.iterate_revisions(head, "base"))
