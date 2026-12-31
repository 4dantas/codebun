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
  preferences(): {
    preference(key: string): string | undefined;
    setPreference(key: string, value: string): void;
    deletePreference(key: string): void;
  };
  emitRequest(payload: WhiteboardRequest): void;
}

const drawingKey = (conversationId: string) => `whiteboard:${conversationId}`;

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
      readWhiteboardDrawing: ({ conversationId }: { conversationId: string }) =>
        host.preferences().preference(drawingKey(conversationId)) ?? null,
      saveWhiteboardDrawing: ({ conversationId, drawing }: { conversationId: string; drawing: string | null }) => {
        if (drawing === null) host.preferences().deletePreference(drawingKey(conversationId));
        else host.preferences().setPreference(drawingKey(conversationId), drawing);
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
