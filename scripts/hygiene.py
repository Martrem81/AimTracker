"""Inspect reviewed source files without logging matched secrets."""

import re
import subprocess
import sys
import zipfile
from pathlib import Path


def inspect(files):
    seen = set()
    for n, data in files:
        path = Path(n)
        if (
            path.is_absolute()
            or ".." in path.parts
            or "\\" in n
            or ":" in n
            or n.lower() in seen
            or set(x.lower() for x in path.parts)
            & {".git", "node_modules", "web", ".venv", "data", "backups", "__pycache__"}
            or (
                path.suffix
                not in {
                    ".md",
                    ".ts",
                    ".tsx",
                    ".mjs",
                    ".js",
                    ".txt",
                    ".html",
                    ".py",
                    ".toml",
                    ".bat",
                    ".json",
                    ".yml",
                    ".css",
                    ".svg",
                    ".png",
                }
                and n not in {".gitignore", ".gitattributes", "LICENSE", "NOTICE"}
            )
        ):
            raise ValueError(n)
        seen.add(n.lower())
        if path.suffix == ".png":
            if (
                not n.startswith("docs/screenshots/")
                or not data.startswith(b"\x89PNG")
                or any(x in data for x in (b"eXIf", b"tEXt", b"iTXt", b"zTXt"))
            ):
                raise ValueError(n)
            continue
        text = data.decode("utf-8-sig")
        if "\0" in text or re.search(
            r"(?i)[a-z]:[/\\]+Users[/\\]+[^/\\\s]+|-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:ghp_|sk-proj-|github_pat_)[\w-]{20,}|Bearer [a-z0-9._-]{30,}",
            text,
        ):
            raise ValueError(n)
    if not seen:
        raise ValueError("no files")
    print(len(seen), "source files inspected")


if __name__ == "__main__":
    if len(sys.argv) > 1:
        with zipfile.ZipFile(sys.argv[1]) as z:
            inspect((i.filename, z.read(i)) for i in z.infolist() if not i.is_dir())
    else:
        names = subprocess.check_output(["git", "ls-files", "-z"]).decode().split("\0")
        inspect((n, Path(n).read_bytes()) for n in names if n)
