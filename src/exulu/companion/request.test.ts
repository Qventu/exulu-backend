import { GraphQLError } from "graphql";
import { admitCompanionUser, companionRequestState } from "./request";

const env = { EXULU_COMPANION_KEY: "k".repeat(32) } as NodeJS.ProcessEnv;
const ext = { id: 7, email: "a@b.c", role: { name: "external" } } as any;
const staff = { id: 1, email: "s@b.c", role: { name: "default" } } as any;

describe("companionRequestState", () => {
  test("no header is absent", () => expect(companionRequestState({}, env)).toBe("absent"));
  test("matching key is valid", () =>
    expect(companionRequestState({ "x-exulu-companion": "k".repeat(32) }, env)).toBe("valid"));
  test("wrong key, shorter key, array value are invalid", () => {
    expect(companionRequestState({ "x-exulu-companion": "x".repeat(32) }, env)).toBe("invalid");
    expect(companionRequestState({ "x-exulu-companion": "k" }, env)).toBe("invalid");
    expect(companionRequestState({ "x-exulu-companion": ["k".repeat(32), "k"] }, env)).toBe("invalid");
  });
  test("header with no key configured is invalid, not absent", () =>
    expect(companionRequestState({ "x-exulu-companion": "anything" }, {} as NodeJS.ProcessEnv)).toBe("invalid"));
  test("empty header value is invalid", () =>
    expect(companionRequestState({ "x-exulu-companion": "" }, env)).toBe("invalid"));
});

describe("admitCompanionUser", () => {
  test("absent leaves the user untouched", () => expect(admitCompanionUser("absent", staff)).toBe(staff));
  test("absent leaves a super admin untouched", () => {
    const admin = { ...staff, super_admin: true };
    expect(admitCompanionUser("absent", admin)).toBe(admin);
  });
  test("invalid throws", () =>
    expect(() => admitCompanionUser("invalid", ext)).toThrow("Companion key rejected."));
  test("valid refuses staff", () =>
    expect(() => admitCompanionUser("valid", staff)).toThrow("cannot be used through the companion"));
  test("valid refuses super admin even with role external missing", () =>
    expect(() => admitCompanionUser("valid", { ...staff, super_admin: true })).toThrow());
  test("valid refuses super admin even with role external", () =>
    expect(() => admitCompanionUser("valid", { ...ext, super_admin: true })).toThrow(
      "This account cannot be used through the companion server.",
    ));
  test("refusals are GraphQLErrors with FORBIDDEN and HTTP 403", () => {
    for (const [state, user] of [["invalid", ext], ["valid", staff]] as const) {
      let thrown: any;
      try {
        admitCompanionUser(state, user);
      } catch (e) {
        thrown = e;
      }
      expect(thrown).toBeInstanceOf(GraphQLError);
      expect(thrown.extensions).toEqual({ code: "FORBIDDEN", http: { status: 403 } });
    }
  });
  test("valid marks an external user", () =>
    expect(admitCompanionUser("valid", ext)).toEqual({ ...ext, via_companion: true }));
});
