import type { SttMode } from "@virtuable/protocol";

export interface SpeechInputCallbacks {
  onListeningChange?: (listening: boolean) => void;
  onTranscript: (transcript: string, engine: SttMode) => void;
  onError?: (message: string) => void;
}

interface BrowserSpeechRecognitionEvent {
  results: {
    [index: number]: {
      [index: number]: { transcript: string };
      isFinal: boolean;
    };
    length: number;
  };
}

interface BrowserSpeechRecognition {
  lang: string;
  interimResults: boolean;
  maxAlternatives: number;
  continuous: boolean;
  onstart: (() => void) | null;
  onend: (() => void) | null;
  onerror: ((e: { error: string }) => void) | null;
  onresult: ((e: BrowserSpeechRecognitionEvent) => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}

type SpeechRecognitionCtor = new () => BrowserSpeechRecognition;

/**
 * Free, zero-local-weight Speech-to-Text manager:
 * - Primary: Chrome Web Speech API (browser-native, $0, zero backend RAM)
 * - Fallback: MediaRecorder -> backend /api/stt/transcribe (Groq Free Tier Whisper)
 */
export class SpeechInputManager {
  private mode: SttMode = "web_speech";
  private listening = false;
  private recognition: BrowserSpeechRecognition | null = null;
  private recorder: MediaRecorder | null = null;
  private stream: MediaStream | null = null;
  private chunks: Blob[] = [];
  private maxRecordTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly transcribeAudio: (blob: Blob) => Promise<string>,
    private readonly callbacks: SpeechInputCallbacks
  ) {}

  public setMode(mode: SttMode): void {
    this.mode = mode;
  }

  public getMode(): SttMode {
    return this.mode;
  }

  public isListening(): boolean {
    return this.listening;
  }

  public isWebSpeechSupported(): boolean {
    if (typeof window === "undefined") return false;
    const w = window as unknown as {
      SpeechRecognition?: SpeechRecognitionCtor;
      webkitSpeechRecognition?: SpeechRecognitionCtor;
    };
    return Boolean(w.SpeechRecognition || w.webkitSpeechRecognition);
  }

  public async toggle(): Promise<void> {
    if (this.listening) {
      this.stop();
      return;
    }
    await this.start();
  }

  public async start(): Promise<void> {
    if (this.listening) return;

    if (this.mode === "web_speech" && this.isWebSpeechSupported()) {
      this.startWebSpeech();
      return;
    }

    await this.startGroqRecorder();
  }

  public stop(): void {
    if (this.maxRecordTimer) {
      clearTimeout(this.maxRecordTimer);
      this.maxRecordTimer = null;
    }
    if (this.recognition) {
      try {
        this.recognition.stop();
      } catch {
        // ignore already-stopped
      }
      this.recognition = null;
    }
    if (this.recorder && this.recorder.state !== "inactive") {
      this.recorder.stop();
    }
    this.setListening(false);
  }

  public destroy(): void {
    this.stop();
    this.cleanupStream();
  }

  private startWebSpeech(): void {
    const w = window as unknown as {
      SpeechRecognition?: SpeechRecognitionCtor;
      webkitSpeechRecognition?: SpeechRecognitionCtor;
    };
    const Ctor = w.SpeechRecognition || w.webkitSpeechRecognition;
    if (!Ctor) {
      void this.startGroqRecorder();
      return;
    }

    const rec = new Ctor();
    rec.lang = "en-US";
    rec.interimResults = false;
    rec.maxAlternatives = 1;
    rec.continuous = false;

    this.recognition = rec;
    rec.onstart = () => this.setListening(true);
    rec.onend = () => {
      this.recognition = null;
      this.setListening(false);
    };
    rec.onerror = (e) => {
      this.recognition = null;
      this.setListening(false);
      if (e.error !== "no-speech" && e.error !== "aborted") {
        this.callbacks.onError?.(`Web Speech error: ${e.error}`);
      }
    };
    rec.onresult = (event) => {
      const last = event.results[event.results.length - 1];
      const text = last?.[0]?.transcript?.trim();
      if (text) {
        this.callbacks.onTranscript(text, "web_speech");
      }
    };

    try {
      rec.start();
    } catch (err) {
      this.recognition = null;
      this.callbacks.onError?.(
        err instanceof Error ? err.message : "Failed to start Web Speech API"
      );
    }
  }

  private async startGroqRecorder(): Promise<void> {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      this.callbacks.onError?.("Microphone capture is unavailable in this browser.");
      return;
    }

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
      this.chunks = [];
      const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? "audio/webm;codecs=opus"
        : "audio/webm";
      const recorder = new MediaRecorder(this.stream, { mimeType });
      this.recorder = recorder;

      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) this.chunks.push(ev.data);
      };

      recorder.onstop = async () => {
        const blob = new Blob(this.chunks, { type: mimeType });
        this.chunks = [];
        this.cleanupStream();
        this.recorder = null;
        this.setListening(false);

        if (blob.size < 256) return;
        try {
          const text = (await this.transcribeAudio(blob)).trim();
          if (text) {
            this.callbacks.onTranscript(text, "groq_whisper");
          }
        } catch (err) {
          this.callbacks.onError?.(
            err instanceof Error ? err.message : "Groq Whisper transcription failed"
          );
        }
      };

      recorder.start();
      this.setListening(true);

      // Auto-stop after 8 seconds for push-to-talk command ergonomics
      this.maxRecordTimer = setTimeout(() => {
        if (this.recorder && this.recorder.state === "recording") {
          this.recorder.stop();
        }
      }, 8000);
    } catch (err) {
      this.cleanupStream();
      this.setListening(false);
      this.callbacks.onError?.(
        err instanceof Error ? err.message : "Microphone permission denied"
      );
    }
  }

  private cleanupStream(): void {
    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }
  }

  private setListening(active: boolean): void {
    if (this.listening !== active) {
      this.listening = active;
      this.callbacks.onListeningChange?.(active);
    }
  }
}
