import type { Conversation, HostContext } from "../api/host";
import { drawingInstructions, parseDrawingReply, readCallDrawingRequest } from "./speech";

interface WhiteboardSpeech {
  conversationId: string;
  speech: string;
  fromCall: boolean;
}

interface DrawingRequest {
  conversationId: string;
  speech: string;
  scene: unknown[];
}

export interface WhiteboardHost {
  isDisabled(): boolean;
  featureOffMessage(): string;
  invalidDrawingMessage(): string;
  session(): {
    conversation: Pick<Conversation, "id">;
    readOnlyTurn: HostContext["readOnlyTurn"];
  };
  recording: {
    start(): Promise<void>;
    stop(): Promise<unknown>;
    cancel(): void;
  };
  emitSpeech(payload: WhiteboardSpeech): void;
  toast: HostContext["toast"];
}

export function createWhiteboardService(host: WhiteboardHost) {
  function emitDrawingSpeech(speech: string, fromCall: boolean) {
    if (host.isDisabled()) {
      host.toast("error", host.featureOffMessage());
      return;
    }
    host.emitSpeech({
      conversationId: host.session().conversation.id,
      speech,
      fromCall,
    });
  }

  return {
    commands: {
      whiteboardRecord: () => {
        if (host.isDisabled()) throw new Error(host.featureOffMessage());
        return host.recording.start();
      },
      whiteboardStop: async () => {
        await host.recording.stop();
      },
      whiteboardCancel: () => host.recording.cancel(),
      planWhiteboardDrawing: async ({ speech, scene, conversationId }: DrawingRequest) => {
        const session = host.session();
        if (session.conversation.id !== conversationId || host.isDisabled()) return [];
        const reply = await session.readOnlyTurn(
          JSON.stringify({ speech, scene }),
          drawingInstructions,
        );
        return parseDrawingReply(reply, host.invalidDrawingMessage);
      },
    },
    receiveDictation: (speech: string) => emitDrawingSpeech(speech, false),
    interceptCallSpeech: (utterance: string) => {
      const drawing = readCallDrawingRequest(utterance);
      if (!drawing) return false;
      emitDrawingSpeech(drawing, true);
      return true;
    },
  };
}
