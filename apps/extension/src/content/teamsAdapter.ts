import type { MeetingAdapter, MeetingAdapterEventHandlers } from "@virtuable/core";
import type {
  CaptionEvent,
  ChatMessageEvent,
  MeetingState,
  ParticipantInfo,
  ScreenShareFrame,
} from "@virtuable/protocol";

/**
 * Microsoft Teams Web DOM adapter (teams.microsoft.com & teams.live.com).
 * Uses stable Teams `id`, `data-tid`, and ARIA labels, exposing the exact same
 * MeetingAdapter interface as GoogleMeetAdapter with zero changes to any agent.
 */
export class MicrosoftTeamsAdapter implements MeetingAdapter {
  public readonly platform = "teams" as const;
  private listeners = new Set<MeetingAdapterEventHandlers>();
  private observer: MutationObserver | null = null;
  private lastStateJson = "";
  private seenChatKeys = new Set<string>();
  private lastCaptionKey = "";
  private captionDebounceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.startObserving();
  }

  public getState(): MeetingState {
    const muteBtn = this.findMuteButton();
    const handBtn = this.findHandButton();
    const camBtn = this.findCameraButton();
    const leaveBtn = this.findLeaveButton();

    const muted = muteBtn
      ? /unmute/i.test(muteBtn.getAttribute("aria-label") ?? "") ||
        muteBtn.getAttribute("aria-checked") === "false"
      : true;

    const hand_raised = handBtn
      ? /lower/i.test(handBtn.getAttribute("aria-label") ?? "") ||
        handBtn.getAttribute("aria-pressed") === "true"
      : false;

    const camera_on = camBtn
      ? /turn camera off/i.test(camBtn.getAttribute("aria-label") ?? "") ||
        camBtn.getAttribute("aria-checked") === "true"
      : false;

    return {
      platform: "teams",
      muted,
      camera_on,
      hand_raised,
      captions_on: Boolean(
        document.querySelector('[data-tid="closed-caption-renderer-wrapper"], [data-tid="closed-caption-text"]')
      ),
      screen_share_active: Boolean(
        document.querySelector('[data-tid="screen-sharing-stage"], video[data-tid*="screen"]')
      ),
      participant_count: Math.max(
        1,
        document.querySelectorAll('[data-tid="participant-item"], [data-tid="attendee-item"]').length
      ),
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
    if (this.getState().muted !== muted) {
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
    if (this.getState().hand_raised !== raised) {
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
    if (this.getState().camera_on !== on) {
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
    const editor = document.querySelector<HTMLElement>(
      '[data-tid="ckeditor"] [contenteditable="true"], [role="textbox"][aria-label*="Type a message" i]'
    );
    if (!editor) return false;

    editor.focus();
    editor.textContent = text;
    editor.dispatchEvent(new InputEvent("input", { bubbles: true, data: text }));

    const sendBtn = document.querySelector<HTMLButtonElement>(
      'button[data-tid="newMessageCommands-send"], button[aria-label*="Send" i][data-tid*="send"]'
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
    const nodes = document.querySelectorAll<HTMLElement>(
      '[data-tid="participant-item"], [data-tid="attendee-item"]'
    );
    const items: ParticipantInfo[] = [];
    const seen = new Set<string>();
    nodes.forEach((el, idx) => {
      const name =
        el.getAttribute("aria-label")?.split(",")[0]?.trim() ||
        el.textContent?.trim().split("\n")[0] ||
        "";
      if (!name || seen.has(name)) return;
      seen.add(name);
      items.push({
        id: `teams_${idx}`,
        display_name: name,
        role: /organizer|presenter/i.test(el.textContent ?? "") ? "presenter" : "participant",
      });
    });
    return items;
  }

  public async captureScreenShare(): Promise<ScreenShareFrame | null> {
    const videos = Array.from(document.querySelectorAll<HTMLVideoElement>("video")).filter(
      (v) => v.readyState >= 2 && v.videoWidth >= 320 && v.videoHeight >= 180
    );
    if (videos.length === 0) return null;

    videos.sort((a, b) => {
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return rb.width * rb.height - ra.width * ra.height;
    });
    const target = videos[0];

    const scale = Math.min(1, 1280 / target.videoWidth);
    const w = Math.max(1, Math.round(target.videoWidth * scale));
    const h = Math.max(1, Math.round(target.videoHeight * scale));

    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(target, 0, 0, w, h);

    return {
      image_b64: canvas.toDataURL("image/jpeg", 0.8).replace(/^data:image\/jpeg;base64,/, ""),
      width: w,
      height: h,
      timestamp_ms: Date.now(),
    };
  }

  public subscribe(handlers: MeetingAdapterEventHandlers): () => void {
    this.listeners.add(handlers);
    return () => this.listeners.delete(handlers);
  }

  public destroy(): void {
    this.observer?.disconnect();
    this.observer = null;
    if (this.captionDebounceTimer) {
      clearTimeout(this.captionDebounceTimer);
      this.captionDebounceTimer = null;
    }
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
      this.scheduleCaptionScan();
      this.scanChatMessages();
    });
    this.observer.observe(document.body, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["aria-label", "aria-pressed", "aria-checked"],
    });
  }

  private scheduleCaptionScan(): void {
    if (this.captionDebounceTimer) clearTimeout(this.captionDebounceTimer);
    this.captionDebounceTimer = setTimeout(() => {
      this.captionDebounceTimer = null;
      const items = document.querySelectorAll<HTMLElement>('[data-tid="closed-caption-text"]');
      if (items.length === 0) return;
      const latest = items[items.length - 1];
      const text = (latest.textContent || "").trim();
      const authorEl = latest
        .closest('[data-tid="closed-caption-v2-window-wrapper"], li, div')
        ?.querySelector<HTMLElement>('[data-tid="author"]');
      const speaker = authorEl?.textContent?.trim() || "Speaker";
      const key = `${speaker}::${text}`;
      if (!text || key === this.lastCaptionKey) return;
      this.lastCaptionKey = key;

      const ev: CaptionEvent = {
        id: `teams_cap_${Date.now()}`,
        speaker,
        text,
        timestamp_ms: Date.now(),
        is_final: true,
      };
      for (const h of this.listeners) {
        h.onCaption?.(ev);
      }
    }, 800);
  }

  private scanChatMessages(): void {
    const nodes = document.querySelectorAll<HTMLElement>('[data-tid="chat-pane-message"]');
    nodes.forEach((node) => {
      const text = (node.textContent || "").trim();
      if (!text) return;
      const sender =
        node
          .closest('[data-tid="chat-pane-item"]')
          ?.querySelector<HTMLElement>('[data-tid="message-author-name"]')
          ?.textContent?.trim() || "Participant";
      const key = `${sender}::${text}`;
      if (this.seenChatKeys.has(key)) return;
      this.seenChatKeys.add(key);

      const ev: ChatMessageEvent = {
        id: `teams_chat_${Date.now()}_${this.seenChatKeys.size}`,
        sender,
        text,
        timestamp_ms: Date.now(),
      };
      for (const h of this.listeners) {
        h.onChatMessage?.(ev);
      }
    });
  }

  private findMuteButton(): HTMLButtonElement | null {
    return document.querySelector<HTMLButtonElement>(
      '#microphone-button, button[data-tid="toggle-mute"], button[aria-label*="Mute" i], button[aria-label*="Unmute" i]'
    );
  }

  private findHandButton(): HTMLButtonElement | null {
    return document.querySelector<HTMLButtonElement>(
      '#raisehands-button, button[data-tid="raise-hand-button"], button[aria-label*="Raise" i], button[aria-label*="Lower hand" i]'
    );
  }

  private findCameraButton(): HTMLButtonElement | null {
    return document.querySelector<HTMLButtonElement>(
      '#video-button, button[data-tid="toggle-video"], button[aria-label*="camera" i]'
    );
  }

  private findLeaveButton(): HTMLButtonElement | null {
    return document.querySelector<HTMLButtonElement>(
      '#hangup-button, button[data-tid="hangup-main-btn"], button[aria-label*="Leave" i]'
    );
  }

  private tick(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 60));
  }
}
