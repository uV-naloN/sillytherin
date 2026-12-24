"""Application error base, error codes, and workspace error types."""

from dataclasses import dataclass


class SillytherinError(Exception):
    """A failure sillytherin raises on purpose, as opposed to a bug or a library error."""


class ErrorCode:
    """Error codes returned to the panel and the model."""

    NOT_FOUND = "NOT_FOUND"  # unknown project or cell id
    STALE = "STALE"  # the panel's version is out of date
    TOO_LARGE = "TOO_LARGE"  # cell source over 100 KB
    BAD_TYPE = "BAD_TYPE"  # cell type is not code or markdown
    BAD_NAME = "BAD_NAME"  # project name can't become a valid id
    BAD_PAYLOAD = "BAD_PAYLOAD"  # missing or wrongly typed action field
    NOT_CODE = "NOT_CODE"  # tried to run a note
    KERNEL_DEAD = "KERNEL_DEAD"  # the kernel container crashed
    KERNEL_UNAVAILABLE = "KERNEL_UNAVAILABLE"  # Docker isn't running
    # dataset downloads
    BAD_REF = "BAD_REF"  # empty or malformed dataset ref, or a URL on another host
    UNSUPPORTED_SOURCE = (
        "UNSUPPORTED_SOURCE"  # a catalog without a file API (Kaggle, DataCite)
    )
    NOT_PUBLIC = "NOT_PUBLIC"  # gated / private Hugging Face, restricted Zenodo
    NO_FILES = "NO_FILES"  # the file filter matched nothing, or the record has no files
    TOO_MANY_FILES = "TOO_MANY_FILES"  # more than max_files in one request
    NO_SPACE = "NO_SPACE"  # not enough free disk; details carry the sizes
    BUSY = "BUSY"  # delete while the dataset is downloading
    DECLINED = "DECLINED"  # the user pressed Skip / Keep or didn't answer
    NAME_TAKEN = "NAME_TAKEN"  # a path of the download already exists in the open folder, or two files would get one name
    DOWNLOAD_FAILED = "DOWNLOAD_FAILED"  # checksum, network, stall or disk full
    NOT_PASTED = "NOT_PASTED"  # a link that isn't in any of the user's own messages
    NOT_A_FILE = "NOT_A_FILE"  # a pasted link that opens a web page
    # assistant-written dataset descriptions
    NOT_NEEDED = "NOT_NEEDED"  # the dataset already says what it is, or isn't ready
    BAD_DESCRIPTION = "BAD_DESCRIPTION"  # empty description
    LOOK_FIRST = "LOOK_FIRST"  # a download while the project has undescribed data the assistant hasn't looked at
    # workspace files
    NO_PERMISSION = "NO_PERMISSION"  # a path outside the open folder, or a folder that can't be read
    NOT_TEXT = "NOT_TEXT"  # a workspace file that isn't UTF-8 text
    BAD_RANGE = "BAD_RANGE"  # a line range that is not valid, or starts past the end or too far into the file
    # Kaggle account
    KAGGLE_SIGNIN = "KAGGLE_SIGNIN"  # connecting to Kaggle failed or was cancelled


class WorkspaceError(SillytherinError):
    """A rejected workspace action, with a code the panel can show.

    `details` carries structured data for the model, e.g. NO_SPACE sizes; `advice` tells the model what to do next and is
    never shown to the user.
    """

    def __init__(
        self,
        code: str,
        message: str,
        details: dict | None = None,
        advice: str | None = None,
    ):
        super().__init__(message)
        self.code = code
        self.message = message
        self.details = details
        self.advice = advice


@dataclass
class CellCompilationError(SillytherinError):
    """A compile rejection reported without a traceback."""

    message: str
    line_number: int | None = None
