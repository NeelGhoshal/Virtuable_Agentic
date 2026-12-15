export type AriaPriority = "polite" | "assertive";

export interface AriaAnnouncement {
  priority: AriaPriority;
  text: string;
  timestamp_ms: number;
}

const SR_ONLY_STYLES = [
  "position: fixed",
  "width: 1px",
  "height: 1px",
  "padding: 0",
  "margin: -1px",
  "overflow: hidden",
  "clip: rect(0, 0, 0, 0)",
  "white-space: nowrap",
  "border: 0",
  "pointer-events: none",
].join("; ");

export class AriaAnnouncer {
  private container: HTMLElement | null = null;
  private politeEl: HTMLElement | null = null;
  private assertiveEl: HTMLElement | null = null;
  private toggleZwnj = false;
  private listeners = new Set<(announcement: AriaAnnouncement) => void>();

  constructor(private readonly root: Document | null = typeof document !== "undefined" ? document : null) {
    if (this.root) {
      this.mount();
    }
  }

  public mount(): void {
    if (!this.root || this.container) return;

    const existing = this.root.getElementById("virtuable-aria-live-root");
    if (existing) {
      this.container = existing;
      this.politeEl = existing.querySelector('[data-virtuable-live="polite"]');
      this.assertiveEl = existing.querySelector('[data-virtuable-live="assertive"]');
      if (this.politeEl && this.assertiveEl) return;
    }

    const container = this.root.createElement("div");
    container.id = "virtuable-aria-live-root";
    container.setAttribute("style", SR_ONLY_STYLES);

    const polite = this.root.createElement("div");
    polite.setAttribute("data-virtuable-live", "polite");
    polite.setAttribute("role", "status");
    polite.setAttribute("aria-live", "polite");
    polite.setAttribute("aria-atomic", "true");

    const assertive = this.root.createElement("div");
    assertive.setAttribute("data-virtuable-live", "assertive");
    assertive.setAttribute("role", "alert");
    assertive.setAttribute("aria-live", "assertive");
    assertive.setAttribute("aria-atomic", "true");

    container.appendChild(polite);
    container.appendChild(assertive);
    (this.root.body ?? this.root.documentElement).appendChild(container);

    this.container = container;
    this.politeEl = polite;
    this.assertiveEl = assertive;
  }

  public announce(text: string, priority: AriaPriority = "polite"): void {
    const clean = text.trim();
    if (!clean) return;

    if (this.root && !this.container) {
      this.mount();
    }

    // Alternate an invisible zero-width character so NVDA/JAWS/VoiceOver always announce repeated phrases.
    this.toggleZwnj = !this.toggleZwnj;
    const payload = this.toggleZwnj ? `${clean}\u200B` : clean;

    const target = priority === "assertive" ? this.assertiveEl : this.politeEl;
    if (target) {
      target.textContent = "";
      queueMicrotask(() => {
        target.textContent = payload;
      });
    }

    const event: AriaAnnouncement = {
      priority,
      text: clean,
      timestamp_ms: Date.now(),
    };
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  public interrupt(): void {
    if (this.politeEl) this.politeEl.textContent = "";
    if (this.assertiveEl) this.assertiveEl.textContent = "";
  }

  public onAnnounce(listener: (announcement: AriaAnnouncement) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public destroy(): void {
    if (this.container && this.container.parentNode) {
      this.container.parentNode.removeChild(this.container);
    }
    this.container = null;
    this.politeEl = null;
    this.assertiveEl = null;
    this.listeners.clear();
  }
}
