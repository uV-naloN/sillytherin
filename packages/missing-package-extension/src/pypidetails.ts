// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import type { ISignal } from '@lumino/signaling';
import { Signal } from '@lumino/signaling';
import type { FetchDetails, IPackageDetails } from './pypirequest';
import { fetchDetails } from './pypirequest';

/** The details of a row: its answer, being read, failed, or never asked. */
export type DetailsState =
  | IPackageDetails
  | 'loading'
  | 'unavailable'
  | undefined;

/** How long a row must stay on screen, in milliseconds, before it is read. */
export const SHOW_DELAY = 300;

/** The most packages read at once. */
export const MAX_PARALLEL = 4;

/**
 * The details of the rows on screen, read one package at a time.
 */
export class PyPIDetails {
  constructor(
    fetchOne: FetchDetails = fetchDetails,
    options: { delay?: number; parallel?: number } = {}
  ) {
    this._fetchOne = fetchOne;
    this._delay = options.delay ?? SHOW_DELAY;
    this._parallel = options.parallel ?? MAX_PARALLEL;
  }

  /** Emits the name whose state changed. */
  get changed(): ISignal<this, string> {
    return this._changed;
  }

  get(name: string): DetailsState {
    return this._states.get(name);
  }

  /** A row came on screen: read it if it stays. */
  show(name: string): void {
    const state = this._states.get(name);
    if (
      this._disposed ||
      this._timers.has(name) ||
      (state !== undefined && state !== 'unavailable')
    ) {
      return;
    }
    this._timers.set(
      name,
      setTimeout(() => {
        this._timers.delete(name);
        this._states.set(name, 'loading');
        this._queue.push(name);
        this._pump();
      }, this._delay)
    );
  }

  /** A row left the screen: forget it if it was not yet read. */
  hide(name: string): void {
    const timer = this._timers.get(name);
    if (timer !== undefined) {
      clearTimeout(timer);
      this._timers.delete(name);
    }
    const waiting = this._queue.indexOf(name);
    if (waiting >= 0) {
      this._queue.splice(waiting, 1);
      this._states.delete(name);
    }
  }

  dispose(): void {
    this._disposed = true;
    this._timers.forEach(timer => clearTimeout(timer));
    this._timers.clear();
    this._queue.length = 0;
    Signal.clearData(this);
  }

  private _pump(): void {
    while (this._running < this._parallel) {
      const name = this._queue.shift();
      if (name === undefined) {
        return;
      }
      this._running++;
      this._fetchOne(name)
        .then(
          details => this._settle(name, details),
          () => this._settle(name, 'unavailable')
        )
        .finally(() => {
          this._running--;
          this._pump();
        });
    }
  }

  private _settle(name: string, state: IPackageDetails | 'unavailable'): void {
    if (!this._disposed) {
      this._states.set(name, state);
      this._changed.emit(name);
    }
  }

  private _fetchOne: FetchDetails;
  private _delay: number;
  private _parallel: number;
  private _running = 0;
  private _disposed = false;
  private _states = new Map<
    string,
    IPackageDetails | 'loading' | 'unavailable'
  >();
  private _timers = new Map<string, ReturnType<typeof setTimeout>>();
  private _queue: string[] = [];
  private _changed = new Signal<this, string>(this);
}
