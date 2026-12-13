// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

/**
 * @packageDocumentation
 */

import type { JupyterFrontEndPlugin } from '@jupyterlab/application';
import { INotebookTracker, NotebookActions } from '@jupyterlab/notebook';
import { ITranslator } from '@jupyterlab/translation';
import type { MissingPackageInstaller } from './missingpackages';
import {
  interruptedPanel,
  markInstallOnly,
  runAllPanel,
  RunLog,
  startHandling,
  waitForInstall
} from './runs';

const WAIT_COMMAND = 'missing-package:wait';
const INSTALL_ONLY_COMMAND = 'missing-package:install-only';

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
      const loaded = (installer ??= import('./missingpackages').then(
        ({ MissingPackageInstaller }) =>
          new MissingPackageInstaller({ tracker, trans, runs })
      ));
      startHandling(runs, args, () =>
        loaded.then(handler => handler.handle(args, failure.run))
      );
    });
    app.commands.addCommand(WAIT_COMMAND, {
      label: trans.__('Wait for a Missing Package Install'),
      describedBy: {
        args: {
          type: 'object',
          required: ['widgetId', 'cellId'],
          properties: {
            widgetId: {
              type: 'string',
              description: trans.__('The id of the notebook panel')
            },
            cellId: {
              type: 'string',
              description: trans.__('The id of the failed cell')
            }
          }
        }
      },
      execute: args =>
        waitForInstall(
          runs,
          id => tracker.find(panel => panel.id === id)?.content,
          args
        )
    });
    app.commands.addCommand(INSTALL_ONLY_COMMAND, {
      label: trans.__('Install a Missing Package Without Rerunning'),
      describedBy: {
        args: {
          type: 'object',
          required: ['widgetId', 'cellId', 'on'],
          properties: {
            widgetId: {
              type: 'string',
              description: trans.__('The id of the notebook panel')
            },
            cellId: {
              type: 'string',
              description: trans.__('The id of the cell about to run')
            },
            on: {
              type: 'boolean',
              description: trans.__('Whether to add or remove the mark')
            }
          }
        }
      },
      execute: args =>
        markInstallOnly(
          runs,
          id => tracker.find(panel => panel.id === id)?.content,
          args
        )
    });
    app.commands.commandExecuted.connect((_, command) => {
      const runAllId = runAllPanel(command, tracker.currentWidget?.id ?? null);
      const content = runAllId
        ? tracker.find(panel => panel.id === runAllId)?.content
        : undefined;
      if (content) {
        // Runs started until Run All stops at its first failure belong to it.
        const close = runs.openBatch(
          content,
          content.widgets.filter(cell => cell.model.type === 'code')
        );
        void command.result.then(close, close);
      }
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
