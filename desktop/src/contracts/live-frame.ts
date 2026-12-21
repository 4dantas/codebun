import { z } from "zod";

export const maxJpegCharacters = 2_000_000;
export const jpegPrefix = "/9j/";

export const remoteCapture = z.object({
  jpeg: z.string().startsWith(jpegPrefix).max(maxJpegCharacters).optional(),
});

export function isJpegCapture(jpeg: string) {
  return jpeg.startsWith(jpegPrefix) && jpeg.length <= maxJpegCharacters;
}
