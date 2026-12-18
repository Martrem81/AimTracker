"""Transport shared by the coach API and the standalone sync client."""

import urllib.parse
import urllib.request


def validate_receiver_url(value: str) -> str:
    """Accept only HTTPS or an explicit loopback HTTP address. Never accept URL credentials."""
    if any(c.isspace() or ord(c) < 32 for c in value) or "\\" in value:
        raise ValueError("Invalid receiver URL")
    parts = urllib.parse.urlsplit(value)
    if (
        not parts.hostname
        or parts.username is not None
        or parts.password is not None
        or parts.query
        or parts.fragment
        or parts.port == 0
    ):
        raise ValueError("Invalid receiver URL")
    if parts.scheme != "https" and not (parts.scheme == "http" and parts.hostname in {"127.0.0.1", "::1", "localhost"}):
        raise ValueError("Use HTTPS or HTTP on loopback")
    return value.rstrip("/")


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def open_receiver(request: urllib.request.Request, timeout: float):
    # Query parameters on coach routes are encoded by the application.
    url = urllib.parse.urlsplit(request.full_url)
    validate_receiver_url(url._replace(query="").geturl())
    handlers = [_NoRedirect()]
    if url.hostname in {"127.0.0.1", "::1", "localhost"}:
        handlers.append(urllib.request.ProxyHandler({}))
    return urllib.request.build_opener(*handlers).open(request, timeout=timeout)
