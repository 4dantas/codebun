import { expect, test } from "bun:test";
import type { Coordinator } from "../../src/application/coordinator";
import { textIn } from "../../src/i18n/core";
import { Voice, callTimings, type VoiceEngine } from "../src/host/voice/voice";

const requests = [
  "Sem abrir mão da qualidade, do layout e da confiabilidade da implementação.",
  "Quero entender por que a voz e a entonação ficam tão robóticas aqui.",
  "Pode investigar por que a página de pagamentos trava no celular toda manhã?",
  "Antes de mexer no projeto confira a documentação e os testes da biblioteca.",
  "Me explique como o aplicativo reconhece minha fala quando faço uma pausa longa.",
  "Preciso de uma estimativa de custos e desempenho para os próximos meses.",
  "Vamos revisar a segurança e a acessibilidade da tela de login com calma.",
  "Como posso importar minhas fotos e separar tudo por lugar e por ano?",
  "Monte uma lista de compras para quatro pessoas que vão viajar no sábado.",
  "O cliente pediu uma proposta mais curta, com um resumo no primeiro parágrafo.",
  "Compare as duas versões do contrato e destaque só o que foi alterado.",
  "Me ajude a preparar três perguntas para a entrevista com a nova equipe.",
  "Mostre os passos para reproduzir o erro antes de sugerir qualquer mudança.",
  "Ainda estou pensando, mas acho que precisamos organizar o cronograma da semana.",
  "Queria traduzir a apresentação para o espanhol mantendo o tom informal do original.",
  "Qual é a diferença entre o que foi planejado e o que já funciona?",
  "Procure no histórico da conversa se eu já tinha falado sobre o orçamento.",
  "Quero uma receita de pão com os ingredientes que eu tenho em casa.",
  "Tem como dividir a pesquisa em partes para cada pessoa cuidar de uma?",
  "Me diga se já chegaram os resultados da análise que pedi mais cedo.",
];

const followUps = [
  "Muito obrigado!",
  "Não pode desligar.",
  "Como se diz tchau em inglês?",
  "Pode terminar os testes e me avisar? Tchau.",
  "Tchau... espera, tenho outra pergunta.",
];

const goodbyes = [
  "Ah, então. Pode terminar. Tchau.",
  "Tchau, tchau!",
  "Valeu, até amanhã.",
  "Tá bom. Obrigada, até mais!",
  "Perfeito, pode encerrar a ligação. Tchau!",
];

function simulateAudio(utterances: string[], play: (text: string) => void): Partial<VoiceEngine> {
  return {
    voiceInstalled: () => true,
    kokoroState: () => undefined,
    warmSpeech() {},
    stopSpeechEngine() {},
    stopRecognition() {},
    tone: () => ({ done: Promise.resolve(), stop() {} }),
    startDictation: async (options) => {
      const words = options?.untilSilence ? utterances.shift() : "";
      if (words === undefined) throw new Error("Expected the call to close");
      const text = Promise.resolve(words);
      return { text, stop: () => text, cancel() {} };
    },
    speak(text, language, options) {
      let isStopped = false;
      const done = Promise.resolve(options?.playAfter).then(() => {
        if (isStopped) return;
        const finish = options?.onPiece?.({ text, durationMs: 0, frameMs: 50, levels: [] });
        play(text);
        finish?.();
      });
      return { done, stop: () => { isStopped = true; } };
    },
  };
}

function simulateCall(request: string, followUp: string, goodbye: string) {
  const spoken: string[] = [];
  const prompts: string[] = [];
  const acknowledged = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const attendant = { id: "call", engine: "codex", session: { capabilities: {} } };
  const core = {
    attendant, main: attendant, tasks: [], conversation: { id: "conversation" },
    store: { preference() {}, messages: () => [] },
    log() {}, on() {}, off() {}, cachedModels: () => [],
    openCall: async () => attendant,
    callPending: () => false,
    async callTurn(heard: string) {
      prompts.push(heard);
      if (heard === request) await acknowledged.promise;
      return { answer: "Resposta.", shouldEndCall: false };
    },
    closeCall: closed.resolve,
  };
  const engine = simulateAudio([request, followUp, goodbye], (text) => {
    spoken.push(text);
    if (prompts.length === 1) acknowledged.resolve();
  });
  const voice = new Voice({
    engine, core: () => core as unknown as Coordinator, locale: () => "pt",
    welcome: () => false, interceptCallSpeech: () => false,
    changed() {}, level() {}, speech() {}, hearing() {}, dictationPreview() {}, piece() {},
    report: (_, error) => closed.reject(error),
    toast: (_, text) => closed.reject(new Error(text)),
  });
  voice.callStart();
  return closed.promise.then(() => ({ spoken, prompts }));
}

test("500 three-turn calls acknowledge a long request, retain the follow-up and close locally", async () => {
  const previousDelay = callTimings.acknowledgeAfter;
  callTimings.acknowledgeAfter = 0;
  const conversations = new Set<string>();
  try {
    for (const request of requests) {
      for (const followUp of followUps) {
        for (const goodbye of goodbyes) {
          const { spoken, prompts } = await simulateCall(request, followUp, goodbye);
          expect(prompts).toEqual([request, followUp]);
          expect(spoken).toHaveLength(5);
          expect(spoken.slice(2)).toEqual(["Resposta.", "Resposta.", textIn("pt", "call.farewell")]);
          if (request === requests[0])
            expect(spoken[1]).toContain("qualidade, layout e confiabilidade");
          conversations.add([request, followUp, goodbye].join("\n"));
        }
      }
    }
    expect(conversations.size).toBe(500);
  } finally {
    callTimings.acknowledgeAfter = previousDelay;
  }
}, 15000);
