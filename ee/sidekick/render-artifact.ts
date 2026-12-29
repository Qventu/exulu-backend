import { randomUUID } from "node:crypto";
import type { UIMessageChunk } from "ai";
import { z } from "zod";

export const screenshotInput = z.object({
  filename: z
    .string()
    .max(200)
    .regex(/^[^/\\:\r\n]+\.html?$/i)
    .refine((name) => !name.includes("\0"))
    .describe("HTML filename at the session root, no directories or URLs."),
  width: z.number().int().min(320).max(1600).optional(),
  height: z.number().int().min(320).max(1200).optional(),
  steps: z
    .array(
      z.object({
        action: z.enum(["click", "fill", "select", "press", "scroll", "waitFor"]),
        selector: z
          .string()
          .trim()
          .min(1)
          .max(180)
          .regex(/^(?!.*>>)[^\r\n]+$/)
          .describe("CSS selector for one element in the artifact."),
        value: z
          .string()
          .max(400)
          .optional()
          .describe(
            "Text to fill, option value to select or Enter, Space or Escape for a synthetic key press.",
          ),
      }),
    )
    .max(16)
    .optional(),
  settleMs: z
    .number()
    .int()
    .min(0)
    .max(2000)
    .optional()
    .describe("Additional delay after the last step for asynchronous UI."),
  sampleResponses: z
    .array(z.string().max(4096))
    .max(8)
    .optional()
    .describe(
      "For connected apps only. Simulate a viewer and return these synthetic GraphQL JSON response bodies in order. Never use real credentials. Use [] for a signed-out viewer.",
    ),
});

type ScreenshotRequest = z.infer<typeof screenshotInput>;
type Review = {
  result: string;
  image?: Buffer;
  thumbnail?: string;
};
export type RenderArtifact = (html: string, input: ScreenshotRequest) => Promise<Review>;

// Only a streaming Sidekick turn can supply a renderer. Never take a URL,
// filename, tool id or model-facing text from the callback.
const renderers = new WeakMap<object, RenderArtifact>();
export const artifactRenderer = (request?: object) => request && renderers.get(request);

const jpeg = (limit: number) =>
  z
    .string()
    .max(limit)
    .regex(/^data:image\/jpeg;base64,\/9j\/[a-zA-Z0-9+/]+={0,2}$/);
const reply = z.union([
  z
    .object({
      image: jpeg(5_000_023),
      thumbnail: jpeg(32768),
      overflow: z.boolean(),
      errors: z.number().int().min(0).max(999),
    })
    .strict(),
  z
    .object({
      error: z.enum(["unsupported", "timeout", "step", "large"]),
      step: z.number().int().min(1).max(16).optional(),
    })
    .strict(),
]);

// Canvas encodes a baseline or progressive JPEG. Bound the encoded dimensions
// as well as payload size before forwarding bytes supplied by a client.
function jpegSize(url: string) {
  const bytes = Buffer.from(url.slice("data:image/jpeg;base64,".length), "base64");
  if (bytes.at(-2) !== 0xff || bytes.at(-1) !== 0xd9) return;
  for (let i = 2; i + 9 < bytes.length && bytes[i] === 0xff; ) {
    const marker = bytes[i + 1];
    const length = bytes.readUInt16BE(i + 2);
    if (length < 2 || i + 2 + length > bytes.length || marker === 0xda) return;
    if (marker === 0xc0 || marker === 0xc2) {
      if (length < 11 || bytes[i + 4] !== 8) return;
      return { bytes, height: bytes.readUInt16BE(i + 5), width: bytes.readUInt16BE(i + 7) };
    }
    i += 2 + length;
  }
  return undefined;
}

const pending = new Map<
  string,
  {
    userId: number;
    session: string;
    accept: (response: z.infer<typeof reply>) => boolean;
  }
>();

export function submitArtifactReview(userId: number, session: string, id: string, body: unknown) {
  const task = pending.get(id);
  if (!task || task.userId !== userId || task.session !== session) return false;
  const parsed = reply.safeParse(body);
  return parsed.success && task.accept(parsed.data);
}

const unavailable = {
  result: "No preview received from the IMP tab. Visual review is incomplete.",
};

function decodeReview(data: z.infer<typeof reply>, input: ScreenshotRequest): Review | undefined {
  if ("error" in data) {
    const results = {
      step: `Preview stopped at step ${data.step ?? "?"}. Check the selector, visibility and value.`,
      large: "Try a smaller viewport for this preview.",
      timeout: unavailable.result,
      unsupported: "The IMP tab could not render this artifact. Visual review is incomplete.",
    };
    return { result: results[data.error] };
  }
  const { width = 1200, height = 800, steps = [], sampleResponses } = input;
  const image = jpegSize(data.image);
  const thumb = jpegSize(data.thumbnail);
  if (
    !image ||
    image.width !== width ||
    image.height !== height ||
    !thumb ||
    !thumb.width ||
    !thumb.height ||
    Math.max(thumb.width, thumb.height) > 512
  )
    return undefined;
  const state = sampleResponses?.length
    ? "Simulated viewer with sample data."
    : "No viewer identity.";
  return {
    image: image.bytes,
    thumbnail: data.thumbnail,
    result:
      `Approximate canvas preview, ${width} × ${height}. Steps completed: ${steps.length}. Script errors: ${data.errors}. ${state}` +
      (data.overflow ? " Horizontal overflow detected." : ""),
  };
}

// Insert the request downstream of the SDK's persistence handler. Only the
// live tab sees it. The tool result itself still follows the normal path.
export function openArtifactReviews(
  request: object,
  userId: number,
  session: string,
  signal: AbortSignal,
) {
  let active = 0;
  return new TransformStream<UIMessageChunk, UIMessageChunk>({
    start(controller) {
      renderers.set(
        request,
        (html, input) =>
          new Promise<Review>((resolve) => {
            if (signal.aborted) return resolve(unavailable);
            if (active >= 2 || pending.size >= 64)
              return resolve({ result: "Preview is busy. Retry one capture at a time." });
            const {
              width = 1200,
              height = 800,
              steps = [],
              settleMs = 100,
              sampleResponses,
            } = input;
            const id = randomUUID();
            const finish = (review: Review) => {
              pending.delete(id);
              active--;
              clearTimeout(timer);
              signal.removeEventListener("abort", cancel);
              resolve(review);
            };
            const cancel = () => finish(unavailable);
            const timer = setTimeout(cancel, 15000);
            signal.addEventListener("abort", cancel, { once: true });
            active++;
            pending.set(id, {
              userId,
              session,
              accept(data) {
                const review = decodeReview(data, input);
                if (!review) return false;
                finish(review);
                return true;
              },
            });
            try {
              controller.enqueue({
                type: "data-artifact-capture",
                transient: true,
                data: { id, session, html, width, height, steps, settleMs, sampleResponses },
              });
            } catch {
              cancel();
            }
          }),
      );
    },
  });
}
