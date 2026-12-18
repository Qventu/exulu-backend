/**
 * apiKeysCreateOne in the generated schema: declared together with its input
 * and payload when the users table is part of the schema, absent otherwise
 * (the payload returns the `user` type).
 */
import { printSchema } from "graphql";
import type { ExuluTableDefinition } from "@EXULU_TYPES/exulu-table-definition";
import { createSDL } from "./index";

const stub = (singular: string, plural: string, type: string) =>
  ({
    type,
    name: { singular, plural },
    RBAC: false,
    fields: [{ name: "name", type: "text" }],
  }) as unknown as ExuluTableDefinition;

// Global defs reference transcription_job, so it accompanies every build
// (same as statistics.resolver.test.ts).
const transcriptionJob = stub("transcription_job", "transcription_jobs", "jobs");
const users = stub("user", "users", "users");

describe("apiKeysCreateOne in the schema", () => {
  it("is a mutation with a resolver when the users table is present", () => {
    const schema = createSDL([users, transcriptionJob], [], [], {} as any, []);
    const sdl = printSchema(schema);
    expect(sdl).toContain("apiKeysCreateOne(input: ApiKeyCreateInput!): ApiKeyCreatePayload!");
    expect(sdl).toMatch(/type ApiKeyCreatePayload \{\s+item: user!\s+key: String!\s+\}/);
    expect(schema.getMutationType()?.getFields().apiKeysCreateOne?.resolve).toBeInstanceOf(Function);
  });

  it("is left out of a schema without the users table", () => {
    const sdl = printSchema(createSDL([transcriptionJob], [], [], {} as any, []));
    expect(sdl).not.toContain("apiKeysCreateOne");
  });
});

describe("role type in the schema", () => {
  it("exposes the inference right as a nullable Boolean", () => {
    const roles = {
      type: "roles",
      name: { singular: "role", plural: "roles" },
      RBAC: false,
      fields: [
        { name: "name", type: "text" },
        { name: "inference", type: "boolean" },
      ],
    } as unknown as ExuluTableDefinition;
    const sdl = printSchema(createSDL([roles, transcriptionJob], [], [], {} as any, []));
    expect(sdl).toMatch(/type role \{[^}]*inference: Boolean\b/);
  });
});
