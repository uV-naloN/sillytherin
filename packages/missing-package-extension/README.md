# @jupyterlab/missing-package-extension

Installs a missing package when a notebook cell imports it, for notebooks that run in a virtual environment.

Only the names in `RECOGNISED` (`src/packagenames.ts`) are installed. The check and the install run in the notebook's own kernel.

After a successful install the cell runs again by itself. If that run fails on another recognised package, it is installed too, up to 3 reruns in total. Any other error, or a failed install, ends it.

The cell cannot be edited while this happens. Stop (interrupt) or restarting the kernel cancels the reruns and unlocks it.
