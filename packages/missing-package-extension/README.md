# @jupyterlab/missing-package-extension

Installs a missing package when a notebook cell imports it, for notebooks that run in a virtual environment.

Only the names in `RECOGNISED` (`src/autoinstall/packagenames.ts`) are installed. The check and the install run in the notebook's own kernel.

After a successful install the cell runs again by itself. If that run fails on another recognised package, it is installed too, up to 3 reruns in total. Any other error, or a failed install, ends it.

If the cell was part of Run All and a rerun succeeds, the cells after it that were in that Run All run next, in the notebook's current order. Only code cells below the repaired cell run, earlier cells do not run again, and a later cell that needs a package gets its own install and reruns. This applies to the Run All and Restart Kernel and Run All Cells commands; Stop, a restart, a failed install or a rerun that still fails ends it.

The cell cannot be edited while this happens. Stop (interrupt) or restarting the kernel cancels the reruns and unlocks it.

Another extension that ran a cell can wait for the outcome with the `missing-package:wait` command, given `widgetId` (the notebook panel) and `cellId`. It resolves `'gaveUp'` when the installer gave up on a missing package: the install failed, the kernel is not in a venv, or the reruns ran out. It resolves `'notRerun'` when a package was installed for a run that must not repeat, and `'none'` otherwise. It never starts an install.

A cell whose run must not repeat is marked first with the `missing-package:install-only` command, given `widgetId`, `cellId` and `on: true`. The next run of that cell installs a missing package but does not run it again. Pass `on: false` after the run to remove a mark that no run took.

## Source layout

| In `src/`         | Purpose                                                                                               |
| ----------------- | ----------------------------------------------------------------------------------------------------- |
| `index.ts`        | The two plugins: what starts them and the commands they add                                           |
| `autoinstall/`    | Install a missing package after a cell fails, then rerun the cell                                     |
| `panel/`          | The Packages sidebar: the installed list, and adding, changing and removing a package                 |
| `pypi/`           | The Browse PyPI tab: the name list, search and package details                                        |
| `kernel/`         | The Python that runs in the notebook's kernel, one file per action, each with the parser of its reply |
| `events.ts`       | Tells the panel that an automatic install ran                                                         |
| `toasts.ts`       | The messages that both plugins show                                                                   |
| `recognised.json` | Import names and the packages that provide them; the agent reads this file too, so its path is fixed  |

`autoinstall/` and `panel/` both use `kernel/` and never each other. `kernel/python.ts` holds the Python that several actions share.

## Packages panel

A second plugin, `@jupyterlab/missing-package-extension:panel`, adds a **Packages** tab to the left sidebar. It lists the packages that the current notebook's kernel can import, and says when the notebook is not using a venv, so packages cannot be changed. The list is read through the notebook's own kernel while the panel is open, and again after a cell runs or a package is installed automatically.

The header names the notebook and has a refresh button. Below it, two tabs share the space: **Installed**, with the number of packages and a box that filters them by name, and **Browse PyPI**.

In a venv notebook, the **+** button opens a form that adds a package by name, with an optional exact version. The name and version are checked in the panel and again in the kernel; installer options, addresses and file paths are not accepted. A package that is already installed is not changed. The result says which other packages changed version, and whether the notebook must be restarted; it never restarts by itself.

Each row of a venv notebook shows its actions as icons while the pointer or the keyboard focus is on it: update to the newest compatible version, change to one exact version, and remove. A package that the notebook needs in order to run is changed only after a warning is accepted. The result says which other packages moved, whether the notebook must be restarted, and whether another package's requirement is no longer met.

The remove icon uninstalls a package after a confirmation that names the installed packages that need it. It is disabled for `pip` and for a package that the notebook needs in order to run, and the kernel refuses those too. Packages that only the removed one needed stay installed. `%pip uninstall` in a cell is not affected.

The **Browse PyPI** tab lists the package names on pypi.org, A to Z, a page at a time. Jupyter Server downloads the list on first use and keeps it, so it can be up to a day old. Installs use the notebook venv's own configured index, so with a private index the two can differ.

A row on screen also shows the package's latest version and a one-line description. They are read from `https://pypi.org/pypi/<name>/json` through Jupyter Server, one package at a time, only for rows that stay on screen for a moment, and kept for an hour. If one cannot be read, that row says "Details unavailable".

Type in the search box under **Browse PyPI** to find packages by name. The text is matched against the names only, ignoring capitals and treating `-`, `_`, `.` and spaces alike. The exact name comes first, then names that start with the text, then names that contain it, each A to Z. Jupyter Server searches the name list it already keeps and sends one page at a time. The search starts when typing stops, and clearing the box brings back the A to Z list.

Each row of the PyPI list, in browse and in search, has an **Install** button when the notebook uses a venv and its packages have been read. One click installs the newest compatible version of that name, with no confirmation, the same way as adding it by name; only the name is sent. The row says "Installing…" until the installed list has been read again, then "Installed". A package that is already installed shows "Installed" instead. While any install runs, the other rows wait. Without a venv, a kernel or a read list, **Install** is off and a line above the list says why. A package can run code while it installs, and some names imitate popular ones, so the full name stays on the row.
