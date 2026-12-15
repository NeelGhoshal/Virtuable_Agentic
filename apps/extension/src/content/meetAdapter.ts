import type { MeetingAdapter, MeetingAdapterEventHandlers } from "@virtuable/core";
import type { MeetingState, ParticipantInfo } from "@virtuable/protocol";

/**
 * Resilient Google Meet DOM adapter using ARIA roles & accessible labels
 * instead of fragile obfuscated CSS class names.
 */
export class GoogleMeetAdapter implements MeetingAdapter {
  public readonly platform = "google_meet" as const;
  private listeners = new Set<MeetingAdapterEventHandlers>();
  private observer: MutationObserver | null = null;
  private lastStateJson = "";

  constructor() {
    this.startObserving();
  }

  public getState(): MeetingState {
    const muteBtn = this.findMuteButton();
    const handBtn = this.findHandButton();
    const camBtn = this.findCameraButton();
    const leaveBtn = this.findLeaveButton();

    const muted = muteBtn
      ? muteBtn.getAttribute("data-is-muted") === "true" ||
        /turn on microphone/i.test(muteBtn.getAttribute("aria-label") ?? "")
      : true;

    const hand_raised = handBtn
      ? handBtn.getAttribute("aria-pressed") === "true" ||
        /lower hand/i.test(handBtn.getAttribute("aria-label") ?? "")
      : false;

    const camera_on = camBtn
      ? camBtn.getAttribute("data-is-muted") === "false" ||
        /turn off camera/i.test(camBtn.getAttribute("aria-label") ?? "")
      : false;

    return {
      platform: "google_meet",
      muted,
      camera_on,
      hand_raised,
      captions_on: Boolean(document.querySelector('[aria-label*="Captions" i]')),
      screen_share_active: Boolean(
        document.querySelector('[aria-label*="presentation" i], [data-self-name*="presentation" i]')
      ),
      participant_count: this.estimateParticipantCount(),
      in_meeting: Boolean(leaveBtn || muteBtn),
    };
  }

  public selfCheck(): { ready: string[]; missing: string[] } {
    const checks: Array<[string, HTMLElement | null]> = [
      ["microphone", this.findMuteButton()],
      ["raise hand", this.findHandButton()],
      ["camera", this.findCameraButton()],
      ["leave call", this.findLeaveButton()],
    ];
    const ready: string[] = [];
    const missing: string[] = [];
    for (const [name, el] of checks) {
      if (el) ready.push(name);
      else missing.push(name);
    }
    return { ready, missing };
  }

  public async setMute(muted: boolean): Promise<MeetingState> {
    const current = this.getState();
    if (current.muted !== muted) {
      this.findMuteButton()?.click();
      await this.tick();
    }
    return this.getState();
  }

  public async toggleMute(): Promise<MeetingState> {
    this.findMuteButton()?.click();
    await this.tick();
    return this.getState();
  }

  public async setHandRaised(raised: boolean): Promise<MeetingState> {
    const current = this.getState();
    if (current.hand_raised !== raised) {
      this.findHandButton()?.click();
      await this.tick();
    }
    return this.getState();
  }

  public async toggleHand(): Promise<MeetingState> {
    this.findHandButton()?.click();
    await this.tick();
    return this.getState();
  }

  public async setCamera(on: boolean): Promise<MeetingState> {
    const current = this.getState();
    if (current.camera_on !== on) {
      this.findCameraButton()?.click();
      await this.tick();
    }
    return this.getState();
  }

  public async toggleCamera(): Promise<MeetingState> {
    this.findCameraButton()?.click();
    await this.tick();
    return this.getState();
  }

  public async sendChat(text: string): Promise<boolean> {
    const input = document.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label*="Send a message" i], textarea[name="chatTextInput"]'
    );
    if (!input) return false;

    input.focus();
    input.value = text;
    input.dispatchEvent(new Event("input", { bubbles: true }));

    const sendBtn = document.querySelector<HTMLButtonElement>(
      'button[aria-label*="Send a message" i]'
    );
    if (sendBtn && !sendBtn.disabled) {
      sendBtn.click();
      return true;
    }
    return false;
  }

  public async leave(): Promise<void> {
    this.findLeaveButton()?.click();
    await this.tick();
  }

  public async listParticipants(): Promise<ParticipantInfo[]> {
    const nodes = document.querySelectorAll<HTMLElement>("[data-participant-id], [role='listitem']");
    const result: ParticipantInfo[] = [];
    const seen = new Set<string>();
    nodes.forEach((el, idx) => {
      const name =
        el.getAttribute("data-self-name") ||
        el.querySelector<HTMLElement>("[data-self-name]")?.getAttribute("data-self-name") ||
        el.textContent?.trim().split("\n")[0] ||
        "";
      if (!name || name.length > 60 || seen.has(name)) return;
      seen.add(name);
      result.push({
        id: el.getAttribute("data-participant-id") || `meet_${idx}`,
        display_name: name,
        role: "participant",
      });
    });
    return result;
  }

  public subscribe(handlers: MeetingAdapterEventHandlers): () => void {
    this.listeners.add(handlers);
    return () => this.listeners.delete(handlers);
  }

  public destroy(): void {
    this.observer?.disconnect();
    this.observer = null;
    this.listeners.clear();
  }

  private startObserving(): void {
    if (typeof MutationObserver === "undefined" || !document.body) return;
    this.observer = new MutationObserver(() => {
      const state = this.getState();
      const serialized = JSON.stringify(state);
      if (serialized !== this.lastStateJson) {
        this.lastStateJson = serialized;
        for (const h of this.listeners) {
          h.onStateChange?.(state);
        }
      }
    });
    this.observer.observe(document.body, {
      subtree: true,
      attributes: true,
      attributeFilter: ["aria-label", "aria-pressed", "data-is-muted"],
    });
  }

  private findMuteButton(): HTMLButtonElement | null {
    return document.querySelector<HTMLButtonElement>(
      'button[aria-label*="Turn off microphone" i], button[aria-label*="Turn on microphone" i], button[data-tooltip*="microphone" i]'
    );
  }

  private findHandButton(): HTMLButtonElement | null {
    return document.querySelector<HTMLButtonElement>(
      'button[aria-label*="Raise hand" i], button[aria-label*="Lower hand" i]'
    );
  }

  private findCameraButton(): HTMLButtonElement | null {
    return document.querySelector<HTMLButtonElement>(
      'button[aria-label*="Turn off camera" i], button[aria-label*="Turn on camera" i]'
    );
  }

  private findLeaveButton(): HTMLButtonElement | null {
    return document.querySelector<HTMLButtonElement>(
      'button[aria-label*="Leave call" i]'
    );
  }

  private estimateParticipantCount(): number {
    const countBadge = document.querySelector<HTMLElement>(
      'button[aria-label*="Show everyone" i] span, [data-participant-id]'
    );
    const parsed = Number.parseInt(countBadge?.textContent?.trim() ?? "", 10);
    if (!Number.isNaN(parsed) && parsed > 0) return parsed;
    return Math.max(1, document.querySelectorAll("[data-participant-id]").length);
  }

  private tick(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 60));
  }
}
