import type { Conversation } from "../api/host";
import { drawingInstructions, parseDrawingReply, readDrawingRequest } from "./speech";

interface WhiteboardRequest {
  conversationId: string;
  request: string;
}

interface DrawingPlanInput extends WhiteboardRequest {
  scene: unknown[];
}

export interface WhiteboardHost {
  isDisabled(): boolean;
  invalidDrawingMessage(): string;
  session(): {
    conversation: Pick<Conversation, "id">;
    readOnlyTurn(
      prompt: string,
      instructions: string,
      options: { canReadWorkspace: boolean },
    ): Promise<string>;
  };
  sessionContext(): string;
  emitRequest(payload: WhiteboardRequest): void;
}

export function createWhiteboardService(host: WhiteboardHost) {
  return {
    commands: {
      planWhiteboardDrawing: async ({ request, scene, conversationId }: DrawingPlanInput) => {
        const session = host.session();
        if (session.conversation.id !== conversationId || host.isDisabled()) return [];
        const reply = await session.readOnlyTurn(
          JSON.stringify({ request, scene, session: host.sessionContext() }),
          drawingInstructions,
          { canReadWorkspace: true },
        );
        return parseDrawingReply(reply, host.invalidDrawingMessage);
      },
    },
    interceptDrawingCommand: (message: string) => {
      const request = host.isDisabled() ? undefined : readDrawingRequest(message);
      if (!request) return false;
      host.emitRequest({ conversationId: host.session().conversation.id, request });
      return true;
    },
  };
}
