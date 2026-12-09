"""Whether a cell's code is risky to run without asking: shell, file deletes, hidden code, sending data."""

import ast
import re

SHELL = "runs a shell command"
DELETES = "deletes files"
MOVES = "moves files"
WRITES_OUTSIDE = "writes outside the project folder"
INSTALLS = "installs packages"
HIDDEN_CODE = "runs hidden code"
LOW_LEVEL = "low-level system access"
SENDS_DATA = "sends data out"
UNPARSEABLE = "couldn't check this code"
WRITES_FILES = "creates or overwrites files"
CHANGES_DATABASE = "changes a database"

# Full names of risky calls, after resolving import aliases
CALLS = {
    "os.system": SHELL,
    "os.popen": SHELL,
    "os.posix_spawn": SHELL,
    "os.posix_spawnp": SHELL,
    "os.remove": DELETES,
    "os.unlink": DELETES,
    "os.rmdir": DELETES,
    "os.removedirs": DELETES,
    "shutil.rmtree": DELETES,
    "os.rename": MOVES,
    "os.renames": MOVES,
    "os.replace": MOVES,
    "shutil.move": MOVES,
    "eval": HIDDEN_CODE,
    "exec": HIDDEN_CODE,
    "compile": HIDDEN_CODE,
    "__import__": HIDDEN_CODE,
    "os.fork": LOW_LEVEL,
    "os.forkpty": LOW_LEVEL,
    "requests.post": SENDS_DATA,
    "requests.put": SENDS_DATA,
    "requests.patch": SENDS_DATA,
    "httpx.post": SENDS_DATA,
    "httpx.put": SENDS_DATA,
    "httpx.patch": SENDS_DATA,
}
CALL_PREFIXES = {
    "os.exec": SHELL,
    "os.spawn": SHELL,
    "subprocess.": SHELL,
    "importlib.": HIDDEN_CODE,
}
# Importing these is already risky
MODULES = {
    "subprocess": SHELL,
    "pty": SHELL,
    "ctypes": LOW_LEVEL,
    "importlib": HIDDEN_CODE,
    "smtplib": SENDS_DATA,
    "ftplib": SENDS_DATA,
}
# Methods that are risky on any object
DELETE_METHODS = {"unlink", "rmdir"}
# Methods risky only on a pathlib Path, because str.replace and DataFrame.rename are everyday code
PATH_MOVE_METHODS = {"rename", "replace"}
PATH_WRITE_METHODS = {"write_text", "write_bytes", "touch", "mkdir"}
SEND_METHODS = {"post", "put", "patch"}  # on a requests/httpx/aiohttp session
SEND_MODULES = {"requests", "httpx", "aiohttp"}
SOCKET_METHODS = {"bind", "listen"}

SHELL_CELL_MAGICS = ("%%bash", "%%sh", "%%cmd", "%%script", "%%system", "%%powershell")
SHELL_LINE_MAGICS = ("%system", "%sx", "%sc")
INSTALL_MAGICS = ("%pip", "%conda", "%mamba")
HIDDEN_MAGICS = ("%run", "%load", "%%writefile")
SHELL_ASSIGN_RE = re.compile(r"^[\w\s,\[\]()]+=\s*!")
DRIVE_RE = re.compile(r"^[A-Za-z]:")

# ---- what also stops a cell from being run again by itself ----

# Magics whose code is still checked, or that change nothing
REPEATABLE_MAGICS = ("%matplotlib", "%%time", "%%timeit", "%%capture")
SQL_MAGICS = ("%sql", "%%sql")
# A timing line with options only: a statement written there would run unchecked
TIMING_OPTIONS_RE = re.compile(r"^%%time(it)?(\s+-[a-z](\s*\d+)?|\s+--[\w-]+)*$")
# `open(path, mode)` and its look-alikes, by full name
OPENERS = {
    "open",
    "io.open",
    "codecs.open",
    "gzip.open",
    "bz2.open",
    "lzma.open",
    "tarfile.open",
    "zipfile.ZipFile",
}
FILE_MODE_RE = re.compile(r"^[rwaxbtU+]{1,4}([:|]\w*)?$")
WRITE_MODE_RE = re.compile(r"^[^:|]*[wax+]")
SAVE_METHODS = {
    "savefig",
    "save",
    "savetxt",
    "savez",
    "savez_compressed",
    "tofile",
    "imwrite",
    "touch",
    "urlretrieve",
    "extractall",
}
# These return text unless they are given somewhere to write
EXPORT_METHODS = {
    "to_csv",
    "to_excel",
    "to_parquet",
    "to_pickle",
    "to_feather",
    "to_hdf",
    "to_stata",
    "to_orc",
    "to_json",
    "to_html",
    "to_xml",
    "to_latex",
    "to_markdown",
    "to_string",
}
EXPORT_TARGETS = {
    "path",
    "path_or_buf",
    "path_or_buffer",
    "excel_writer",
    "buf",
    "fname",
}
DUMP_TARGETS = {"fp", "file", "filename", "stream"}
DATABASE_METHODS = {
    "to_sql",
    "to_gbq",
    "write_database",
    "commit",
    "insert_one",
    "insert_many",
    "update_one",
    "update_many",
    "delete_one",
    "delete_many",
}
QUERY_METHODS = {"execute", "executemany", "executescript", "exec_driver_sql", "sql"}
# One statement that only reads
READ_QUERY_RE = re.compile(
    r"^\s*(select|show|describe)\b(?!.*\binto\b)[^;]*;?\s*$", re.IGNORECASE | re.DOTALL
)


def _outside(path: str) -> bool:
    """An absolute path, a drive path, or one that climbs out with `..`."""
    parts = re.split(r"[\\/]", path)
    return path.startswith(("/", "\\")) or bool(DRIVE_RE.match(path)) or ".." in parts


def _magics(code: str, reasons: list[str]) -> str:
    """Note IPython ! and % lines, and replace them with `pass` so ast can read the rest."""
    lines = code.splitlines()
    first = lines[0].strip() if lines else ""
    if first.startswith(SHELL_CELL_MAGICS):
        reasons.append(SHELL)
        return ""
    if first.startswith(HIDDEN_MAGICS):
        reasons.append(HIDDEN_CODE)
    out = []
    for line in lines:
        stripped = line.lstrip()
        indent = line[: len(line) - len(stripped)]
        word = stripped.split(maxsplit=1)[0] if stripped else ""
        if stripped.startswith("!") or SHELL_ASSIGN_RE.match(stripped):
            reasons.append(SHELL)
            if re.search(r"!\s*(pip|conda|mamba|apt|apt-get)\b", stripped):
                reasons.append(INSTALLS)
        elif word in INSTALL_MAGICS:
            reasons.append(INSTALLS)
        elif word in SHELL_LINE_MAGICS:
            reasons.append(SHELL)
        elif word in HIDDEN_MAGICS:
            reasons.append(HIDDEN_CODE)
        elif not stripped.startswith("%"):
            out.append(line)
            continue
        out.append(indent + "pass")
    return "\n".join(out)


class _Checker(ast.NodeVisitor):
    def __init__(self):
        self.reasons: list[str] = []
        self.aliases: dict[str, str] = {}  # local name -> full dotted name
        self.modules: set[str] = set()

    def flag(self, reason: str) -> None:
        self.reasons.append(reason)

    # ---- imports ----

    def _imported(self, module: str) -> None:
        top = module.split(".")[0]
        self.modules.add(top)
        if top in MODULES:
            self.flag(MODULES[top])

    def visit_Import(self, node: ast.Import) -> None:
        for a in node.names:
            self._imported(a.name)
            self.aliases[a.asname or a.name.split(".")[0]] = (
                a.name if a.asname else a.name.split(".")[0]
            )
        self.generic_visit(node)

    def visit_ImportFrom(self, node: ast.ImportFrom) -> None:
        module = node.module or ""
        self._imported(module)
        for a in node.names:
            self.aliases[a.asname or a.name] = f"{module}.{a.name}"
        self.generic_visit(node)

    # ---- calls ----

    def full_name(self, node: ast.AST) -> str | None:
        """Dotted name of a call target with aliases resolved: sp.run -> subprocess.run."""
        if isinstance(node, ast.Name):
            return self.aliases.get(node.id, node.id)
        if isinstance(node, ast.Attribute):
            base = self.full_name(node.value)
            return f"{base}.{node.attr}" if base else None
        return None

    def is_path(self, node: ast.AST) -> bool:
        """`Path(...)`, `pathlib.Path(...)` or a name made from one."""
        if isinstance(node, ast.Call):
            name = self.full_name(node.func) or ""
            return name.split(".")[-1] in (
                "Path",
                "PurePath",
                "PosixPath",
                "WindowsPath",
            )
        return False

    def visit_Call(self, node: ast.Call) -> None:
        name = self.full_name(node.func)
        if name:
            if name in CALLS:
                self.flag(CALLS[name])
            for prefix, reason in CALL_PREFIXES.items():
                if name.startswith(prefix):
                    self.flag(reason)
            if (
                name == "getattr"
                and len(node.args) > 1
                and not isinstance(node.args[1], ast.Constant)
            ):
                self.flag(HIDDEN_CODE)
            if name == "open":
                self._check_open(node)
        if isinstance(node.func, ast.Attribute):
            method, target = node.func.attr, node.func.value
            if method in DELETE_METHODS:
                self.flag(DELETES)
            if method in PATH_MOVE_METHODS and self.is_path(target):
                self.flag(MOVES)
            if (
                method in PATH_WRITE_METHODS
                and self.is_path(target)
                and self._literal_outside(target.args[:1])
            ):
                self.flag(WRITES_OUTSIDE)
            if method in SEND_METHODS and self.modules & SEND_MODULES:
                self.flag(SENDS_DATA)
            if method in SOCKET_METHODS and "socket" in self.modules:
                self.flag(LOW_LEVEL)
            if method.startswith(("to_", "save")) and self._literal_outside(
                node.args[:1]
            ):
                self.flag(
                    WRITES_OUTSIDE
                )  # df.to_csv("/etc/x"), plt.savefig("../x.png")
        self.generic_visit(node)

    @staticmethod
    def _literal_outside(args: list[ast.AST]) -> bool:
        return (
            bool(args)
            and isinstance(args[0], ast.Constant)
            and isinstance(args[0].value, str)
            and _outside(args[0].value)
        )

    def _check_open(self, node: ast.Call) -> None:
        mode = (
            node.args[1]
            if len(node.args) > 1
            else next((k.value for k in node.keywords if k.arg == "mode"), None)
        )
        writing = (
            isinstance(mode, ast.Constant)
            and isinstance(mode.value, str)
            and any(c in mode.value for c in "wax+")
        )
        if writing and self._literal_outside(node.args[:1]):
            self.flag(WRITES_OUTSIDE)


def check(code: str) -> list[str]:
    """Reasons the code is risky, without duplicates; empty list = safe to auto-run."""
    reasons: list[str] = []
    python = _magics(code, reasons)
    try:
        tree = ast.parse(python)
    except SyntaxError:
        reasons.append(UNPARSEABLE)
    else:
        checker = _Checker()
        checker.visit(tree)
        reasons += checker.reasons
    return list(dict.fromkeys(reasons))


def _writes(mode: ast.AST) -> bool:
    """A mode that writes, or one that cannot be read from the code."""
    if isinstance(mode, ast.Constant) and isinstance(mode.value, str):
        return bool(WRITE_MODE_RE.match(mode.value))
    return True


class _RerunChecker(_Checker):
    """The risk check, plus file writes and database changes."""

    def visit_Call(self, node: ast.Call) -> None:
        name = self.full_name(node.func) or ""
        keywords = {k.arg: k.value for k in node.keywords}
        if name in OPENERS:
            mode = keywords.get("mode", node.args[1] if len(node.args) > 1 else None)
            if mode is not None and _writes(mode):
                self.flag(WRITES_FILES)
        elif name.startswith("shutil.copy") or name.endswith("urlretrieve"):
            self.flag(WRITES_FILES)
        if isinstance(node.func, ast.Attribute):
            self._check_method(node, name, keywords)
        super().visit_Call(node)

    def _check_method(
        self, node: ast.Call, name: str, keywords: dict[str | None, ast.expr]
    ) -> None:
        method, target = node.func.attr, node.func.value
        if method in DATABASE_METHODS:
            self.flag(CHANGES_DATABASE)
        elif method in QUERY_METHODS:
            query = node.args[0] if node.args else None
            if not (
                isinstance(query, ast.Constant)
                and isinstance(query.value, str)
                and READ_QUERY_RE.match(query.value)
            ):
                self.flag(CHANGES_DATABASE)
        elif (
            method in SAVE_METHODS
            or method.startswith("write_")
            or (
                method in EXPORT_METHODS
                and (node.args or EXPORT_TARGETS & set(keywords))
            )
            or (
                method == "dump"
                and (len(node.args) > 1 or DUMP_TARGETS & set(keywords))
            )
            or (
                method == "open"
                and name not in OPENERS
                and self._opens_to_write(node, target)
            )
        ):
            self.flag(WRITES_FILES)

    def _opens_to_write(self, node: ast.Call, target: ast.AST) -> bool:
        """`something.open(...)`: only a Path is sure to take the mode first."""
        mode = next((k.value for k in node.keywords if k.arg == "mode"), None)
        if self.is_path(target):
            mode = mode or (node.args[0] if node.args else None)
            return mode is not None and _writes(mode)
        return any(
            isinstance(value, ast.Constant)
            and isinstance(value.value, str)
            and FILE_MODE_RE.match(value.value)
            and _writes(value)
            for value in [*node.args[:2], mode]
        )


def _magic_reasons(code: str) -> list[str]:
    """What `_magics` skips over without a reason: SQL, and magics that run the rest of their line."""
    reasons = []
    for line in code.splitlines():
        words = line.split(maxsplit=1)
        word = words[0] if words else ""
        if word in SQL_MAGICS:
            reasons.append(CHANGES_DATABASE)
            continue
        timed = word in ("%%time", "%%timeit")
        skipped = word.startswith("%") and word not in (
            *REPEATABLE_MAGICS,
            *INSTALL_MAGICS,
            *SHELL_LINE_MAGICS,
            *SHELL_CELL_MAGICS,
            *HIDDEN_MAGICS,
        )
        if skipped or (timed and not TIMING_OPTIONS_RE.match(line.strip())):
            reasons.append(UNPARSEABLE)
    return reasons


def rerun_reasons(code: str) -> list[str]:
    """Reasons the code must not be run again without the user; empty list = may rerun."""
    reasons: list[str] = []
    python = _magics(code, reasons)
    reasons += _magic_reasons(code)
    try:
        tree = ast.parse(python)
    except SyntaxError:
        reasons.append(UNPARSEABLE)
    else:
        checker = _RerunChecker()
        checker.visit(tree)
        reasons += checker.reasons
    return list(dict.fromkeys(reasons))
