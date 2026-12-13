import { expect, test } from "bun:test";
import { DictationPreview } from "../src/adapters/voice/dictation-preview";

test("dictation keeps earlier words across multiple overlapping windows and revises the end", () => {
  const preview = new DictationPreview();
  const speech = (tokens: string[], timestamps: number[]) => ({
    text: tokens.join("").trim(),
    tokens,
    timestamps,
  });
  const beginning = speech(
    [" A", " grava", "ção", " começou", " e", " vai", " conti"],
    [0, 2, 2.3, 4, 5, 6, 7],
  );
  expect(preview.revise(beginning, { start: 0, end: 8 })).toBe(
    "A gravação começou e vai conti",
  );
  const middle = speech(
    [" çou", " e", " vai", " continuar", " por", " muito", " tempo."],
    [0, 1, 2.1, 3, 4, 6, 7],
  );
  expect(preview.revise(middle, { start: 4, end: 12 })).toBe(
    "A gravação começou e vai continuar por muito tempo.",
  );
  const end = speech(
    [" Por", " MUITO", " tempo", " sem", " parar."],
    [0, 1.9, 3, 4, 7],
  );
  expect(preview.revise(end, { start: 8, end: 16 })).toBe(
    "A gravação começou e vai continuar por MUITO tempo sem parar.",
  );
});

test("repeated words align by speech time and identical revisions do not redraw", () => {
  const preview = new DictationPreview();
  preview.revise(
    {
      text: "teste sim sim sim agora",
      tokens: [" teste", " sim", " sim", " sim", " agora"],
      timestamps: [0, 2, 5, 6, 7],
    },
    { start: 0, end: 8 },
  );
  const repeated = {
    text: "Sim sim agora mesmo",
    tokens: [" Sim", " sim", " agora", " mesmo"],
    timestamps: [1, 2, 3, 4],
  };
  expect(preview.revise(repeated, { start: 4, end: 12 })).toBe(
    "teste sim sim sim agora mesmo",
  );
  expect(preview.revise(repeated, { start: 4, end: 12 })).toBeUndefined();
});

test("previews without token times still keep speech outside the window", () => {
  const preview = new DictationPreview();
  preview.revise({ text: "um dois três quatro" }, { start: 0, end: 8 });
  expect(
    preview.revise({ text: "três quatro cinco seis" }, { start: 4, end: 12 }),
  ).toBe("um dois três quatro cinco seis");
  expect(preview.revise({ text: "sete oito" }, { start: 13, end: 21 })).toBe(
    "um dois três quatro cinco seis sete oito",
  );
});
