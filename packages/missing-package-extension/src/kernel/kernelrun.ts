// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { type Kernel, KernelMessage } from '@jupyterlab/services';

/**
 * How one hidden kernel request ended, and what it printed.
 */
export interface ISnippetResult {
  stdout: string;
  status: 'ok' | 'error' | 'aborted' | 'interrupted';
}

/**
 * Run one snippet in the kernel without history, input or error stopping, and
 * collect its stdout. Rejects if the kernel restarts or shuts down meanwhile.
 */
export async function runSnippet(
  kernel: Kernel.IKernelConnection,
  code: string
): Promise<ISnippetResult> {
  let stdout = '';
  const future = kernel.requestExecute({
    code,
    silent: false,
    store_history: false,
    stop_on_error: false,
    allow_stdin: false
  });
  future.onIOPub = msg => {
    if (KernelMessage.isStreamMsg(msg) && msg.content.name === 'stdout') {
      stdout += msg.content.text;
    }
  };
  const reply = await future.done;
  const content = reply?.content;
  if (content?.status === 'error') {
    return {
      stdout,
      status: content.ename === 'KeyboardInterrupt' ? 'interrupted' : 'error'
    };
  }
  // Kernels send 'aborted'; older types spell it 'abort'.
  const aborted = content?.status === 'abort' || content?.status === 'aborted';
  return { stdout, status: aborted ? 'aborted' : 'ok' };
}
