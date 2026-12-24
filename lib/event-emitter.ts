import type { IEvent } from './interfaces';

export class EventEmitter<T> {
  private listeners: Array<(arg: T) => void> = [];

  get hasListeners(): boolean {
    return this.listeners.length > 0;
  }

  /** @internal The first listener grants, and the last removal revokes, an optional capability. */
  onSubscriptionChange?: () => void;
  private disposed = false;

  readonly fire = (arg: T, shouldContinue?: () => boolean): void => {
    // Guarded notifications (resize) use a stable listener snapshot and can
    // stop when a nested mutation supersedes them. Other events retain their
    // existing delivery semantics.
    const listeners = shouldContinue ? [...this.listeners] : this.listeners;
    for (const listener of listeners) {
      if (shouldContinue && !shouldContinue()) break;
      listener(arg);
    }
  };

  event: IEvent<T> = (listener) => {
    if (this.disposed) return { dispose() {} };
    // Each subscription has its own identity even for a repeated callback.
    const subscription = (arg: T) => listener(arg);
    this.listeners.push(subscription);
    if (this.listeners.length === 1) {
      try {
        this.onSubscriptionChange?.();
      } catch (error) {
        this.listeners.pop();
        throw error;
      }
    }
    return {
      dispose: () => {
        const index = this.listeners.indexOf(subscription);
        if (index >= 0) {
          this.listeners.splice(index, 1);
          if (!this.hasListeners) this.onSubscriptionChange?.();
        }
      },
    };
  };

  dispose(): void {
    this.disposed = true;
    this.onSubscriptionChange = undefined;
    this.listeners = [];
  }
}
