/**
 * The `upload` helper every tool's execute receives: stores bytes in the
 * instance's object storage under the calling user's prefix and returns a
 * presigned GET URL plus the durable key.
 *
 * Lives in its own module because two callers build it: the agent path
 * (convert-exulu-tools-to-ai-sdk-tools.ts) and the direct tool API
 * (exulu/tool-api-route.ts). A tool must get the same helper on both.
 */
import { PutObjectCommand, S3Client, S3ServiceException } from "@aws-sdk/client-s3";
import { randomUUID } from "node:crypto";

import type { allFileTypes } from "@EXULU_TYPES/models/agent";
import type { User } from "@EXULU_TYPES/models/user";
import type { ExuluConfig } from "@SRC/exulu/app";
import { getMimeType } from "@SRC/exulu/session-file-write";
import { getPresignedUrl } from "@SRC/uppy";

export type ToolUpload = (file: {
  name: string;
  data: string | Uint8Array | Buffer;
  type: allFileTypes;
  tags?: string[];
}) => Promise<{ url: string; key: string } | undefined>;

const generateS3Key = (filename: string) => `${randomUUID()}-${filename}`;

let s3Client: S3Client | undefined;

/** Undefined when the instance has no file uploads configured. */
export const buildToolUpload = (
  exuluConfig: ExuluConfig | undefined,
  user: User | undefined,
): ToolUpload | undefined => {
  const uploads = exuluConfig?.fileUploads;
  if (!uploads?.s3endpoint || !uploads?.s3key || !uploads?.s3secret || !uploads?.s3Bucket) {
    return undefined;
  }

  s3Client ??= new S3Client({
    region: uploads.s3region,
    forcePathStyle: true,
    endpoint: uploads.s3endpoint,
    credentials: {
      accessKeyId: uploads.s3key ?? "",
      secretAccessKey: uploads.s3secret ?? "",
    },
  });
  const client = s3Client;

  return async ({ name, data, type }) => {
    const mime = getMimeType(type);
    const prefix = uploads.s3prefix ? `${uploads.s3prefix.replace(/\/$/, "")}/` : "";
    const key = `${prefix}${user?.id}/${generateS3Key(name)}${type}`;
    const command = new PutObjectCommand({
      Bucket: uploads.s3Bucket,
      Key: key,
      Body: data,
      ContentType: mime,
    });
    try {
      await client.send(command);
      // A presigned GET URL (usable immediately) plus the durable
      // bucket-prefixed key (re-presignable later via /s3/download).
      const bucket = uploads.s3Bucket ?? "";
      const presignedUrl = await getPresignedUrl(bucket, key, exuluConfig as ExuluConfig);
      return { url: presignedUrl, key: `${bucket}/${key}` };
    } catch (caught: any) {
      if (caught instanceof S3ServiceException && caught.name === "EntityTooLarge") {
        throw new Error(`[EXULU] Error from S3 while uploading object to ${uploads.s3Bucket}. \
                                      The object was too large. To upload objects larger than 5GB, use the S3 console (160GB max) \
                                      or the multipart upload API (5TB max).`);
      } else if (caught instanceof S3ServiceException) {
        throw new Error(
          `[EXULU] Error from S3 while uploading object to ${uploads.s3Bucket}.  ${caught.name}: ${caught.message}`,
        );
      } else {
        throw caught;
      }
    }
  };
};
