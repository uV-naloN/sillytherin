# @jupyterlab/missing-package-extension

Installs a missing package when a notebook cell imports it, for notebooks that run in a virtual environment.

Only the names in `RECOGNISED` (`src/packagenames.ts`) are installed. The check and the install run in the notebook's own kernel.

> Scaffold: the install logic is not implemented yet.
