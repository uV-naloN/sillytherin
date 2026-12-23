# api

The app's web server: it serves the chat page and one WebSocket per open chat, on this PC only.
It passes messages between the page and `features/`; the product rules live in `features/`.

**One message, start to end**

```
page ──> app.py ──> connection/serve.py ──> handlers/router.py ──> handlers/… ──> features/
page <── chats/outbox.py <── views/… <──────────────────────────────────────────────┘
```

| Folder            | Answers                                    | Files                                                                                                                                                                    |
| ----------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `app.py`          | How does the server start?                 | the FastAPI app, its routes and shutdown                                                                                                                                 |
| `connection/`     | What happens when a page connects?         | `guard` who may connect · `serve` one connection from start to end · `session_ready` the first message                                                                   |
| `handlers/`       | What do we do with each message?           | `router` message to function · `reply` start, stop and save a reply · `chat` the other chat messages                                                                     |
| `handlers/panel/` | What do we do with each panel action?      | `router` runs it and answers · `payloads` allowed fields · `actions` project actions · `notebook`, `projects`, `datasets`, `provider_keys`, `web_search`                 |
| `chats/`          | What is an open chat?                      | `open_chat` one chat · `sessions` all of them, by id · `outbox` sends to its page · `page_bridge` asks JupyterLab and waits · `activity` replying, waiting, idle · `ids` |
| `views/`          | How does one chat show things on its page? | `reply` answer, thinking, tool steps · `questions` ask and wait · `screen` toasts, chat list, panel, settings, sign-in · `sender` what a view sends through              |
| `broadcast/`      | How does a change reach every open chat?   | `open_chats` messages and settings · `chat_list` the sidebar · `panels` the notebook panel                                                                               |
| `messages/`       | What do the page and the server say?       | `incoming` from the page, checked strictly · `outgoing` to the page                                                                                                      |

**Imports go down this list only:** `app` → `connection` → `handlers` → `chats` → `broadcast`, `views` → `messages`.
`tests/architecture/test_import_rules.py` checks it.

**To add**

- a message from the page: its class in `messages/incoming.py` (or the feature's `schemas.py`), then a function and its entry in `handlers/chat.py`
- a panel action: its fields in `handlers/panel/payloads.py`, then its entry in the matching file of `handlers/panel/`
- a message to the page: its class in `messages/outgoing.py`, sent from a view or a handler

**Tests:** `tests/api/`.
