import type {
  CaptionEvent,
  ChatMessageEvent,
  MeetingState,
  ParticipantInfo,
  ScreenShareFrame,
} from "@virtuable/protocol";

export interface MeetingAdapterEventHandlers {
  onStateChange?: (state: MeetingState) => void;
  onCaption?: (caption: CaptionEvent) => void;
  onChatMessage?: (message: ChatMessageEvent) => void;
}

export interface MeetingAdapter {
  readonly platform: MeetingState["platform"];
  getState(): MeetingState;
  setMute(muted: boolean): Promise<MeetingState>;
  toggleMute(): Promise<MeetingState>;
  setHandRaised(raised: boolean): Promise<MeetingState>;
  toggleHand(): Promise<MeetingState>;
  setCamera(on: boolean): Promise<MeetingState>;
  toggleCamera(): Promise<MeetingState>;
  sendChat(text: string): Promise<boolean>;
  leave(): Promise<void>;
  listParticipants(): Promise<ParticipantInfo[]>;
  captureScreenShare?(): Promise<ScreenShareFrame | null>;
  subscribe(handlers: MeetingAdapterEventHandlers): () => void;
}
