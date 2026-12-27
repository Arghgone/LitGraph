"""Fail and log any non-loopback network use in Python processes (eval --offline only)."""
import os
import sys

_OK = {None, "", "localhost", "127.0.0.1", "::1", "0.0.0.0", "::"}


def _hook(event, args):
    if event == "socket.getaddrinfo":
        host = args[0]
    elif event == "socket.connect" and isinstance(args[1], tuple):
        host = args[1][0]
    else:
        return
    if isinstance(host, bytes):
        host = host.decode("utf-8", "replace")
    if host not in _OK:
        log_path = os.environ.get("LITGRAPH_NET_LOG")
        if log_path:
            try:
                with open(log_path, "a", encoding="utf-8") as f:
                    f.write(f"{event} {host}\n")
            except Exception:
                pass
        raise OSError(f"offline test: blocked {host}")


sys.addaudithook(_hook)
