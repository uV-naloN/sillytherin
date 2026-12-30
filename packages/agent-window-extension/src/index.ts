// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.
/**
 * @packageDocumentation
 */

import type {
  JupyterFrontEnd,
  JupyterFrontEndPlugin
} from '@jupyterlab/application';
import {
  ICommandPalette,
  ISessionContextDialogs,
  IThemeManager
} from '@jupyterlab/apputils';
import { IDocumentManager } from '@jupyterlab/docmanager';
import { IEditorTracker } from '@jupyterlab/fileeditor';
import { INotebookTracker } from '@jupyterlab/notebook';
import { IMarkdownParser } from '@jupyterlab/rendermime';
import { ISettingRegistry } from '@jupyterlab/settingregistry';
import { ITranslator } from '@jupyterlab/translation';
import type { AgentWindow } from './window';

const COMMAND = 'agent-window:toggle';

/**
 * The floating SillyTherin agent window.
 */
const plugin: JupyterFrontEndPlugin<void> = {
  id: '@jupyterlab/agent-window-extension:plugin',
  description: 'Adds a floating window that talks to the SillyTherin agent.',
  requires: [ISettingRegistry, ITranslator],
  optional: [
    ICommandPalette,
    INotebookTracker,
    IThemeManager,
    IDocumentManager,
    IEditorTracker,
    ISessionContextDialogs,
    IMarkdownParser
  ],
  autoStart: true,
  activate: (
    app: JupyterFrontEnd,
    settings: ISettingRegistry,
    translator: ITranslator,
    palette: ICommandPalette | null,
    notebooks: INotebookTracker | null,
    themes: IThemeManager | null,
    documents: IDocumentManager | null,
    editors: IEditorTracker | null,
    dialogs: ISessionContextDialogs | null,
    markdown: IMarkdownParser | null
  ) => {
    const trans = translator.load('jupyterlab');
    if (themes) {
      // top bar, to the right of the menus, outside the agent window
      import('./themebutton')
        .then(({ ThemeButton }) => {
          app.shell.add(new ThemeButton(themes, trans), 'top', { rank: 1000 });
        })
        .catch(error => {
          console.error('Failed to load the theme button.', error);
        });
    }

    // The window loads once its settings are known, so it stays out of the start-up path.
    const ready: Promise<AgentWindow> = settings
      .load(plugin.id)
      .then(async setting => {
        const { AgentWindow } = await import('./window');
        const { NotebookBridge } = await import('./notebookbridge');
        const { FileBridge } = await import('./filebridge');
        const files =
          documents && editors
            ? new FileBridge(app.shell, documents, editors)
            : undefined;
        const agent = new AgentWindow(
          trans,
          notebooks
            ? new NotebookBridge(
                notebooks,
                app.commands,
                files,
                dialogs ?? undefined
              )
            : undefined,
          themes
            ? {
                isDark: () => !!themes.theme && !themes.isLight(themes.theme),
                set: dark =>
                  void themes.setTheme(
                    dark ? 'SillyTherin Dark' : 'SillyTherin Light'
                  )
              }
            : undefined,
          files,
          markdown
        );
        const apply = () => {
          const url = new URL(setting.get('serverUrl').composite as string);
          url.searchParams.set('notebook', 'page'); // the agent works on the notebook open here
          agent.connect(url.toString());
        };
        apply();
        let lastUrl = setting.get('serverUrl').composite;
        setting.changed.connect(() => {
          const url = setting.get('serverUrl').composite;
          if (url !== lastUrl) {
            lastUrl = url;
            apply();
          }
        });
        if (!setting.get('openAtStart').composite) {
          agent.setMinimised(true);
        }
        return agent;
      });

    app.commands.addCommand(COMMAND, {
      label: trans.__('Show or Hide Agent Window'),
      describedBy: {
        args: {
          type: 'object',
          properties: {}
        }
      },
      execute: async () => (await ready).toggle()
    });
    palette?.addItem({ command: COMMAND, category: trans.__('Agent') });

    void Promise.all([ready, app.restored]).then(([agent]) => agent.reveal());
  }
};

export default plugin;
