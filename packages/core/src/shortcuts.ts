export interface ShortcutCallbacks {
  onToggleMute: () => void;
  onToggleHand: () => void;
  onManualGestureSnap: () => void;
  onPushToTalk: () => void;
  onConfirm: () => void;
  onCancelOrSilence: () => void;
}

/**
 * Offline-safe fallback keyboard shortcuts (<50ms) so urgent actions work
 * even if network is offline or Render free tier is waking up.
 */
export class KeyboardShortcutManager {
  private readonly handler: (e: KeyboardEvent) => void;
  private attached = false;

  constructor(private readonly callbacks: ShortcutCallbacks) {
    this.handler = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        this.callbacks.onCancelOrSilence();
        return;
      }

      if (!e.altKey || !e.shiftKey) return;

      const key = e.key.toLowerCase();
      if (key === "m") {
        e.preventDefault();
        this.callbacks.onToggleMute();
      } else if (key === "h") {
        e.preventDefault();
        this.callbacks.onToggleHand();
      } else if (key === "g") {
        e.preventDefault();
        this.callbacks.onManualGestureSnap();
      } else if (key === "v") {
        e.preventDefault();
        this.callbacks.onPushToTalk();
      } else if (key === "y") {
        e.preventDefault();
        this.callbacks.onConfirm();
      }
    };
  }

  public attach(target: Window = window): void {
    if (this.attached) return;
    target.addEventListener("keydown", this.handler);
    this.attached = true;
  }

  public detach(target: Window = window): void {
    if (!this.attached) return;
    target.removeEventListener("keydown", this.handler);
    this.attached = false;
  }
}
