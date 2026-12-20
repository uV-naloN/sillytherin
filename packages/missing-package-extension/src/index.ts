// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

/**
 * @packageDocumentation
 */

import type {
  JupyterFrontEnd,
  JupyterFrontEndPlugin
} from '@jupyterlab/application';
import { ILayoutRestorer } from '@jupyterlab/application';
import { ICommandPalette } from '@jupyterlab/apputils';
import { INotebookTracker, NotebookActions } from '@jupyterlab/notebook';
import { ITranslator } from '@jupyterlab/translation';
import { listIcon } from '@jupyterlab/ui-components';
import type { Message } from '@lumino/messaging';
import { Panel } from '@lumino/widgets';
import { InstallEvents } from './events';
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
const SHOW_PANEL_COMMAND = 'notebook-packages:show-panel';

/** Shared by the installer and the packages panel. */
const installEvents = new InstallEvents();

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
          new MissingPackageInstaller({
            tracker,
            trans,
            runs,
            events: installEvents
          })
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

/**
 * A panel that loads its content the first time it is shown.
 */
class DeferredPanel extends Panel {
  constructor(load: (host: Panel) => Promise<void>) {
    super();
    this._load = load;
  }

  protected onAfterAttach(msg: Message): void {
    super.onAfterAttach(msg);
    // A panel that is attached while visible gets no `after-show`.
    if (this.isVisible) {
      this._fill();
    }
  }

  protected onAfterShow(msg: Message): void {
    super.onAfterShow(msg);
    this._fill();
  }

  private _fill(): void {
    this._filling ??= this._load(this).catch(reason => {
      // Tried again the next time the panel is shown.
      this._filling = null;
      console.error(reason);
    });
  }

  private _load: (host: Panel) => Promise<void>;
  private _filling: Promise<void> | null = null;
}

/**
 * Shows the packages of the current notebook in a left sidebar panel.
 */
const panelPlugin: JupyterFrontEndPlugin<void> = {
  id: '@jupyterlab/missing-package-extension:panel',
  description: "Shows the current notebook's installed packages in a sidebar.",
  requires: [INotebookTracker, ITranslator],
  optional: [ILayoutRestorer, ICommandPalette],
  autoStart: true,
  activate: (
    app: JupyterFrontEnd,
    tracker: INotebookTracker,
    translator: ITranslator,
    restorer: ILayoutRestorer | null,
    palette: ICommandPalette | null
  ) => {
    const trans = translator.load('jupyterlab');
    const panel = new DeferredPanel(async host => {
      const [
        { PackagesModel },
        { PackagesPanel },
        { PyPIModel },
        { PyPIBrowser }
      ] = await Promise.all([
        import('./packagesmodel'),
        import('./packagespanel'),
        import('./pypimodel'),
        import('./pypibrowser')
      ]);
      const model = new PackagesModel({
        tracker,
        events: installEvents,
        trans
      });
      host.addWidget(new PackagesPanel(model, translator));
      host.addWidget(new PyPIBrowser(new PyPIModel(), model, translator));
      // The content was added to a panel that may already be on screen.
      model.setVisible(host.isVisible);
    });
    panel.addClass('jp-PackagesPanelHost');
    panel.id = 'jp-notebook-packages';
    panel.title.icon = listIcon;
    panel.title.caption = trans.__('Packages');
    panel.title.dataset = {
      ...panel.title.dataset,
      jpTabLabel: trans.__('Packages')
    };
    panel.node.setAttribute('role', 'region');
    panel.node.setAttribute('aria-label', trans.__('Packages section'));
    restorer?.add(panel, panel.id);
    app.shell.add(panel, 'left', { rank: 1100, type: 'Packages' });

    app.commands.addCommand(SHOW_PANEL_COMMAND, {
      label: trans.__('Packages'),
      execute: () => app.shell.activateById(panel.id),
      describedBy: { args: { type: 'object', properties: {} } }
    });
    palette?.addItem({
      command: SHOW_PANEL_COMMAND,
      category: trans.__('Packages')
    });
  }
};

export default [plugin, panelPlugin];
