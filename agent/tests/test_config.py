import pytest

from sillytherin_agent import bootstrap, config
from sillytherin_agent.config import check_levels
from sillytherin_agent.features.workspace.service import WorkspaceFiles
from tests.conftest import override_config


def test_config_toml_loads_with_valid_levels():
    assert config.settings().effort_levels
    assert config.settings().effort_default in config.settings().effort_levels


def test_custom_labels_are_allowed():
    check_levels({"off": "No thinking", "low": "Quick", "high": "Deep"})


def test_unknown_level_is_rejected():
    with pytest.raises(ValueError, match="unknown level"):
        check_levels({"low": "Low", "turbo": "Turbo"})


def test_empty_levels_are_rejected():
    with pytest.raises(ValueError, match="empty"):
        check_levels({})


def test_setup_ok_on_supported_python_with_key():
    from sillytherin_agent.config import setup_problems

    assert setup_problems((3, 11)) == []
    assert setup_problems((3, 13)) == []


def test_setup_rejects_unsupported_python():
    from sillytherin_agent.config import setup_problems

    for version in ((3, 10), (3, 15)):
        [problem] = setup_problems(version)
        assert (
            f"Python {version[0]}.{version[1]} isn't supported" in problem
            and "scripts/setup.sh" in problem
        )


def test_the_app_starts_without_an_openrouter_key() -> None:
    # Changed: setup_problems with no key anywhere
    # Then: no key problem is reported; the Python check is unchanged (AC10)
    from sillytherin_agent.config import setup_problems

    assert setup_problems((3, 11)) == []
    assert all(
        "OPENROUTER_API_KEY" not in problem for problem in setup_problems((3, 15))
    )


# --- The limit is configurable ---


def test_default_limit_is_256_kib():
    assert config.settings().workspace_read_max_bytes == 262144


def test_workspace_section_sets_the_limit(monkeypatch, tmp_path):
    text = (config.ROOT / "config.toml").read_text()
    assert "read_max_bytes = 262144" in text
    (tmp_path / "config.toml").write_text(
        text.replace("read_max_bytes = 262144", "read_max_bytes = 1000")
    )
    monkeypatch.setattr(config, "ROOT", tmp_path)
    assert config.settings.__wrapped__().workspace_read_max_bytes == 1000


def test_bootstrap_passes_the_setting(monkeypatch, tmp_path):
    override_config(
        monkeypatch,
        workspaces_dir=tmp_path,
        kaggle_token_file=tmp_path / "account.json",
        workspace_read_max_bytes=123,
    )
    built = []

    class SpyFiles(WorkspaceFiles):
        def __init__(self, *args, **keywords):
            super().__init__(*args, **keywords)
            built.append(self)

    monkeypatch.setattr(bootstrap, "WorkspaceFiles", SpyFiles)
    bootstrap.build_app_container({})
    assert [files._read_max_bytes for files in built] == [123]


# --- The cap is configurable ---


def test_default_scan_cap_is_1_gib():
    assert config.settings().workspace_scan_max_bytes == 1_073_741_824


def test_workspace_section_sets_the_scan_cap(monkeypatch, tmp_path):
    text = (config.ROOT / "config.toml").read_text()
    assert "scan_max_bytes = 1073741824" in text
    (tmp_path / "config.toml").write_text(
        text.replace("scan_max_bytes = 1073741824", "scan_max_bytes = 5000")
    )
    monkeypatch.setattr(config, "ROOT", tmp_path)
    assert config.settings.__wrapped__().workspace_scan_max_bytes == 5000


def test_bootstrap_passes_the_scan_cap(monkeypatch, tmp_path):
    override_config(
        monkeypatch,
        workspaces_dir=tmp_path,
        kaggle_token_file=tmp_path / "account.json",
        workspace_scan_max_bytes=123,
    )
    built = []

    class SpyFiles(WorkspaceFiles):
        def __init__(self, *args, **keywords):
            super().__init__(*args, **keywords)
            built.append(self)

    monkeypatch.setattr(bootstrap, "WorkspaceFiles", SpyFiles)
    bootstrap.build_app_container({})
    assert [files._scan_max_bytes for files in built] == [123]
