"""The risky-code check."""

import pytest

from sillytherin_agent import config
from sillytherin_agent.features.notebook import rules as notebook_rules
from sillytherin_agent.features.notebook.rules import (
    check,
    distribution_for,
    load_recognised,
)
from sillytherin_agent.shared.errors import WorkspaceError

BASELINE = 'import pandas as pd\ndf = pd.read_csv("data.csv")\ndf.describe()'


# ---- Risk check · unit
# Baseline: Given `notebook_rules.check` · When it reads `df = pd.read_csv("data.csv"); df.describe()`


def test_normal_data_code_is_safe():
    # Demonstrates: everyday code never asks
    assert check(BASELINE) == []
    # Everyday methods that share names with risky ones
    assert (
        check(
            's = "a-b".replace("-", "_")\ndf = df.rename(columns={"a": "b"})\n%matplotlib inline'
        )
        == []
    )


def test_web_download_is_safe():
    # Demonstrates: reading the web is allowed
    assert (
        check('import requests\nhtml = requests.get("https://example.com").text') == []
    )


def test_saving_chart_in_work_dir_is_safe():
    assert (
        check(
            'import matplotlib.pyplot as plt\nplt.plot([1, 2])\nplt.savefig("a.png")\nopen("out.txt", "w").write("x")'
        )
        == []
    )


def test_danger_words_in_strings_are_safe():
    # Demonstrates: the check reads code, not text
    assert check('print("rm -rf / os.system")  # os.system("x")') == []


def test_shell_line_is_risky():
    assert check("!rm -rf data") == [notebook_rules.SHELL]
    assert check("files = !ls") == [notebook_rules.SHELL]


def test_bash_cell_magic_is_risky():
    assert check("%%bash\nrm -rf data") == [notebook_rules.SHELL]


def test_subprocess_and_os_system_are_risky():
    assert notebook_rules.SHELL in check('import subprocess\nsubprocess.run(["ls"])')
    assert notebook_rules.SHELL in check('import os\nos.system("ls")')
    assert notebook_rules.SHELL in check('from os import popen\npopen("ls")')


@pytest.mark.parametrize(
    "code",
    [
        'import os\nos.remove("a.csv")',
        'import shutil\nshutil.rmtree("data")',
        "from pathlib import Path\nPath(p).unlink()",
    ],
)
def test_deleting_files_is_risky(code):
    assert notebook_rules.DELETES in check(code)


@pytest.mark.parametrize(
    "code",
    [
        'import shutil\nshutil.move("a", "b")',
        'import os\nos.rename("a", "b")',
        'from pathlib import Path\nPath("a").rename("b")',
    ],
)
def test_moving_files_is_risky(code):
    assert notebook_rules.MOVES in check(code)


@pytest.mark.parametrize(
    "code",
    [
        'open("/etc/x", "w")',
        'open("../x", "w")',
        'open("C:\\\\x.txt", mode="a")',
        'df.to_csv("../../leak.csv")',
    ],
)
def test_write_outside_work_dir_is_risky(code):
    assert notebook_rules.WRITES_OUTSIDE in check(code)


def test_package_install_is_risky():
    assert check("%pip install requests") == [notebook_rules.INSTALLS]
    assert notebook_rules.INSTALLS in check("!pip install requests")


@pytest.mark.parametrize(
    "code",
    [
        "eval(s)",
        "exec(s)",
        '__import__("os")',
        "import importlib\nimportlib.import_module(n)",
        'getattr(os, name)("ls")',
    ],
)
def test_dynamic_code_is_risky(code):
    # Demonstrates: obfuscation is caught
    assert notebook_rules.HIDDEN_CODE in check(code)


@pytest.mark.parametrize(
    "code",
    [
        "import ctypes",
        "import os\nos.fork()",
        "import socket\ns = socket.socket()\ns.bind(('', 80))",
    ],
)
def test_low_level_access_is_risky(code):
    assert notebook_rules.LOW_LEVEL in check(code)


@pytest.mark.parametrize(
    "code",
    [
        'import requests\nrequests.post(url, data=open("data.csv").read())',
        "import requests\ns = requests.Session()\ns.put(url, data=b)",
        "import smtplib",
    ],
)
def test_upload_is_risky(code):
    assert notebook_rules.SENDS_DATA in check(code)


def test_unparseable_code_is_risky():
    # Demonstrates: unknown means ask
    assert check("def (:") == [notebook_rules.UNPARSEABLE]


def test_alias_import_is_still_caught():
    # Demonstrates: simple renames don't hide calls
    assert notebook_rules.SHELL in check('import subprocess as sp\nsp.run(["ls"])')
    assert notebook_rules.DELETES in check(
        'from shutil import rmtree as nuke\nnuke("data")'
    )


# ---- Rerun check · unit
# Baseline: Given `notebook_rules.rerun_reasons` · When it reads a CSV and draws it

DRAW = 'import seaborn as sns\ndf = pd.read_csv("a.csv")\nsns.histplot(df["x"])\nplt.show()'


def after_baseline(line: str) -> list[str]:
    return notebook_rules.rerun_reasons(f"{DRAW}\n{line}")


def test_reading_and_drawing_may_rerun():
    assert notebook_rules.rerun_reasons(DRAW) == []
    assert after_baseline("%matplotlib inline") == []


def test_changes_in_memory_may_rerun():
    assert after_baseline('df = df.drop(columns=["x"])\ndf["y"] = 1') == []


@pytest.mark.parametrize(
    "line",
    [
        'open("a.csv")',
        'open("a.csv", "rb")',
        'Path("a.csv").open()',
        "Image.open(path)",
        'gzip.open("a.gz", "rt")',
        'cur.execute("SELECT 1")',
        'con.sql("select * from t;")',
        "df.to_json()",
        "df.to_csv(index=False)",
        'json.dumps({"a": 1})',
        'os.makedirs("out", exist_ok=True)',
        "%%time\nx = 1",
        "%%timeit -n 1 -r 1\nx = 1",
    ],
)
def test_reads_that_look_like_writes(line):
    assert notebook_rules.rerun_reasons(line) == []


def test_risk_check_is_unchanged():
    assert check('df.to_csv("a.csv")') == []


def test_table_export_is_found():
    assert after_baseline('df.to_csv("a.csv")') == [notebook_rules.WRITES_FILES]


@pytest.mark.parametrize(
    "line",
    [
        'open("a", "w")',
        'open("a", mode="a")',
        'open("a", "x")',
        'open("a", "r+")',
        'open("a", mode)',
        'Path("a").open("w")',
        'Path("a").open(mode)',
        'gzip.open("a.gz", "wt")',
        'tarfile.open("a.tgz", "w:gz")',
        'zipfile.ZipFile("a.zip", "w")',
    ],
)
def test_write_mode_is_found(line):
    assert notebook_rules.rerun_reasons(line) == [notebook_rules.WRITES_FILES]


@pytest.mark.parametrize(
    "line",
    [
        'plt.savefig("a.png")',
        'np.save("a.npy", x)',
        'joblib.dump(model, "m.pkl")',
        "yaml.dump(data, stream=handle)",
        'Path("a").write_text("x")',
        'import shutil\nshutil.copy("a", "b")',
        'frame.write_parquet("a.parquet")',
        'from urllib.request import urlretrieve\nurlretrieve(url, "a.csv")',
        'archive.extractall("data")',
        "df.to_excel(writer)",
        'df.to_parquet(path="a.parquet")',
    ],
)
def test_writer_calls_are_found(line):
    assert notebook_rules.WRITES_FILES in notebook_rules.rerun_reasons(line)


def test_delete_is_found():
    assert notebook_rules.DELETES in notebook_rules.rerun_reasons(
        'import os\nos.remove("a")'
    )


def test_move_is_found():
    assert notebook_rules.MOVES in notebook_rules.rerun_reasons(
        'import os\nos.rename("a", "b")'
    )


@pytest.mark.parametrize(
    "line",
    [
        'df.to_sql("t", con)',
        "conn.commit()",
        'cur.execute("DELETE FROM t")',
        'con.sql("drop table t")',
        'collection.insert_one({"a": 1})',
        'frame.write_database("t", url)',
    ],
)
def test_database_change_is_found(line):
    assert notebook_rules.rerun_reasons(line) == [notebook_rules.CHANGES_DATABASE]


@pytest.mark.parametrize(
    "line",
    [
        "cur.execute(query)",
        'cur.execute(f"SELECT * FROM {table}")',
        'cur.execute("SELECT 1; DROP TABLE t")',
        'cur.execute("SELECT * INTO backup FROM t")',
        "pipeline.execute()",
    ],
)
def test_unreadable_query_is_found(line):
    assert notebook_rules.rerun_reasons(line) == [notebook_rules.CHANGES_DATABASE]


@pytest.mark.parametrize("code", ["%sql DELETE FROM t", "%%sql\nDELETE FROM t"])
def test_sql_magic_is_found(code):
    assert notebook_rules.CHANGES_DATABASE in notebook_rules.rerun_reasons(code)


@pytest.mark.parametrize(
    "code",
    [
        "!rm a",
        "%pip install x",
        "eval(s)",
        "import requests\nrequests.post(u)",
        "def (:",
    ],
)
def test_other_risks_still_ask(code):
    assert notebook_rules.rerun_reasons(code) != []


def test_write_inside_a_function_is_found():
    code = 'def f():\n    df.to_csv("a.csv")'
    assert notebook_rules.rerun_reasons(code) == [notebook_rules.WRITES_FILES]


@pytest.mark.parametrize(
    "code",
    [
        '%time df.to_csv("a.csv")',
        "%prun f()",
        "%%prun\nx = 1",
        "%store -r df",
        '%%time df.to_csv("a.csv")\nx = 1',
        '%%timeit -n 1 df.to_csv("a.csv")\nx = 1',
    ],
)
def test_magic_that_hides_code_is_found(code):
    assert notebook_rules.UNPARSEABLE in notebook_rules.rerun_reasons(code)


def test_corrections_still_refuse_a_file_write():
    with pytest.raises(WorkspaceError):
        notebook_rules.require_repeatable_correction("open('f', 'w')", "x = 1")


# ---- The recognised list · unit
# Baseline: distribution_for("seaborn")


def test_listed_name_gives_its_distribution():
    assert distribution_for("seaborn") == "seaborn"


@pytest.mark.parametrize(
    ("module", "distribution"),
    [
        ("sklearn", "scikit-learn"),
        ("cv2", "opencv-python"),
        ("PIL", "pillow"),
        ("yaml", "pyyaml"),
    ],
)
def test_import_name_differs_from_package(module, distribution):
    assert distribution_for(module) == distribution


def test_list_is_read_from_the_data_file(tmp_path):
    path = tmp_path / "recognised.json"
    path.write_text('{"cv2": "opencv-python"}', encoding="utf-8")
    assert load_recognised(path) == {"cv2": "opencv-python"}
    shared = load_recognised(config.settings().recognised_packages_file)
    assert len(shared) == 63 and shared["sklearn"] == "scikit-learn"


def test_unlisted_name_gives_none():
    assert distribution_for("nothere") is None


def test_submodule_gives_none():
    assert distribution_for("sklearn.linear_model") is None


@pytest.mark.parametrize(
    "text", ["", "Seaborn", "seaborn; ls", "-e", "../x", "git+https://x"]
)
def test_odd_text_gives_none(text):
    assert distribution_for(text) is None


def test_missing_file_recognises_nothing(tmp_path, caplog):
    assert load_recognised(tmp_path / "absent.json") == {}
    assert "could not be read" in caplog.text


@pytest.mark.parametrize(
    "text",
    [
        "not json",
        '["a"]',
        '{"x": 5}',
        '{"x": "a; ls"}',
        '{"a b": "c"}',
        "{}",
    ],
)
def test_invalid_file_recognises_nothing(tmp_path, caplog, text):
    path = tmp_path / "recognised.json"
    path.write_text(text, encoding="utf-8")
    assert load_recognised(path) == {}
    assert caplog.text
