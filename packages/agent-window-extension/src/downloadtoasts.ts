// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Notification } from '@jupyterlab/apputils';
import type { IServerEvent } from './client';

/**
 * The toast shown for each download that has started, by the agent's id.
 */
const toasts = new Map<string, string>();

/**
 * Show a download notice from the agent as one toast per download: in
 * progress when it starts, then success or error in place. The message is
 * plain text and is never read as HTML.
 */
export function showDownloadNotice(event: IServerEvent): void {
  const { id, state, message } = event;
  if (!id || !message) {
    return;
  }
  if (state === 'started') {
    toasts.set(
      id,
      Notification.emit(message, 'in-progress', { autoClose: false })
    );
    return;
  }
  const type =
    state === 'done' ? 'success' : state === 'failed' ? 'error' : null;
  if (type === null) {
    return;
  }
  const toastId = toasts.get(id);
  toasts.delete(id);
  if (
    toastId !== undefined &&
    Notification.update({ id: toastId, message, type, autoClose: false })
  ) {
    return;
  }
  Notification.emit(message, type, { autoClose: false });
}
