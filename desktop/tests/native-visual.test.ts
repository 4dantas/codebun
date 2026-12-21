import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const visualScript = join(import.meta.dir, "../native/scripts/visual.py");
const imageMagick = Bun.which("magick") ?? Bun.which("convert");

describe.skipIf(process.platform !== "linux" || !imageMagick)(
  "native visual check",
  () => {
    let sandbox: string;
    let references: string;
    let captures: string;
    let evidence: string;
    let fakeShot: string;

    const drawImage = (path: string, size: string, ...drawing: string[]) =>
      expect(
        Bun.spawnSync([
          imageMagick!,
          "-size",
          size,
          "xc:white",
          ...drawing,
          path,
        ]).exitCode,
      ).toBe(0);

    const paintSquare = ["-fill", "black", "-draw", "rectangle 2,3 4,5"];

    const runVisualCheck = (
      extraArguments: string[] = [],
      environment: object = {},
    ) => {
      const completed = Bun.spawnSync(
        [
          "python3",
          "-B",
          visualScript,
          references,
          "--shot",
          fakeShot,
          ...extraArguments,
        ],
        {
          env: {
            ...process.env,
            TMPDIR: sandbox,
            FAKE_CAPTURES: captures,
            CODEBUN_EVIDENCE_DIR: evidence,
            ...environment,
          },
        },
      );
      return {
        exitCode: completed.exitCode,
        output: completed.stdout.toString(),
      };
    };

    beforeEach(() => {
      sandbox = mkdtempSync(join(tmpdir(), "native-visual-"));
      references = join(sandbox, "references");
      captures = join(sandbox, "captures");
      evidence = join(sandbox, "evidence");
      fakeShot = join(sandbox, "shot.sh");
      mkdirSync(references);
      mkdirSync(captures);
      writeFileSync(
        fakeShot,
        '#!/bin/sh\n[ -z "$CODEBUN_UI_FRAME" ] || exit 9\ncp "$FAKE_CAPTURES/$CODEBUN_UI_SIZE.png" "$1"\n',
      );
      chmodSync(fakeShot, 0o755);
      drawImage(join(references, "chat-40x30.png"), "40x30");
      drawImage(join(captures, "40x30.png"), "40x30");
    });

    afterEach(() => rmSync(sandbox, { recursive: true, force: true }));

    test("passes identical captures and keeps them as evidence", () => {
      const check = runVisualCheck();
      expect(check.output).toContain("1 matched, 0 failed");
      expect(check.exitCode).toBe(0);
      expect(readdirSync(evidence).sort()).toEqual([
        "visual-chat-40x30-actual.png",
        "visual-report.txt",
      ]);
      expect(readdirSync(references)).toEqual(["chat-40x30.png"]);
    });

    test("reports how much and where a capture differs", () => {
      drawImage(join(captures, "40x30.png"), "40x30", ...paintSquare);
      const check = runVisualCheck();
      expect(check.output).toContain(
        "FAIL chat-40x30.png: 9 different pixels in region 3x3+2+3",
      );
      expect(check.exitCode).toBe(1);
      expect(readdirSync(evidence)).toContain("visual-chat-40x30-diff.png");
    });

    test("accepts differences within the allowed pixel count", () => {
      drawImage(join(captures, "40x30.png"), "40x30", ...paintSquare);
      expect(runVisualCheck(["--max-different-pixels", "9"]).exitCode).toBe(0);
    });

    test("checks every size and keeps going after a failed one", () => {
      drawImage(join(references, "20x10.png"), "20x10");
      drawImage(join(references, "50x50.png"), "50x50");
      drawImage(join(captures, "50x50.png"), "51x50");
      const check = runVisualCheck();
      expect(check.output).toContain(
        "FAIL 20x10.png: capture failed with exit code 1",
      );
      expect(check.output).toContain(
        "FAIL 50x50.png: image is 51x50, reference is 50x50",
      );
      expect(check.output).toContain("1 matched, 2 failed");
    });

    test("keeps temporary artifacts only when something differs", () => {
      const temporaryFolders = () =>
        readdirSync(sandbox).filter((name) =>
          name.startsWith("codebun-visual-"),
        );
      runVisualCheck([], { CODEBUN_EVIDENCE_DIR: "" });
      expect(temporaryFolders()).toEqual([]);
      drawImage(join(captures, "40x30.png"), "40x30", ...paintSquare);
      runVisualCheck([], { CODEBUN_EVIDENCE_DIR: "" });
      expect(temporaryFolders()).toHaveLength(1);
    });

    test("keeps the capture's stdin open so the app does not quit early", () => {
      writeFileSync(
        fakeShot,
        '#!/bin/sh\ntimeout 0.2 cat\n[ $? = 124 ] || exit 3\n[ -z "$CODEBUN_UI_FRAME" ] || exit 9\ncp "$FAKE_CAPTURES/$CODEBUN_UI_SIZE.png" "$1"\n',
      );
      expect(runVisualCheck().output).toContain("1 matched, 0 failed");
    });

    test("counts opacity differences across the full frame exactly", () => {
      drawImage(join(references, "1280x900.png"), "1280x900");
      drawImage(
        join(captures, "1280x900.png"),
        "1280x900",
        "-alpha",
        "set",
        "-channel",
        "A",
        "-evaluate",
        "set",
        "50%",
        "+channel",
        "-fill",
        "white",
        "-draw",
        "point 1279,899",
      );
      const check = runVisualCheck(["--max-different-pixels", "1151998"], {
        CODEBUN_UI_FRAME: "1,2,3,4",
      });
      expect(check.output).toContain(
        "1151999 different pixels in region 1280x900+0+0",
      );
      expect(check.exitCode).toBe(1);
    });

    test("refuses a folder without references", () => {
      rmSync(join(references, "chat-40x30.png"));
      expect(runVisualCheck().exitCode).toBe(2);
    });
  },
);
