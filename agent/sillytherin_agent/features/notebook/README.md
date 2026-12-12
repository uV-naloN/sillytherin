# notebook

The project notebook: editing cells, running them in a per-project Docker kernel, installing a missing package for the assistant, and showing the model what the notebook holds.

| Folder or file            | Holds                                                                                                                                                      |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `models.py`, `schemas.py` | run results, bindings, install outcomes and package notes; panel props and frames                                              |
| `rules/`                  | `code_check` (risky code), `repeatable` (rerunning failed calculations), `cells` (editing cells and their metadata), `packages` (which imports may install) |
| `service/`                | `NotebookService` (`notebook_service`), `outputs`, `model_context`, `recovery`, `run_locks`, `run_outcome`, `page_notebook` (the notebook open in the user's JupyterLab)       |
| `repository.py`           | reading and editing the notebook files in project folders                                                                                                  |
| `clients/`                | `kernels` (the registry: one container per project), `kernel_container` (the `docker run` command, its settings and mounts), `kernel_session` (one kernel and running a cell on it), `docker_cli`, `installs` (pip in the container), `silent_requests` (silent requests to a running kernel), `bindings`, `output_limits` |
| `tools/`                  | `notebook_read`, `notebook_edit`, `notebook_run`, `protocols` (what the tools need), and `write_guards` (the write and restart rules as middleware)                                     |

**Uses:** datasets, projects. **Tests:** `tests/features/notebook/`.

**Approval in JupyterLab:** a run or correction shows the card only when the code check finds something, automatic running is off, or the cell is not the assistant's own unedited text (`PageNotebook.assistant_owns` asks the page). Any cell can still be corrected after the card.
