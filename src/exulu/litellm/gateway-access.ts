import type { User } from "@EXULU_TYPES/models/user";

export type GatewayAccess = { allowed: true } | { allowed: false; code: 403; reason: string };

const AGENTS_KEY_REASON = "Agents-scoped API keys cannot use the model gateway.";
const NO_INFERENCE_REASON =
  "Your role does not have the Inference right, which is required for the model gateway.";

/**
 * Who may use the /litellm/:project model gateway.
 * - Agents-scoped API keys: never.
 * - Super-admin people: always. Keys never pass this way, whatever their flag says.
 * - Everyone else: only when their role row has `inference === true`. A missing
 *   role, a dangling role id (a bare string) or any non-true value is refused.
 */
export const checkGatewayAccess = (user: User): GatewayAccess => {
  const isKey = user.type === "api";
  if (isKey && user.scope_mode === "agents") {
    return { allowed: false, code: 403, reason: AGENTS_KEY_REASON };
  }
  if (!isKey && user.super_admin === true) {
    return { allowed: true };
  }
  const role = user.role as unknown;
  const inference =
    role !== null && typeof role === "object" ? (role as { inference?: unknown }).inference : undefined;
  if (inference === true) {
    return { allowed: true };
  }
  return { allowed: false, code: 403, reason: NO_INFERENCE_REASON };
};
