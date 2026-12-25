# memory

Facts the user asked to remember, one row per fact, kept per opened folder. Every chat in the folder gets all of its facts as one system note, which is never stored in the chat.

| File                 | Holds                                                                 |
| -------------------- | --------------------------------------------------------------------- |
| `constants.py`       | the limits, the note header, the refusal texts                        |
| `models.py`          | the `memories` table                                                  |
| `exceptions.py`      | `MemoryRefused`                                                       |
| `rules.py`           | the one-line clean-up and the text of the note                        |
| `repository.py`      | the SQL: `texts(folder)`, `add(folder, text)`                         |
| `service.py`         | `MemoryService`: the folder key, the limits, safe errors              |
| `tools/remember.py`  | `remember`: the tool the model calls when the user asks               |
| `tools/protocols.py` | what the tool needs from the running message                          |

**Folder:** the real path of the opened folder. Two paths to the same folder share its memory; a renamed or moved folder starts empty.

**Limits:** 256 facts per folder, 200 characters per fact. A full folder refuses new facts and drops nothing.

**Privacy:** facts are kept in the app's own database, readable only by your account, and are sent to the model you chose. With Langfuse tracing turned on, traces contain them too. Passwords and keys are not refused.

**Uses:** nothing. **Used by:** `bootstrap.py`. **Tests:** `tests/features/memory/`.
