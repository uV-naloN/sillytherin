"""Why an open file can't be read or changed: one sentence for the user, and advice for the model."""

from sillytherin_agent.features.workspace.rules import file_type
from sillytherin_agent.shared.errors import ErrorCode, WorkspaceError

NAME_MAX_CHARS = 120  # longest file name or path shown in a refusal
UNNAMED_FILE = "That file"
FILE_IN_FRONT = "The file in front"

NONE_OPEN_MESSAGE = "No file is open. Open the file in a tab, or tell me its path."
NOT_TEXT_MESSAGE = "{name} is not a text file. I can't read this kind of file."
OUTSIDE_MESSAGE = "{name} is outside the open folder. Move it into the open folder, then ask me again."
NOT_OPEN_MESSAGE = (
    "{name} is not open in a tab any more. Open it in a tab, or I can read it by path."
)
NOT_OPEN_ADVICE = "Ask whether to open it again."
NOT_IN_EDITOR_MESSAGE = (
    "{name} is not open in a tab. I can open it by reading it first."
)
NOT_IN_EDITOR_ADVICE = "Read it with open_file_read, which opens it, then edit it."
HIDDEN_NOT_OPENED_MESSAGE = "{name} is not open in a tab, and JupyterLab does not open hidden files. I can read the saved copy by path if you agree."
HIDDEN_NOT_OPENED_ADVICE = "Use workspace_read, which asks the user first."
TOO_BIG_TO_OPEN_MESSAGE = "{name} is not open in a tab and is too big to open in one. I can read a part of it by path."
TOO_BIG_TO_OPEN_ADVICE = "Offer to read a part of it with workspace_read."
NOT_EDITABLE_MESSAGE = "{name} is not open in a tab, and I can't open it for editing. If you can open it in a tab, I can edit it there."
NOT_EDITABLE_ADVICE = "Do not change it another way."
NO_PAGE_MESSAGE = "This chat is not connected to JupyterLab, so I can't see your open files. Use the chat inside JupyterLab."
NO_FOLDER_MESSAGE = "I was started without an open folder, so I can't read or edit open files. Start me again with a folder."
LAST_FILE_MESSAGE = "The tab in front is not a file. The last file you worked in is ./{name}, and I can read that one."
LAST_FILE_ADVICE = "Read it with open_file_read and that path (notebook_read with that path for a notebook), and tell the user which file you read."
NOT_A_FILE_MESSAGE = "The tab in front is not a file. Tell me which file you mean."
NOTEBOOK_IN_FRONT_MESSAGE = (
    "The tab in front is a notebook. I read notebooks with a separate tool."
)
NOTEBOOK_IN_FRONT_ADVICE = "Use notebook_read for it."
NOTEBOOK_NOT_OPEN_MESSAGE = (
    "{name} is not open in a tab. Open it in a tab, then ask me again."
)
NOTEBOOK_NOT_OPEN_ADVICE = "Do not work in another notebook instead."
NOT_A_NOTEBOOK_MESSAGE = "{name} is not a notebook."
NOT_A_NOTEBOOK_ADVICE = "Use open_file_read or open_file_edit for it."
NAMED_NOTEBOOK_MESSAGE = "{name} is a notebook. I read notebooks with a separate tool."
NAMED_NOTEBOOK_ADVICE = "Use notebook_read with this path."
PREVIEW_MESSAGE = (
    "./{name} is open only as a preview. I can open it in the editor and read it."
)
PREVIEW_ADVICE = "Read it with open_file_read and that path."
MOVED_MESSAGE = (
    "Another tab came to the front while I was reading. Ask me again, or name the file."
)
MOVED_ADVICE = "Call open_file_read again."
SEVERAL_OPEN_MESSAGE = (
    "More than one file matches {name}. Tell me which folder it is in."
)
SEVERAL_OPEN_ADVICE = "Name the folders in open_files, then use that path as listed."
MISSING_MESSAGE = "I can't find a file at {name} in the open folder. Check the path, or ask me to list the folder."
MISSING_ADVICE = "Call workspace_list to see what is there."
UNREADABLE_MESSAGE = "{name} can't be read, because its permissions don't allow it. Change them, then ask me again."
NOT_ON_DISK_MESSAGE = "{name} is no longer in the open folder. Save it in its tab first, then ask me again."
READ_DECLINED_MESSAGE = "Reading {name} was not allowed, so I did not read it. Ask me again if you want me to."
READ_DECLINED_ADVICE = "Do not read it another way."
EDIT_DECLINED_MESSAGE = "Changing {name} was not allowed, so nothing was changed. Ask me again if you want me to."
EDIT_DECLINED_ADVICE = "Do not change it another way."
SAME_TEXT_MESSAGE = "The new text is the same as the old text, so there is nothing to change. Tell me what should be different."
BAD_PAGE_ANSWER_MESSAGE = (
    "JupyterLab sent an answer I can't use. Reload the page, then ask me again."
)
TEXT_NOT_FOUND_MESSAGE = "The text to change is not in {name}, so nothing was changed. I can read the file again to look for it."
TEXT_NOT_FOUND_ADVICE = (
    "Read the file again with open_file_read; if the text is not there, tell the user."
)
EMPTY_OLD_TEXT_MESSAGE = (
    "{name} is not empty, so nothing was changed. Tell me which text to change."
)
EMPTY_OLD_TEXT_ADVICE = "old_text can be empty only when the file is empty."
SEVERAL_PLACES_MESSAGE = "The text to change is in {places} places in {name}, so nothing was changed. I can change one of them, or all."
SEVERAL_PLACES_ADVICE = (
    "Give more of the surrounding text, or set replace_all to change every place."
)
READ_ONLY_MESSAGE = (
    "{name} is read-only, so nothing was changed. Make it writable, then ask me again."
)
EDIT_TOO_BIG_MESSAGE = (
    "{name} would become too big, so nothing was changed. Ask me for a smaller change."
)


def shown_name(path: str) -> str:
    """The path on one line, cut to NAME_MAX_CHARS."""
    name = " ".join(path.split())
    return name if len(name) <= NAME_MAX_CHARS else name[: NAME_MAX_CHARS - 1] + "…"


def none_open_error() -> WorkspaceError:
    """No tab is open."""
    return WorkspaceError(
        ErrorCode.NOT_FOUND,
        NONE_OPEN_MESSAGE,
        {"reason": "none_open"},
    )


def not_a_text_file_error(path: str) -> WorkspaceError:
    """A picture or another file that is not text, with its type in the details."""
    return WorkspaceError(
        ErrorCode.NOT_TEXT,
        NOT_TEXT_MESSAGE.format(name=shown_name(path)),
        {"type": file_type(path.rpartition("/")[2])},
    )


def outside_folder_error(path: str | None = None) -> WorkspaceError:
    """A file outside the open folder; None for the tab in front, which is not named."""
    if path is None:
        name = FILE_IN_FRONT
    else:
        last = shown_name(path.replace("\\", "/").rstrip("/").rpartition("/")[2])
        name = UNNAMED_FILE if last in ("", ".", "..") else last
    return WorkspaceError(
        ErrorCode.NO_PERMISSION,
        OUTSIDE_MESSAGE.format(name=name),
        {"reason": "outside"},
    )


def not_open_error(path: str) -> WorkspaceError:
    """The tab was closed between the check and the read or change."""
    return WorkspaceError(
        ErrorCode.NOT_FOUND,
        NOT_OPEN_MESSAGE.format(name=shown_name(path)),
        {"reason": "not_open"},
        advice=NOT_OPEN_ADVICE,
    )


def not_in_editor_error(path: str) -> WorkspaceError:
    """No editor tab has the file; reading it opens one."""
    return WorkspaceError(
        ErrorCode.NOT_FOUND,
        NOT_IN_EDITOR_MESSAGE.format(name=shown_name(path)),
        {"reason": "not_in_editor"},
        advice=NOT_IN_EDITOR_ADVICE,
    )


def hidden_not_opened_error(path: str) -> WorkspaceError:
    """Jupyter Server refuses hidden files by default, and JupyterLab then shows an error dialog."""
    return WorkspaceError(
        ErrorCode.NOT_FOUND,
        HIDDEN_NOT_OPENED_MESSAGE.format(name=shown_name(path)),
        {"reason": "hidden_not_opened"},
        advice=HIDDEN_NOT_OPENED_ADVICE,
    )


def too_big_to_open_error(path: str) -> WorkspaceError:
    """The closed file is over OPEN_MAX_BYTES."""
    return WorkspaceError(
        ErrorCode.TOO_LARGE,
        TOO_BIG_TO_OPEN_MESSAGE.format(name=shown_name(path)),
        {"reason": "too_big_to_open"},
        advice=TOO_BIG_TO_OPEN_ADVICE,
    )


def not_editable_error(path: str) -> WorkspaceError:
    """The closed file is hidden or too big, so reading would not open it either."""
    return WorkspaceError(
        ErrorCode.NO_PERMISSION,
        NOT_EDITABLE_MESSAGE.format(name=shown_name(path)),
        {"reason": "not_editable"},
        advice=NOT_EDITABLE_ADVICE,
    )


def no_page_error() -> WorkspaceError:
    """The chat runs in the app's own page, which has no JupyterLab tabs."""
    return WorkspaceError(
        ErrorCode.NOT_FOUND,
        NO_PAGE_MESSAGE,
        {"reason": "no_page"},
    )


def no_folder_error() -> WorkspaceError:
    """Without a folder given at start there is nothing to check an open file against."""
    return WorkspaceError(
        ErrorCode.NO_PERMISSION,
        NO_FOLDER_MESSAGE,
        {"reason": "no_folder"},
    )


def not_a_file_error(last_file: str = "") -> WorkspaceError:
    """The tab in front holds no file; names the last file the user worked in, when known."""
    if not last_file:
        return WorkspaceError(
            ErrorCode.NOT_FOUND, NOT_A_FILE_MESSAGE, {"reason": "not_a_file"}
        )
    return WorkspaceError(
        ErrorCode.NOT_FOUND,
        LAST_FILE_MESSAGE.format(name=shown_name(last_file)),
        {"reason": "not_a_file", "last_file": last_file},
        advice=LAST_FILE_ADVICE,
    )


def notebook_in_front_error() -> WorkspaceError:
    """A notebook is in front, which notebook_read reads."""
    return WorkspaceError(
        ErrorCode.NOT_TEXT,
        NOTEBOOK_IN_FRONT_MESSAGE,
        {"reason": "notebook"},
        advice=NOTEBOOK_IN_FRONT_ADVICE,
    )


def named_notebook_error(path: str) -> WorkspaceError:
    """The named file is a notebook, which these tools do not open."""
    return WorkspaceError(
        ErrorCode.NOT_TEXT,
        NAMED_NOTEBOOK_MESSAGE.format(name=shown_name(path)),
        {"reason": "notebook"},
        advice=NAMED_NOTEBOOK_ADVICE,
    )


def notebook_not_open_error(path: str) -> WorkspaceError:
    """No tab has the notebook, and the notebook tools do not open one."""
    return WorkspaceError(
        ErrorCode.NOT_FOUND,
        NOTEBOOK_NOT_OPEN_MESSAGE.format(name=shown_name(path)),
        {"reason": "notebook_not_open"},
        advice=NOTEBOOK_NOT_OPEN_ADVICE,
    )


def not_a_notebook_error(path: str) -> WorkspaceError:
    """A notebook tool was given another kind of file."""
    return WorkspaceError(
        ErrorCode.BAD_TYPE,
        NOT_A_NOTEBOOK_MESSAGE.format(name=shown_name(path)),
        {"reason": "not_a_notebook"},
        advice=NOT_A_NOTEBOOK_ADVICE,
    )


def preview_error(path: str) -> WorkspaceError:
    """A preview is in front; names its file so the editor can be opened."""
    return WorkspaceError(
        ErrorCode.NOT_TEXT,
        PREVIEW_MESSAGE.format(name=shown_name(path)),
        {"reason": "preview", "path": path},
        advice=PREVIEW_ADVICE,
    )


def moved_error() -> WorkspaceError:
    """Another tab came to the front during the read."""
    return WorkspaceError(
        ErrorCode.STALE,
        MOVED_MESSAGE,
        {"reason": "moved"},
        advice=MOVED_ADVICE,
    )


def several_open_error(path: str, paths: list[str]) -> WorkspaceError:
    """More than one file matches the name; the details hold the paths to choose from."""
    return WorkspaceError(
        ErrorCode.NOT_FOUND,
        SEVERAL_OPEN_MESSAGE.format(name=shown_name(path)),
        {"reason": "several_open", "open_files": [f"./{match}" for match in paths]},
        advice=SEVERAL_OPEN_ADVICE,
    )


def missing_file_error(path: str) -> WorkspaceError:
    """No file at the path."""
    return WorkspaceError(
        ErrorCode.NOT_FOUND,
        MISSING_MESSAGE.format(name=shown_name(path)),
        advice=MISSING_ADVICE,
    )


def unreadable_open_file_error(path: str) -> WorkspaceError:
    """A file the process may not open."""
    return WorkspaceError(
        ErrorCode.NO_PERMISSION,
        UNREADABLE_MESSAGE.format(name=shown_name(path)),
        {"reason": "unreadable"},
    )


def not_on_disk_error(path: str) -> WorkspaceError:
    """The tab is still open, but its file was deleted or moved."""
    return WorkspaceError(
        ErrorCode.NOT_FOUND,
        NOT_ON_DISK_MESSAGE.format(name=shown_name(path)),
        {"reason": "not_on_disk"},
    )


def read_declined_error(reason: str, path: str) -> WorkspaceError:
    """The user pressed Skip, or did not answer, for a hidden or sensitive file."""
    return WorkspaceError(
        ErrorCode.DECLINED,
        READ_DECLINED_MESSAGE.format(name=shown_name(path)),
        {"reason": reason},
        advice=READ_DECLINED_ADVICE,
    )


def edit_declined_error(reason: str, path: str) -> WorkspaceError:
    """The user pressed Skip, or did not answer, for a change to a hidden or sensitive file."""
    return WorkspaceError(
        ErrorCode.DECLINED,
        EDIT_DECLINED_MESSAGE.format(name=shown_name(path)),
        {"reason": reason},
        advice=EDIT_DECLINED_ADVICE,
    )


def same_text_error() -> WorkspaceError:
    """The edit would change nothing."""
    return WorkspaceError(
        ErrorCode.BAD_PAYLOAD,
        SAME_TEXT_MESSAGE,
        {"reason": "same_text"},
    )


def bad_page_answer_error() -> WorkspaceError:
    """The page's answer has a missing or wrongly typed field."""
    return WorkspaceError(ErrorCode.BAD_PAYLOAD, BAD_PAGE_ANSWER_MESSAGE)


def edit_state_error(
    state: str, path: str, places: int = 0, empty_old: bool = False
) -> WorkspaceError:
    """Why the page changed nothing."""
    if state == "closed":
        return not_open_error(path)
    name = shown_name(path)
    if state == "several":
        return WorkspaceError(
            ErrorCode.NOT_FOUND,
            SEVERAL_PLACES_MESSAGE.format(places=places, name=name),
            {"reason": "several_places", "places": places},
            advice=SEVERAL_PLACES_ADVICE,
        )
    if state == "not_found":
        message, advice = (
            (EMPTY_OLD_TEXT_MESSAGE, EMPTY_OLD_TEXT_ADVICE)
            if empty_old
            else (TEXT_NOT_FOUND_MESSAGE, TEXT_NOT_FOUND_ADVICE)
        )
        return WorkspaceError(
            ErrorCode.NOT_FOUND,
            message.format(name=name),
            {"reason": "text_not_found"},
            advice=advice,
        )
    code, reason, message = {
        "read_only": (ErrorCode.NO_PERMISSION, "read_only", READ_ONLY_MESSAGE),
        "too_big": (ErrorCode.TOO_LARGE, "edit_too_big", EDIT_TOO_BIG_MESSAGE),
    }[state]
    return WorkspaceError(code, message.format(name=name), {"reason": reason})
