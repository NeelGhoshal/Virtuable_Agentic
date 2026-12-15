import type {
  ActionSource,
  AdapterRpcMethod,
  ByokConfig,
  CalibrationExample,
  CaptureMode,
  CaptionEvent,
  ChatMessageEvent,
  GestureClassification,
  MeetingState,
  OrchestratorReply,
  PendingConfirmationInfo,
  RoiBox,
  VerbosityLevel,
  WsClientMessage,
  WsServerMessage,
} from "@virtuable/protocol";

export type ConnectionStatus = "disconnected" | "waking" | "connecting" | "connected";

export interface SessionClientOptions {
  /** Base HTTP URL of the Render/local backend, e.g. "https://virtuable-agentic.onrender.com" or "" for same-origin */
  backendUrl: string;
  platform: MeetingState["platform"];
  verbosity?: VerbosityLevel;
  userName?: string;
  byok?: ByokConfig;
  onStatusChange?: (status: ConnectionStatus, detail?: string) => void;
  onSessionReady?: (info: { active_provider: string; active_model: string }) => void;
  onGestureResult?: (requestId: string, result: GestureClassification) => void;
  onOrchestratorReply?: (requestId: string, reply: OrchestratorReply) => void;
  onPendingConfirmation?: (confirmation: PendingConfirmationInfo | null) => void;
  onWatcherEvent?: (event: {
    decision: "INTERRUPT_NOW" | "QUEUE" | "DROP";
    category: string;
    text: string;
    triggered_action?: string;
  }) => void;
  onAdapterRpc?: (
    method: AdapterRpcMethod,
    params: Record<string, unknown>
  ) => Promise<unknown>;
  onAriaAnnounce?: (priority: "polite" | "assertive", text: string) => void;
  onError?: (code: string, message: string) => void;
}

function generateSessionId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `sess_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export class VirtuableSessionClient {
  public readonly sessionId: string;
  private ws: WebSocket | null = null;
  private status: ConnectionStatus = "disconnected";
  private reconnectAttempts = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;
  private byok?: ByokConfig;
  private verbosity: VerbosityLevel;
  private userName: string;
  private calibrationCache: CalibrationExample[] = [];

  constructor(private readonly options: SessionClientOptions) {
    this.sessionId = generateSessionId();
    this.byok = options.byok;
    this.verbosity = options.verbosity ?? "balanced";
    this.userName = options.userName ?? "Neel";
  }

  public getStatus(): ConnectionStatus {
    return this.status;
  }

  public setByok(byok?: ByokConfig): void {
    this.byok = byok;
    if (this.status === "connected") {
      this.sendHello();
    }
  }

  public setVerbosity(verbosity: VerbosityLevel): void {
    this.verbosity = verbosity;
    if (this.status === "connected") {
      this.sendHello();
    }
  }

  public setUserName(userName: string): void {
    this.userName = userName.trim() || "Neel";
    if (this.status === "connected") {
      this.sendHello();
    }
  }

  /**
   * Silent /health ping so Render free-tier wakes up early before the first gesture/voice command.
   */
  public async warmUp(): Promise<boolean> {
    const httpBase = this.resolveHttpBase();
    try {
      this.setStatus("waking", "Waking cloud backend...");
      const resp = await fetch(`${httpBase}/health`, { method: "GET" });
      return resp.ok;
    } catch {
      return false;
    }
  }

  public async connect(): Promise<void> {
    if (this.destroyed) return;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    await this.warmUp();
    if (this.destroyed) return;

    this.setStatus("connecting", "Connecting WebSocket session...");
    const wsUrl = `${this.resolveWsBase()}/ws?session_id=${encodeURIComponent(this.sessionId)}`;

    try {
      const ws = new WebSocket(wsUrl);
      this.ws = ws;

      ws.onopen = () => {
        this.reconnectAttempts = 0;
        this.setStatus("connected", "Connected");
        this.sendHello();
        if (this.calibrationCache.length > 0) {
          this.send({ type: "set_calibration", examples: this.calibrationCache });
        }
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data)) as WsServerMessage;
          this.handleServerMessage(msg);
        } catch {
          this.options.onError?.("INVALID_JSON", "Received malformed message from server");
        }
      };

      ws.onerror = () => {
        // onclose handles reconnect
      };

      ws.onclose = () => {
        this.ws = null;
        if (this.destroyed) {
          this.setStatus("disconnected");
          return;
        }
        this.setStatus("disconnected", "Reconnecting...");
        this.scheduleReconnect();
      };
    } catch (err) {
      this.setStatus("disconnected", err instanceof Error ? err.message : "Connection failed");
      this.scheduleReconnect();
    }
  }

  public sendGestureFrame(
    image_b64: string,
    capture_mode: CaptureMode,
    roi?: RoiBox
  ): string | null {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return null;
    }
    const request_id = `gest_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    this.send({
      type: "gesture_frame",
      request_id,
      image_b64,
      capture_mode,
      roi,
      timestamp_ms: Date.now(),
    });
    return request_id;
  }

  public sendVoiceCommand(
    transcript: string,
    source: "user_voice_direct" | "user_keyboard" = "user_voice_direct"
  ): string | null {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return null;
    }
    const request_id = `voice_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    this.send({
      type: "voice_command",
      request_id,
      transcript,
      source,
    });
    return request_id;
  }

  public sendConfirmAction(source: ActionSource, confirmationId?: string): void {
    this.send({
      type: "confirm_action",
      confirmation_id: confirmationId,
      source,
    });
  }

  public sendCancelAction(confirmationId?: string): void {
    this.send({
      type: "cancel_action",
      confirmation_id: confirmationId,
    });
  }

  public async transcribeAudio(audioBlob: Blob): Promise<string> {
    const httpBase = this.resolveHttpBase();
    const form = new FormData();
    form.append("file", audioBlob, "command.webm");
    const headers: Record<string, string> = {};
    if (this.byok?.provider === "groq" && this.byok.api_key) {
      headers["X-Groq-Api-Key"] = this.byok.api_key;
    }
    const resp = await fetch(`${httpBase}/api/stt/transcribe`, {
      method: "POST",
      headers,
      body: form,
    });
    if (!resp.ok) {
      const detail = await resp.text();
      throw new Error(`STT failed (${resp.status}): ${detail}`);
    }
    const data = (await resp.json()) as { text?: string };
    return data.text ?? "";
  }

  public setCalibrationExamples(examples: CalibrationExample[]): void {
    this.calibrationCache = examples.slice(0, 6);
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.send({ type: "set_calibration", examples: this.calibrationCache });
    }
  }

  public sendMeetingState(state: MeetingState): void {
    this.send({ type: "meeting_state_update", state });
  }

  public sendCaption(caption: CaptionEvent): void {
    this.send({ type: "caption_event", caption });
  }

  public sendChatEvent(message: ChatMessageEvent): void {
    this.send({ type: "chat_event", message });
  }

  public sendSlideFrame(frame: import("@virtuable/protocol").ScreenShareFrame): void {
    this.send({ type: "slide_frame", frame });
  }

  public destroy(): void {
    this.destroyed = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.setStatus("disconnected");
  }

  private sendHello(): void {
    this.send({
      type: "session_hello",
      session_id: this.sessionId,
      platform: this.options.platform,
      verbosity: this.verbosity,
      user_name: this.userName,
      byok: this.byok,
    });
  }

  private send(msg: WsClientMessage): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(msg));
  }

  private handleServerMessage(msg: WsServerMessage): void {
    switch (msg.type) {
      case "session_ready":
        this.options.onSessionReady?.({
          active_provider: msg.active_provider,
          active_model: msg.active_model,
        });
        break;
      case "gesture_result":
        this.options.onGestureResult?.(msg.request_id, msg.result);
        break;
      case "orchestrator_reply":
        this.options.onOrchestratorReply?.(msg.request_id, msg.reply);
        break;
      case "pending_confirmation":
        this.options.onPendingConfirmation?.(msg.confirmation);
        break;
      case "adapter_rpc_request":
        void this.handleAdapterRpc(msg.rpc_id, msg.method, msg.params);
        break;
      case "aria_announce":
        this.options.onAriaAnnounce?.(msg.priority, msg.text);
        break;
      case "watcher_event":
        this.options.onWatcherEvent?.({
          decision: msg.decision,
          category: msg.category,
          text: msg.text,
          triggered_action: msg.triggered_action,
        });
        break;
      case "error":
        this.options.onError?.(msg.code, msg.message);
        break;
      default:
        break;
    }
  }

  private async handleAdapterRpc(
    rpcId: string,
    method: AdapterRpcMethod,
    params: Record<string, unknown>
  ): Promise<void> {
    if (!this.options.onAdapterRpc) {
      this.send({
        type: "adapter_rpc_response",
        rpc_id: rpcId,
        ok: false,
        error: "No adapter RPC handler registered",
      });
      return;
    }
    try {
      const result = await this.options.onAdapterRpc(method, params);
      this.send({
        type: "adapter_rpc_response",
        rpc_id: rpcId,
        ok: true,
        result,
      });
    } catch (err) {
      this.send({
        type: "adapter_rpc_response",
        rpc_id: rpcId,
        ok: false,
        error: err instanceof Error ? err.message : "Adapter RPC failed",
      });
    }
  }

  private scheduleReconnect(): void {
    if (this.destroyed || this.reconnectTimer) return;
    const delayMs = Math.min(15000, 1000 * Math.pow(2, this.reconnectAttempts));
    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, delayMs);
  }

  private setStatus(status: ConnectionStatus, detail?: string): void {
    this.status = status;
    this.options.onStatusChange?.(status, detail);
  }

  private resolveHttpBase(): string {
    const trimmed = this.options.backendUrl.trim().replace(/\/+$/, "");
    if (trimmed) return trimmed;
    if (typeof window !== "undefined") {
      return window.location.origin;
    }
    return "http://127.0.0.1:8000";
  }

  private resolveWsBase(): string {
    const httpBase = this.resolveHttpBase();
    if (httpBase.startsWith("https://")) {
      return `wss://${httpBase.slice("https://".length)}`;
    }
    if (httpBase.startsWith("http://")) {
      return `ws://${httpBase.slice("http://".length)}`;
    }
    return httpBase;
  }
}
