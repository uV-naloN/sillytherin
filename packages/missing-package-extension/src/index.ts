// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

/**
 * @packageDocumentation
 */

import type { JupyterFrontEndPlugin } from '@jupyterlab/application';
import { INotebookTracker, NotebookActions } from '@jupyterlab/notebook';
import { ITranslator } from '@jupyterlab/translation';
import type { MissingPackageInstaller } from './missingpackages';
import { interruptedPanel, RunLog } from './runs';

/**
 * Installs a missing recognised package when a notebook cell imports it.
 */
const plugin: JupyterFrontEndPlugin<void> = {
  id: '@jupyterlab/missing-package-extension:plugin',
  description: 'Installs a missing package when a notebook cell imports it.',
  requires: [INotebookTracker, ITranslator],
  autoStart: true,
  activate: (app, tracker: INotebookTracker, translator: ITranslator) => {
    const trans = translator.load('jupyterlab');
    let installer: Promise<MissingPackageInstaller> | null = null;
    const runs = new RunLog();
    NotebookActions.executionScheduled.connect((_, { notebook, cell }) => {
      runs.scheduled(notebook, cell);
    });
    NotebookActions.executed.connect((_, args) => {
      const failure = runs.forFailure(args);
      if (!failure) {
        return;
      }
      // Loaded on the first failed run, not at start-up.
      installer ??= import('./missingpackages').then(
        ({ MissingPackageInstaller }) =>
          new MissingPackageInstaller({ tracker, trans, runs })
      );
      void installer.then(handler => handler.handle(args, failure.run));
    });
    app.commands.commandExecuted.connect((_, command) => {
      const panelId = interruptedPanel(
        command,
        tracker.currentWidget?.id ?? null
      );
      if (panelId) {
        void installer?.then(handler => handler.stop(panelId));
      }
    });
  }
};

export default plugin;
