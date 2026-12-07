// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

/**
 * @packageDocumentation
 */

import type { JupyterFrontEndPlugin } from '@jupyterlab/application';
import { INotebookTracker, NotebookActions } from '@jupyterlab/notebook';
import { ITranslator } from '@jupyterlab/translation';
import type { MissingPackageInstaller } from './missingpackages';

/**
 * Installs a missing recognised package when a notebook cell imports it.
 */
const plugin: JupyterFrontEndPlugin<void> = {
  id: '@jupyterlab/missing-package-extension:plugin',
  description: 'Installs a missing package when a notebook cell imports it.',
  requires: [INotebookTracker, ITranslator],
  autoStart: true,
  activate: (_app, tracker: INotebookTracker, translator: ITranslator) => {
    const trans = translator.load('jupyterlab');
    let installer: Promise<MissingPackageInstaller> | null = null;
    NotebookActions.executed.connect((_, args) => {
      // Loaded on the first failed run, not at start-up.
      installer ??= import('./missingpackages').then(
        ({ MissingPackageInstaller }) =>
          new MissingPackageInstaller({ tracker, trans })
      );
      void installer.then(handler => handler.handle(args));
    });
  }
};

export default plugin;
