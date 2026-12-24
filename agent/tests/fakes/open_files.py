"""A JupyterLab page and a Read / Skip card for the open-file tests."""

from sillytherin_agent.features.workspace.service import PageFiles

CONFIG_TEXT = "port: 8080\n"


def _tab(given: str | dict) -> dict:
    fields = {"path": given} if isinstance(given, str) else given
    return {"state": "text", "other_drive": False} | fields


class FakePage:
    """Answers the page requests like JupyterLab and records them.

    `open` lists the tabs that match a name, as paths or as fields; `tab`, `text` and `edited` override single fields, and
    `found` the whole answer to find_open_file.
    """

    def __init__(
        self,
        path="config.yaml",
        content=CONFIG_TEXT,
        tab=None,
        text=None,
        open=(),
        found=None,
        edited=None,
    ):
        self.calls: list[tuple[str, dict]] = []
        self.files = PageFiles(self._call)
        self._path, self._content = path, content
        self._tab, self._text = tab or {}, text or {}
        self._edited = edited or {}
        self._open = [_tab(each) for each in open]
        self._found = {"tabs": self._open} if found is None else found

    @property
    def ops(self) -> list[str]:
        return [op for op, _args in self.calls]

    @property
    def text_request(self) -> dict:
        """What the page was asked in the one request for the text."""
        (args,) = [args for op, args in self.calls if op == "focused_file_text"]
        return args

    @property
    def edit_request(self) -> dict:
        """What the page was asked in the one request for a change."""
        (args,) = [args for op, args in self.calls if op == "edit_open_file"]
        return args

    async def _call(self, op, args):
        self.calls.append((op, args))
        if op == "find_open_file":
            if args["exact"] and self._open:
                return {
                    "tabs": [tab for tab in self._open if tab["path"] == args["path"]]
                }
            return self._found
        if op == "focused_file":
            return {
                "state": "text",
                "path": self._path,
                "other_drive": False,
                "last_file": self._path,
            } | self._tab
        if op == "edit_open_file":
            return {
                "state": "edited",
                "path": args["path"],
                "replaced": 1,
                "line": 1,
                "unsaved": True,
            } | self._edited
        rows = self._content.splitlines(keepends=True)
        return {
            "state": "text",
            "path": args["path"],
            "content": "".join(rows[args["start_line"] - 1 : args["end_line"]]),
            "size_bytes": len(self._content.encode()),
            "file_lines": len(rows),
            "truncated": False,
            "unsaved": False,
        } | self._text


class Approval:
    """Stands in for the Read / Skip card and records the paths it was shown for."""

    def __init__(self, answer: bool) -> None:
        self.asked: list[str] = []
        self._answer = answer

    async def __call__(self, path: str) -> bool:
        self.asked.append(path)
        return self._answer
