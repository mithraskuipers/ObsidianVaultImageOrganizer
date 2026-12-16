"""Local development server for the vault organizer.

The app is intentionally served with revalidation headers so a normal browser
refresh always checks for the latest HTML, CSS, and JavaScript. This avoids
requiring users to clear their cache or use a private window after updates.
"""
import http.server
import os
import sys
from functools import partial


class NoCacheHandler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store, no-cache, must-revalidate, max-age=0")
        self.send_header("Pragma", "no-cache")
        self.send_header("Expires", "0")
        super().end_headers()


def main():
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8000
    handler = partial(NoCacheHandler, directory=os.path.dirname(os.path.abspath(__file__)))
    # Keep the static app private to this computer. The browser accesses the
    # vault through its own file picker; other devices do not need this server.
    server = http.server.ThreadingHTTPServer(("127.0.0.1", port), handler)
    print(f"Serving Obsidian Vault Image Organizer on port {port}")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
