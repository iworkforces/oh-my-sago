import { Media } from "@opencode/ai";
import { Context, Effect, Fiber } from "effect";

type ImageContent = {
  readonly uri: string;
  readonly content: string;
  readonly encoding: "base64";
  readonly mime: string;
};
type HostImage = {
  readonly normalize: (
    resource: string,
    content: ImageContent,
  ) => Effect.Effect<ImageContent, unknown>;
};
export type InlineImageNormalizer = (bytes: Buffer, name: string | undefined) => Promise<Buffer>;

const imageService = Context.Service<HostImage>("@opencode/Image");
const qualifiedHosts: ReadonlySet<string> = new Set(["2.4.1", "2.4.2"]);

/** The qualified hosts run the Promise prompt hook in the materializer's Effect context. */
export function promptImageNormalizer(version: string): InlineImageNormalizer | undefined {
  // This service is not a public plugin surface. Keep the exact-byte fallback on other hosts.
  if (!qualifiedHosts.has(version)) return undefined;
  const fiber = Fiber.getCurrent();
  if (fiber === undefined) return undefined;
  const service = Context.getOrUndefined(fiber.context, imageService);
  if (service === undefined) return undefined;
  const run = Effect.runPromiseWith(fiber.context);
  return async (bytes, name) => {
    // The host sniffs content, not the caller's MIME. Its BMP check is not in @opencode/ai.
    const isBmp =
      bytes.length >= 18 &&
      bytes.toString("ascii", 0, 2) === "BM" &&
      [12, 16, 40, 52, 56, 64, 108, 124].includes(bytes.readUInt32LE(14)) &&
      bytes.readUInt32LE(10) >= 14 + bytes.readUInt32LE(14);
    const mime = isBmp ? "image/bmp" : Media.detectMediaType(bytes);
    switch (mime) {
      case "image/bmp":
      case "image/gif":
      case "image/jpeg":
      case "image/png":
      case "image/webp": {
        const resource = name ?? "inline attachment";
        return run(
          service
            .normalize(resource, {
              uri: resource,
              content: bytes.toString("base64"),
              encoding: "base64",
              mime,
            })
            .pipe(
              Effect.map((result) => Buffer.from(result.content, "base64")),
              // Admission still runs the native operation and reports its own attachment errors.
              Effect.orElseSucceed(() => bytes),
            ),
        );
      }
      case undefined:
      default:
        return bytes;
    }
  };
}
