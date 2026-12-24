"""Labels, caps and fixed notes for workspace listings."""

LAB_ROOT_LABEL = "."  # the root when the agent was started on JupyterLab's folder
PROJECT_ROOT_LABEL = "/work"  # the root when it lists the project's own files
SPECIAL_FILES_NOTE = (
    "Entries of kind other are special system files, not documents. Do not open or use them. "
    "Tell the user they are there and ask what they want before doing anything with them."
)
TEXT_SNIFF_BYTES = 4096  # bytes read from a file to decide whether it is text
LIST_MAX_ENTRIES = 500  # entries shown per listing; the rest are counted
ITEMS_COUNT_MAX = 1000  # entries counted inside each listed folder
READ_MAX_BYTES = 262_144  # default limit: a bigger file opens only from its start
SCAN_CHUNK_BYTES = (
    65_536  # bytes read at a time while counting lines toward a chosen start line
)
SCAN_MAX_BYTES = 1_073_741_824  # default cap on the bytes counted before the start line
PAGE_TEXT_MAX_BYTES = (
    524_288  # most text asked from the page at once, whatever read_max_bytes says
)
OPEN_MATCHES_MAX = 20  # most open tabs the page reports for one name
OPEN_MAX_BYTES = (
    10_485_760  # a bigger closed file is not opened in a tab: it could freeze the page
)
EDIT_TEXT_MAX_CHARS = 100_000  # longest old or new text of one edit
# File names that may hold secrets, compared in lower case
SENSITIVE_ENDINGS = (".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".kdbx")
SENSITIVE_STARTS = ("id_rsa", "id_dsa", "id_ecdsa", "id_ed25519")
SENSITIVE_PARTS = ("secret", "credential", "password", "token")
PATH_MAX_CHARS = 1024
PATTERN_MAX_CHARS = 200
