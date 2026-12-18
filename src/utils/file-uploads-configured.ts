import type { ExuluConfig } from "@SRC/exulu/app/index";

/** True when S3 file uploads are configured completely (region, key, secret and bucket). */
export const fileUploadsConfigured = (config?: Pick<ExuluConfig, "fileUploads">): boolean =>
  !!config?.fileUploads &&
  !!config.fileUploads.s3region &&
  !!config.fileUploads.s3key &&
  !!config.fileUploads.s3secret &&
  !!config.fileUploads.s3Bucket;
