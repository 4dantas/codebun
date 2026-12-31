export const liveViewport = { width: 1024, height: 640 } as const;

export type BrowserInput =
  | { type: "click"; x: number; y: number }
  | { type: "scroll"; x: number; y: number; deltaX: number; deltaY: number }
  | { type: "text"; text: string }
  | { type: "key"; key: string };

export type BrowserAction =
  BrowserInput | { type: "open"; url: string } | { type: "view" } | { type: "close" };

export interface BrowserTarget {
  conversationId: string;
  taskId: string;
}

export interface FrameRequest extends BrowserTarget {
  streamId?: string;
  after?: number;
}

export interface ControlRequest extends BrowserTarget {
  streamId: string;
  enabled: boolean;
}

export interface InputRequest extends BrowserTarget {
  streamId: string;
  input: BrowserInput;
}

export type BrowserFrame =
  | { state: "waiting" | "closed"; desktop?: boolean }
  | {
      state: "live";
      streamId: string;
      sequence: number;
      jpeg?: string;
      width: number;
      height: number;
      controlled: boolean;
      desktop?: boolean;
      remote: boolean;
    };

export interface TaskBrowsers {
  preparePrivateField?(taskId: string, origin: string, selector: string): Promise<{
    execute(secret: string): Promise<{filled: true}>;
    dispose(): Promise<unknown>;
  }>;
  isLive(taskId: string): boolean;
  watchIsolated?(taskId: string, target: string): { id: string; close(): void } | undefined;
  perform(taskId: string, action: BrowserAction): Promise<{ jpeg: string } | { closed: true }>;
  frame(request: FrameRequest): Promise<BrowserFrame>;
  control(request: ControlRequest): Promise<void>;
  input(request: InputRequest): Promise<void>;
  releaseControls(): void;
  dispose(): void;
}
