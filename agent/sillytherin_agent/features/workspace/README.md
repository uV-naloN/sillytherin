# workspace

The folder the user works in, as the assistant sees it: the folder JupyterLab is opened on (`--workspace-dir`), or the project's own `files/` folder without it. Read-only: nothing here writes to disk.

| Folder or file              | Holds                                                                                                                                                                                                                                                                                               |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `models.py`, `constants.py` | the root, one listed entry, one listing; caps and labels                                                                                                                                                                                                                                            |
| `rules.py`                  | pure rules: which paths stay inside, name filter, text sniff, file type, the JSON and line                                                                                                                                                                                                          |
| `exceptions.py`             | every sentence of the open-file tools when they refuse: one for the user, one with advice for the model                                                                                                                                                                                             |
| `service.py`                | `WorkspaceFiles`: finds the root, lists one folder, reads one file, or a chosen line range of it (lines come back numbered; the count toward the start line stops at `scan_max_bytes`), cut from its start over `read_max_bytes` (both in `config.toml` `[workspace]`); the only file-system access |
| `tools/`                    | the `workspace_list`, `workspace_read`, `open_file_read` and `open_file_edit` LLM tools                                                                                                                                                                                                             |

`open_file_read` with a path brings that file's tab to the front, opening it in the editor when needed, before it reads. Hidden and sensitive files need the user's yes, here and in `workspace_read`.

`open_file_edit` replaces exact text in a file open in an editor tab, as one undo step. It never saves; JupyterLab's autosave may. Only hidden and sensitive files ask first, on every edit.

**Uses:** projects. **Tests:** `tests/features/workspace/`.

`WorkspaceFiles.locate_notebook` finds the open notebook that a name means, for the notebook tools. It reads nothing and never opens a closed one.
