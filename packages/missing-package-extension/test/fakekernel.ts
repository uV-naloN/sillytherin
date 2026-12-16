// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { Signal } from '@lumino/signaling';

export interface IRequest {
  code: string;
  options: Record<string, unknown>;
}

/** What the fake kernel answers: a status and its stdout, or a restart. */
export type Reply =
  | { status: string; stdout: string; ename?: string }
  | 'restart';

let kernelCount = 0;

/** A kernel that answers each request with `handler`; records every request. */
export function fakeKernel(
  name: string,
  handler: (code: string) => Reply | Promise<Reply>,
  language = 'python'
) {
  const requests: IRequest[] = [];
  kernelCount += 1;
  return {
    id: `kernel-${kernelCount}`,
    name,
    info: Promise.resolve({ language_info: { name: language } }),
    requests,
    statusChanged: new Signal<object, string>({}),
    requestExecute(content: { code: string } & Record<string, unknown>) {
      const { code, ...options } = content;
      requests.push({ code, options });
      const outcome = handler(code);
      const future: {
        onIOPub?: (msg: unknown) => void;
        done?: Promise<{ content: { status: string; ename?: string } }>;
      } = {};
      future.done = (async () => {
        // The installer sets onIOPub after this call returns.
        await new Promise(resolve => setTimeout(resolve, 0));
        const reply = await outcome;
        if (reply === 'restart') {
          throw new Error('Kernel restarted');
        }
        if (reply.stdout) {
          future.onIOPub?.({
            header: { msg_type: 'stream' },
            content: { name: 'stdout', text: reply.stdout }
          });
        }
        return { content: { status: reply.status, ename: reply.ename } };
      })();
      return future;
    }
  };
}

export type FakeKernel = ReturnType<typeof fakeKernel>;
