# notebook

The project notebook: editing cells, running them in a per-project Docker kernel, installing a missing package for the assistant, and showing the model what the notebook holds.

| Folder or file            | Holds                                                                                                                                                      |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `models.py`, `schemas.py` | run results, bindings, install outcomes and package notes, Docker settings and mounts; panel props and frames                                              |
| `rules/`                  | `code_check` (risky code), `repeatable` (rerunning failed calculations), `cells` (editing cells and their metadata), `packages` (which imports may install) |
| `service/`                | `NotebookService` (`notebook_service`), `outputs`, `model_context`, `recovery`, `runs`, `page_notebook` (the notebook open in the user's JupyterLab)       |
| `repository.py`           | reading and editing the notebook files in project folders                                                                                                  |
| `clients/`                | `kernels` (container per project), `docker_cli`, `installs` (pip in the container), `silent_requests` (silent requests to a running kernel), `bindings`, `output_cap` |
| `tools/`                  | `notebook_read`, `notebook_edit`, `notebook_run`, `protocols` (what the tools need), and the write rules as middleware                                     |

**Uses:** datasets, projects. **Tests:** `tests/features/notebook/`.
