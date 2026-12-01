import {
  agentAllowsGuestFiles,
  guestFilesEnabled,
  guestFileTooLarge,
  guestUploadRefusal,
  GUEST_MAX_FILE_BYTES,
  GUEST_MAX_SESSION_BYTES,
  GUEST_MAX_SESSION_FILES,
} from "./guest-session-files";

const published = { guest_access: true, guest_auth_mode: "regular", sandbox_enabled: true, active: true };

describe("guestFilesEnabled", () => {
  it("needs the file sandbox and signed-in guests", () => {
    expect(guestFilesEnabled(published)).toBe(true);
    expect(guestFilesEnabled({ ...published, sandbox_enabled: false })).toBe(false);
    expect(guestFilesEnabled({ ...published, sandbox_enabled: null })).toBe(false);
  });

  it("stays off for anonymous and password links", () => {
    expect(guestFilesEnabled({ ...published, guest_auth_mode: "public" })).toBe(false);
    expect(guestFilesEnabled({ ...published, guest_auth_mode: "password" })).toBe(false);
  });

  it("reads a missing mode as the sign-in default", () => {
    expect(guestFilesEnabled({ sandbox_enabled: true })).toBe(true);
  });
});

describe("agentAllowsGuestFiles", () => {
  it("also needs the agent to be published to guests and active", () => {
    expect(agentAllowsGuestFiles(published)).toBe(true);
    expect(agentAllowsGuestFiles({ ...published, guest_access: false })).toBe(false);
    expect(agentAllowsGuestFiles({ ...published, active: false })).toBe(false);
    expect(agentAllowsGuestFiles(null)).toBe(false);
  });
});

describe("guestUploadRefusal", () => {
  it("allows uploads below both limits", () => {
    expect(guestUploadRefusal([])).toBeUndefined();
    expect(guestUploadRefusal([{ size: 10 }, { size: 20 }])).toBeUndefined();
  });

  it("refuses once the session holds the maximum number of files", () => {
    const full = Array.from({ length: GUEST_MAX_SESSION_FILES }, () => ({ size: 1 }));
    expect(guestUploadRefusal(full)).toMatch(/already holds/);
    expect(guestUploadRefusal(full.slice(1))).toBeUndefined();
  });

  it("refuses once the session's storage is used up", () => {
    expect(guestUploadRefusal([{ size: GUEST_MAX_SESSION_BYTES }])).toMatch(/storage is full/);
    expect(guestUploadRefusal([{ size: GUEST_MAX_SESSION_BYTES - 1 }])).toBeUndefined();
  });
});

describe("guestFileTooLarge", () => {
  it("is true only above the per-file cap", () => {
    expect(guestFileTooLarge(GUEST_MAX_FILE_BYTES)).toBe(false);
    expect(guestFileTooLarge(GUEST_MAX_FILE_BYTES + 1)).toBe(true);
    expect(guestFileTooLarge(undefined)).toBe(false);
  });
});
