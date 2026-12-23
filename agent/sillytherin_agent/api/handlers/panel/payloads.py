"""The fields each notebook panel action may carry, and their check."""

from __future__ import annotations

from typing import Any

from sillytherin_agent.shared.errors import ErrorCode, WorkspaceError

ActionPayload = dict[str, Any]


# Allowed payload fields per action: name -> type. Unknown fields are ignored.
FIELDS: dict[str, dict[str, type | tuple[type, ...]]] = {
    "nb_add_cell": {"version": int, "after_id": (str, type(None)), "type": str},
    "nb_update_cell": {"version": int, "cell_id": str, "source": str},
    "nb_delete_cell": {"version": int, "cell_id": str},
    "nb_move_cell": {"version": int, "cell_id": str, "direction": str},
    "nb_reorder_cell": {"version": int, "cell_id": str, "before_id": (str, type(None))},
    "nb_duplicate_cell": {"version": int, "cell_id": str},
    "nb_clear_cell_outputs": {"version": int, "cell_id": str},
    "nb_run_cell": {"version": int, "cell_id": str, "source": str},
    "nb_run_all": {"version": int},
    "nb_interrupt": {"version": int},
    "nb_restart": {"version": int},
    "nb_clear_outputs": {"version": int},
    "nb_list_projects": {},
    "nb_switch_project": {"project_id": str},
    "nb_create_project": {"name": str},
    "ds_delete": {"dataset_id": str},  # confirmed in the panel first
    "ds_cancel": {"dataset_id": str},  # stop a running or queued download
    "kg_list_my_datasets": {},  # no fields: whose datasets is never the page's choice
}


OPTIONAL = {
    ("nb_add_cell", "after_id"),
    ("nb_add_cell", "type"),
    ("nb_reorder_cell", "before_id"),
}


def read_payload(name: str, payload: object) -> ActionPayload:
    """Check the payload against FIELDS[name]; BAD_PAYLOAD if wrong. Extra fields are dropped."""
    fields = FIELDS.get(name)
    if fields is None or not isinstance(payload, dict):
        raise WorkspaceError(ErrorCode.BAD_PAYLOAD, "Bad request.")
    clean: ActionPayload = {}
    for key, kind in fields.items():
        if key not in payload:
            if (name, key) in OPTIONAL:
                continue
            raise WorkspaceError(ErrorCode.BAD_PAYLOAD, f"Missing {key}.")
        value = payload[key]
        # bool is a subclass of int; don't accept True as a version
        if not isinstance(value, kind) or (kind is int and isinstance(value, bool)):
            raise WorkspaceError(ErrorCode.BAD_PAYLOAD, f"Bad {key}.")
        clean[key] = value
    return clean
