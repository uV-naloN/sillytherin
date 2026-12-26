# memory

Facts worth knowing in later chats, one row per fact, kept per opened folder. The assistant saves them by itself or when the user asks. Every chat in the folder gets all of its facts as one system note, which is never stored in the chat.

| File                 | Holds                                                                 |
| -------------------- | --------------------------------------------------------------------- |
| `constants.py`       | the limits, the note header, the refusal texts                        |
| `models.py`          | the `memories` table                                                  |
| `exceptions.py`      | `MemoryRefused`                                                       |
| `rules.py`           | the clean-up, the note, and which facts may be saved                  |
| `repository.py`      | the SQL: `texts(folder)`, `add(folder, text)`                         |
| `service.py`         | `MemoryService`: the folder key, the limits, safe errors              |
| `tools/remember.py`  | `remember`: the tool the model calls to save one fact                 |
| `tools/protocols.py` | what the tool needs from the running message                          |

**Folder:** the real path of the opened folder. Two paths to the same folder share its memory; a renamed or moved folder starts empty.

**Limits:** 256 facts per folder, 200 characters per fact. A full folder refuses new facts and drops nothing.

**Privacy:** facts are kept in the app's own database, readable only by your account, and are sent to the model you chose. With Langfuse tracing turned on, traces contain them too.

**Unasked saves:** the tool must quote the words of the user's latest message that the fact comes from. Repeats are skipped without a line. Recognizable passwords and keys are saved only when the user asks; a password that nothing marks as one, and personal details, are left out by the tool's instructions alone.

**Uses:** nothing. **Used by:** `bootstrap.py`. **Tests:** `tests/features/memory/`.
