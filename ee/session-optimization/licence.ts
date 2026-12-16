import { checkLicense } from "@EE/entitlements.ts";

/**
 * Session optimization measures are an enterprise feature: unlicensed installations
 * never apply them. Read at call time: the licence is an environment variable.
 */
export const sessionOptimizationLicensed = (): boolean =>
    checkLicense()["session-optimization"] === true;
