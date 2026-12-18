import { createHash } from "node:crypto";

const sortKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      out[key] = sortKeys((value as Record<string, unknown>)[key]);
    }
    return out;
  }
  return value;
};

/** sha256 over name, description and the input schema with object keys sorted at every level. */
export const fingerprintTool = (tool: { name: string; description?: string; inputSchema?: unknown }): string =>
  createHash("sha256")
    .update(
      JSON.stringify({
        name: tool.name,
        description: tool.description ?? "",
        inputSchema: sortKeys(tool.inputSchema ?? null),
      }),
    )
    .digest("hex");
