# memory

Facts worth knowing in later chats, one row per fact, kept per opened folder. The assistant saves them by itself or when the user asks, replaces one when the user changes their mind, and forgets one on request. Every chat in the folder gets all of its facts as one system note, which is never stored in the chat.

| File                 | Holds                                                                 |
| -------------------- | --------------------------------------------------------------------- |
| `constants.py`       | the limits, the note header, the refusal texts                        |
| `models.py`          | the `memories` table, a fact with its id, a forgotten fact            |
| `exceptions.py`      | `MemoryRefused`                                                       |
| `rules.py`           | the clean-up, the note, and which facts may be saved or changed       |
| `repository.py`      | the SQL, always limited to one folder                                 |
| `service.py`         | `MemoryService`: the folder key, the limits, safe errors              |
| `tools/remember.py`  | `remember`: the tool the model calls to save or replace one fact      |
| `tools/forget.py`    | `forget`: the tool the model calls to remove one fact                 |
| `tools/protocols.py` | what the tools need from the running message                          |

**Folder:** the real path of the opened folder. Two paths to the same folder share its memory; a renamed or moved folder starts empty.

**Limits:** 256 facts per folder, 200 characters per fact. A full folder refuses new facts and drops nothing.

**Privacy:** facts are kept in the app's own database, readable only by your account, and are sent to the model you chose. With Langfuse tracing turned on, traces contain them too.

**Unasked saves:** the tool must quote the words of the user's latest message that the fact comes from. Repeats are skipped without a line. Recognizable passwords and keys are saved only when the user asks; a password that nothing marks as one, and personal details, are left out by the tool's instructions alone.

**Ids:** the model sees each fact with its id and replaces or forgets by id. An id works only in the open folder, always means one text and is never used twice: a replacement gets a new id.

**Replacing and forgetting:** the assistant decides which ordinary fact is meant, and there is no undo. The chat shows a line for each change. A password or key changes only when the user's latest message asks for that by name. "Forget everything" removes nothing: the app refuses every removal in that reply. It recognizes English wordings only.

**Uses:** nothing. **Used by:** `bootstrap.py`. **Tests:** `tests/features/memory/`.
