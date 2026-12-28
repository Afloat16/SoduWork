"""Validate authenticated device capabilities and publish scoped wake-ups."""
import json
import time

from .cluster_bus import bus

TOPICS = frozenset({"remote-screen"})
EXTENDED_TOPICS = frozenset({"automation-inbox", "cloud-execution-sync", "conversation-projects",
                             "models", "config", "team-messages", "quota"})


def heartbeat_request(raw):
    """Validate before consuming a socket's rate-limit window."""
    if not isinstance(raw, str) or len(raw) > 512:
        return None
    try:
        value = json.loads(raw)
    except (ValueError, TypeError):
        return None
    if not isinstance(value, dict) or value.get("t") != "native-discovery" or value.get("protocol") not in (1, 2):
        return None
    topics = value.get("topics")
    # Older desktops send both names in a single v1 frame. Preserve screen
    # updates without acknowledging a standalone relay or storing a lease.
    if value["protocol"] == 1 and topics in (["remote-screen", "personal-relay"], ["personal-relay", "remote-screen"]):
        topics = ["remote-screen"]
    supported = TOPICS if value["protocol"] == 1 else EXTENDED_TOPICS
    if not isinstance(topics, list) or not topics or len(topics) > len(supported) or any(not isinstance(t, str) or t not in supported for t in topics):
        return None
    request = {"protocol": value["protocol"], "topics": list(dict.fromkeys(topics))}
    if value["protocol"] == 2 and "models" in topics and value.get("modelCatalog") == "snapshot-v1":
        request["modelCatalog"] = "snapshot-v1"
        request["needsModelCatalog"] = value.get("needsModelCatalog") is True
    return request


async def confirmed_topics(topics):
    """A new socket node alone cannot promise that old writing nodes emit hints."""
    supported = set(EXTENDED_TOPICS)
    if bus.enabled:
        if not bus.healthy:
            return []
        try:
            nodes = await bus.redis.zrangebyscore(bus.key("nodes"),
                time.time() - bus.settings.cluster_lease_seconds, "+inf")
            if not nodes:
                return []
            states = await bus.redis.mget([bus.key("state", node.decode() if isinstance(node, bytes) else str(node))
                                          for node in nodes])
            for state in states:
                if not state:
                    return []
                peer = bus.codec.decode(state)
                supported.intersection_update(peer.get("nativeDiscoveryTopics", []))
        except Exception:
            return []
    return [topic for topic in topics if topic in supported]


async def wake(device, owner, topic):
    if topic not in TOPICS | EXTENDED_TOPICS:
        return
    from ..realtime import hub
    try:
        await hub.publish(device, {"type": "native-discovery", "topic": topic}, user_id=owner)
    except Exception:
        # The committed request is authoritative and bounded polling repairs
        # a lost push, including Redis/broker failures during publication.
        pass
