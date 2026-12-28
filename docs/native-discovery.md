# Native screen discovery and device updates

A signed-in desktop can request update hints over its authenticated device
WebSocket. The Hub routes each hint to the source device and its owner.
A hint carries no instruction, transcript or credentials. For screen sharing
the desktop fetches current requests over HTTP and asks for local consent
before streaming. The Hub checks authorization and expiry separately.

## Polling and compatibility

- Screen discovery serializes requests, uses a 12-second timeout and cancels
  requests on disposal. Bursts of hints coalesce. A hint cannot bypass
  authentication or error backoff.
- Active screen polling uses a three-second interval with jitter. Idle polling
  backs off to 20 seconds, or 60 seconds after a WebSocket acknowledgment.
  Errors back off to a maximum of 60 seconds.
- A connected subscriber advertises capabilities every 15 seconds. If an
  acknowledgment is missing after five seconds or the socket closes, the
  desktop resumes the shorter polling schedule. A Hub that ignores discovery
  frames continues to work through HTTP.
- Protocol 1 supports `remote-screen`. Older desktops that also advertise the
  retired relay in the same frame retain screen discovery. The Hub ignores
  standalone relay heartbeats and stores no relay presence in memory or Redis.
  Legacy polls return no instructions. Historical receipts remain available
  to authorized devices, as described in the [Hub guide](../hub-backend/README.md).
- Protocol 2 acknowledges supported topics individually. In a cluster, a
  topic needs support from all live nodes. Incomplete membership information
  or an unavailable cluster bus keeps HTTP fallback active.

## Query boundaries

An empty screen poll performs one queue query without updating business data.
Authentication has separate last-seen throttling. The Hub filters expired
grants in SQL, returns at most 20 and fetches viewer names only for nonempty
results. Request creation cleans up to 100 expired grants per call.

## Focused validation

Run the following from the repository root with the backend environment active.

```sh
node --test client/tests/native-discovery.test.cjs client/main/remote-screen-source.test.cjs client/tests/device-history-controller.test.cjs client/tests/personal-relay-ipc.test.cjs
cd hub-backend
python -m unittest test_native_discovery tests.test_personal_conversation_relay test_remote_screen_protocol test_realtime_account_scope test_client_push_compat test_automation_inbox_push
```
