"""Private launcher worker: close the Hub when its owning launcher disappears."""
from __future__ import annotations

import argparse
import asyncio
import os
import sys
import threading


async def accept_client(accept, listener):
    # A reset during Windows AcceptEx concerns the new peer, not the listener.
    # Letting it escape closes the Hub socket while the process stays alive.
    while True:
        try:
            return await accept(listener)
        except OSError as exc:
            if getattr(exc, "winerror", None) not in (64, 10053, 10054) or listener.fileno() < 0:
                raise
            await asyncio.sleep(0.01)


def windows_loop():
    from asyncio.windows_events import IocpProactor, ProactorEventLoop

    class HubProactor(IocpProactor):
        def accept(self, listener):
            return asyncio.ensure_future(accept_client(super().accept, listener))

    loop = ProactorEventLoop(HubProactor())
    asyncio.set_event_loop(loop)
    return loop


def main():
    import uvicorn

    parser = argparse.ArgumentParser()
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--host", default="127.0.0.1",
                        help="Bind address (default: loopback only; pass a LAN IP to expose the service)")
    args = parser.parse_args()
    # Every source Hub receives encryption keys, even without managed bindings or routes.
    from app.config import get_settings
    get_settings()
    for key in tuple(os.environ):
        if key.upper().startswith("CONNECTOR_") or key.upper() in {"AUTH_SECRET", "ADMIN_PASS"}:
            del os.environ[key]
    server = uvicorn.Server(uvicorn.Config("app.main:app", host=args.host,
                                          port=args.port, access_log=False))

    def watch_launcher():
        # Only the launcher owns the pipe's write handle. EOF covers Ctrl+C,
        # failed startup, a closed console and even a forcibly killed launcher.
        # A blocking read costs no polling CPU or external dependencies.
        try:
            sys.stdin.buffer.read(1)
        finally:
            server.should_exit = True

    threading.Thread(target=watch_launcher, name="soduwork-launcher-owner", daemon=True).start()
    if sys.platform == "win32":
        with asyncio.Runner(loop_factory=windows_loop) as runner:
            runner.run(server.serve())
    else:
        server.run()


if __name__ == "__main__":
    main()
