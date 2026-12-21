// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Notification } from '@jupyterlab/apputils';
import { showDownloadNotice } from '../src/downloadtoasts';

describe('showDownloadNotice()', () => {
  let emit: jest.SpyInstance;
  let update: jest.SpyInstance;

  beforeEach(() => {
    emit = jest.spyOn(Notification, 'emit').mockReturnValue('toast-1');
    update = jest.spyOn(Notification, 'update').mockReturnValue(true);
    showDownloadNotice({
      type: 'download.notice',
      id: 'download-7',
      state: 'started',
      message: 'Downloading titanic'
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('should emit an in-progress toast that stays', () => {
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledWith('Downloading titanic', 'in-progress', {
      autoClose: false
    });
  });

  it('should turn the same toast into success', () => {
    showDownloadNotice({
      type: 'download.notice',
      id: 'download-7',
      state: 'done',
      message: 'Downloaded titanic (16 B) to ./train.csv.'
    });
    expect(update).toHaveBeenCalledWith({
      id: 'toast-1',
      message: 'Downloaded titanic (16 B) to ./train.csv.',
      type: 'success',
      autoClose: false
    });
    expect(emit).toHaveBeenCalledTimes(1);
  });

  it('should turn the same toast into an error', () => {
    showDownloadNotice({
      type: 'download.notice',
      id: 'download-7',
      state: 'failed',
      message: 'Download of titanic failed: disk full'
    });
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'toast-1', type: 'error' })
    );
  });

  it('should show a finish frame without a start', () => {
    emit.mockClear();
    expect(() =>
      showDownloadNotice({
        type: 'download.notice',
        id: 'download-99',
        state: 'done',
        message: 'Downloaded other.'
      })
    ).not.toThrow();
    expect(update).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledWith('Downloaded other.', 'success', {
      autoClose: false
    });
  });

  it('should show markup in a name as plain text', () => {
    const message = 'Downloaded <img src=x onerror=alert(1)>.csv';
    showDownloadNotice({
      type: 'download.notice',
      id: 'download-8',
      state: 'started',
      message
    });
    expect(emit).toHaveBeenLastCalledWith(message, 'in-progress', {
      autoClose: false
    });
    expect(document.querySelector('img')).toBeNull();
  });
});
