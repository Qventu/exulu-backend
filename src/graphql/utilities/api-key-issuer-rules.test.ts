import {
  assertApiKeyRemovable,
  assertNoSuperAdminKey,
  assertPlatformKeyHasRole,
  canAssignRoles,
  canIssueApiKeys,
  prepareApiKeyCreate,
  prepareApiKeyUpdate,
  type IssuerDeps,
} from "./api-key-issuer-rules";

const OWN = "role-own";
const OTHER = "role-other";

const issuer: any = {
  id: 2,
  type: "user",
  super_admin: false,
  role: { id: OWN, name: "editor", api: "write" },
};
const roleAssigner: any = {
  ...issuer,
  role: { id: OWN, name: "admin", api: "write", users: "write" },
};

function makeDeps(overrides: Partial<IssuerDeps> = {}): IssuerDeps {
  return {
    roleExists: jest.fn(async () => true),
    countReadableAgents: jest.fn(async (ids: string[]) => ids.length),
    ...overrides,
  };
}

const base = {
  firstname: "vicoach-labs",
  type: "api",
  apikey: "hash/vicoach-labs",
  email: "hash@exulu-api-user.com",
};

describe("canIssueApiKeys", () => {
  it("accepts a human user whose role has api write", () => {
    expect(canIssueApiKeys(issuer)).toBe(true);
  });
  it("refuses api read", () => {
    expect(canIssueApiKeys({ ...issuer, role: { id: OWN, api: "read" } })).toBe(false);
  });
  it("refuses a role that auth could not hydrate", () => {
    expect(canIssueApiKeys({ ...issuer, role: OWN })).toBe(false);
  });
  it("refuses a missing user and a missing role", () => {
    expect(canIssueApiKeys(undefined)).toBe(false);
    expect(canIssueApiKeys({ ...issuer, role: undefined })).toBe(false);
  });
  it("refuses an API key, whatever its role", () => {
    expect(canIssueApiKeys({ ...issuer, type: "api" })).toBe(false);
  });
  it("refuses a request forwarded by the companion server", () => {
    expect(canIssueApiKeys({ ...issuer, via_companion: true })).toBe(false);
  });
});

describe("canAssignRoles", () => {
  it("is true only for users write on a hydrated role", () => {
    expect(canAssignRoles(roleAssigner)).toBe(true);
    expect(canAssignRoles(issuer)).toBe(false);
    expect(canAssignRoles({ ...issuer, role: { id: OWN, users: "read" } })).toBe(false);
    expect(canAssignRoles({ ...issuer, role: OWN })).toBe(false);
  });
});

describe("prepareApiKeyCreate", () => {
  it("refuses an issuer without the api right", async () => {
    await expect(
      prepareApiKeyCreate({ ...issuer, role: { id: OWN } }, { ...base, scope_mode: "admin" }, makeDeps()),
    ).rejects.toThrow("You are not authorized to manage API keys.");
  });

  it("refuses an issuer whose role is an unhydrated id", async () => {
    await expect(
      prepareApiKeyCreate({ ...issuer, role: OWN }, { ...base, scope_mode: "admin" }, makeDeps()),
    ).rejects.toThrow("You are not authorized to manage API keys.");
  });

  it("keeps creating human users reserved for super admins", async () => {
    await expect(
      prepareApiKeyCreate(issuer, { ...base, type: "user", scope_mode: "admin" }, makeDeps()),
    ).rejects.toThrow("You are not authorized to create users");
    await expect(
      prepareApiKeyCreate(issuer, { firstname: "x", email: "x@y.z" }, makeDeps()),
    ).rejects.toThrow("You are not authorized to create users");
  });

  it("refuses super_admin: true", async () => {
    await expect(
      prepareApiKeyCreate(issuer, { ...base, scope_mode: "admin", super_admin: true }, makeDeps()),
    ).rejects.toThrow('Field "super_admin" cannot be set on an API key by a non-super-admin.');
  });

  it("tolerates super_admin: false and null, and still stores false", async () => {
    for (const value of [false, null]) {
      const result = await prepareApiKeyCreate(
        issuer,
        { ...base, scope_mode: "admin", super_admin: value },
        makeDeps(),
      );
      expect(result.super_admin).toBe(false);
    }
  });

  it("refuses a field outside the allow-list", async () => {
    await expect(
      prepareApiKeyCreate(issuer, { ...base, scope_mode: "admin", password: "x" }, makeDeps()),
    ).rejects.toThrow('Field "password" cannot be set on an API key by a non-super-admin.');
  });

  it("refuses a missing scope_mode, because absent means admin scope at request time", async () => {
    await expect(prepareApiKeyCreate(issuer, { ...base }, makeDeps())).rejects.toThrow(
      'scope_mode is required ("admin" or "agents").',
    );
  });

  it("refuses an unknown scope_mode", async () => {
    await expect(
      prepareApiKeyCreate(issuer, { ...base, scope_mode: "everything" }, makeDeps()),
    ).rejects.toThrow('scope_mode is required ("admin" or "agents").');
  });

  describe("role scope", () => {
    it("gives the key the issuer's own role when none is sent", async () => {
      const result = await prepareApiKeyCreate(issuer, { ...base, scope_mode: "admin" }, makeDeps());
      expect(result).toMatchObject({ ...base, scope_mode: "admin", role: OWN, super_admin: false });
    });

    it("accepts the issuer's own role sent explicitly", async () => {
      const result = await prepareApiKeyCreate(
        issuer,
        { ...base, scope_mode: "admin", role: OWN },
        makeDeps(),
      );
      expect(result.role).toBe(OWN);
    });

    it("refuses a different role without users write", async () => {
      await expect(
        prepareApiKeyCreate(issuer, { ...base, scope_mode: "admin", role: OTHER }, makeDeps()),
      ).rejects.toThrow("You can only issue API keys with your own role.");
    });

    it("lets a users-write issuer pick a different role, still never super admin", async () => {
      const result = await prepareApiKeyCreate(
        roleAssigner,
        { ...base, scope_mode: "admin", role: OTHER },
        makeDeps(),
      );
      expect(result).toMatchObject({ role: OTHER, super_admin: false });
    });

    it("refuses a role that does not exist", async () => {
      await expect(
        prepareApiKeyCreate(
          roleAssigner,
          { ...base, scope_mode: "admin", role: "ghost" },
          makeDeps({ roleExists: jest.fn(async () => false) }),
        ),
      ).rejects.toThrow("Role not found.");
    });
  });

  describe("agents scope", () => {
    it("stores the readable agents and no role", async () => {
      const result = await prepareApiKeyCreate(
        issuer,
        { ...base, scope_mode: "agents", agent_ids: ["a1", "a2"], role: OWN },
        makeDeps(),
      );
      expect(result).toMatchObject({ scope_mode: "agents", agent_ids: ["a1", "a2"], super_admin: false });
      expect(result).not.toHaveProperty("role");
    });

    it("refuses an empty allow-list", async () => {
      for (const agent_ids of [[], undefined, null]) {
        await expect(
          prepareApiKeyCreate(issuer, { ...base, scope_mode: "agents", agent_ids }, makeDeps()),
        ).rejects.toThrow("An agents-scoped API key needs at least one agent.");
      }
    });

    it("refuses an agent the issuer cannot read", async () => {
      await expect(
        prepareApiKeyCreate(
          issuer,
          { ...base, scope_mode: "agents", agent_ids: ["a1", "secret"] },
          makeDeps({ countReadableAgents: jest.fn(async () => 1) }),
        ),
      ).rejects.toThrow("API key can only be scoped to agents you have access to.");
    });

    it("accepts agent_ids as a JSON string", async () => {
      const deps = makeDeps();
      const result = await prepareApiKeyCreate(
        issuer,
        { ...base, scope_mode: "agents", agent_ids: '["a1","a2"]' },
        deps,
      );
      expect(result.agent_ids).toEqual(["a1", "a2"]);
      expect(deps.countReadableAgents).toHaveBeenCalledWith(["a1", "a2"]);
    });

    it("de-duplicates agent ids before checking access", async () => {
      const deps = makeDeps();
      const result = await prepareApiKeyCreate(
        issuer,
        { ...base, scope_mode: "agents", agent_ids: ["a1", "a1", "a2"] },
        deps,
      );
      expect(result.agent_ids).toEqual(["a1", "a2"]);
      expect(deps.countReadableAgents).toHaveBeenCalledWith(["a1", "a2"]);
    });

    it("refuses agent_ids that are not a list of ids", async () => {
      for (const agent_ids of ["not json", { a: 1 }, [1, 2], [""]]) {
        await expect(
          prepareApiKeyCreate(issuer, { ...base, scope_mode: "agents", agent_ids }, makeDeps()),
        ).rejects.toThrow("agent_ids must be a list of agent ids.");
      }
    });
  });

  it("does not mutate the input it was given", async () => {
    const input = { ...base, scope_mode: "agents", agent_ids: ["a1"], role: OWN };
    const copy = JSON.parse(JSON.stringify(input));
    await prepareApiKeyCreate(issuer, input, makeDeps());
    expect(input).toEqual(copy);
  });
});

describe("prepareApiKeyUpdate", () => {
  const roleKey = { id: 10, type: "api", super_admin: false, scope_mode: "admin", role: OWN };
  const agentsKey = {
    id: 11,
    type: "api",
    super_admin: false,
    scope_mode: "agents",
    agent_ids: ["a1"],
    role: null,
  };

  it("refuses an issuer without the api or users right", async () => {
    await expect(
      prepareApiKeyUpdate({ ...issuer, role: { id: OWN } }, roleKey, { team: "t" }, makeDeps()),
    ).rejects.toThrow("You are not authorized to manage API keys.");
  });

  it("lets a users-write holder without the api right edit a key", async () => {
    const usersOnly = { ...issuer, role: { id: OWN, users: "write" } };
    await expect(prepareApiKeyUpdate(usersOnly, roleKey, { team: "t" }, makeDeps())).resolves.toEqual({
      team: "t",
    });
  });

  it("refuses any change to a super-admin key", async () => {
    await expect(
      prepareApiKeyUpdate(roleAssigner, { ...roleKey, super_admin: true }, { team: "t" }, makeDeps()),
    ).rejects.toThrow("Only super admins can change this key.");
  });

  it("passes attribution and name changes through untouched", async () => {
    const input = { firstname: "renamed", team: "t1", project: "p1" };
    const inTeam = { ...issuer, team: { id: "t1" } };
    await expect(prepareApiKeyUpdate(inTeam, roleKey, input, makeDeps())).resolves.toEqual(input);
  });

  it.each(["apikey", "email", "type", "super_admin", "password"])(
    "refuses to change %s",
    async (field) => {
      await expect(
        prepareApiKeyUpdate(issuer, roleKey, { [field]: "x" }, makeDeps()),
      ).rejects.toThrow(`Field "${field}" cannot be set on an API key by a non-super-admin.`);
    },
  );

  it("refuses a foreign role without users write", async () => {
    await expect(prepareApiKeyUpdate(issuer, roleKey, { role: OTHER }, makeDeps())).rejects.toThrow(
      "You can only issue API keys with your own role.",
    );
  });

  it("lets a users-write issuer change the role", async () => {
    await expect(
      prepareApiKeyUpdate(roleAssigner, roleKey, { role: OTHER }, makeDeps()),
    ).resolves.toEqual({ role: OTHER });
  });

  it("refuses clearing the role of a role-scoped key", async () => {
    await expect(prepareApiKeyUpdate(issuer, roleKey, { role: null }, makeDeps())).rejects.toThrow(
      "An API key with role scope needs a role.",
    );
  });

  it("allows clearing the role of an agents-scoped key", async () => {
    await expect(prepareApiKeyUpdate(issuer, agentsKey, { role: null }, makeDeps())).resolves.toEqual({
      role: null,
    });
  });

  it("checks the stored role when an agents key is switched to role scope", async () => {
    // The stored key has no role: the switch must not produce a role-scoped
    // key without one, and falls back to the issuer's own.
    await expect(
      prepareApiKeyUpdate(issuer, agentsKey, { scope_mode: "admin" }, makeDeps()),
    ).resolves.toEqual({ scope_mode: "admin", role: OWN });
  });

  it("refuses switching to role scope onto a stored foreign role without users write", async () => {
    const foreign = { ...agentsKey, role: OTHER };
    await expect(
      prepareApiKeyUpdate(issuer, foreign, { scope_mode: "admin" }, makeDeps()),
    ).rejects.toThrow("You can only issue API keys with your own role.");
  });

  it("checks new agent ids against the issuer's access", async () => {
    await expect(
      prepareApiKeyUpdate(
        issuer,
        agentsKey,
        { agent_ids: ["a1", "secret"] },
        makeDeps({ countReadableAgents: jest.fn(async () => 1) }),
      ),
    ).rejects.toThrow("API key can only be scoped to agents you have access to.");
  });

  it("checks the stored agent ids when a role key is switched to agents scope", async () => {
    await expect(
      prepareApiKeyUpdate(issuer, roleKey, { scope_mode: "agents" }, makeDeps()),
    ).rejects.toThrow("An agents-scoped API key needs at least one agent.");
  });

  it("refuses an unknown scope_mode", async () => {
    await expect(
      prepareApiKeyUpdate(issuer, roleKey, { scope_mode: "everything" }, makeDeps()),
    ).rejects.toThrow('scope_mode is required ("admin" or "agents").');
  });

  it("treats a legacy key without scope_mode as role scope", async () => {
    const legacy = { ...roleKey, scope_mode: null, role: OTHER };
    await expect(prepareApiKeyUpdate(issuer, legacy, { role: OWN }, makeDeps())).resolves.toEqual({
      role: OWN,
    });
  });
});

describe("assertApiKeyRemovable", () => {
  it("allows deleting an ordinary key", () => {
    expect(() => assertApiKeyRemovable(issuer, { type: "api", super_admin: false })).not.toThrow();
  });
  it("refuses deleting a super-admin key", () => {
    expect(() => assertApiKeyRemovable(roleAssigner, { type: "api", super_admin: true })).toThrow(
      "Only super admins can delete this key.",
    );
  });
  it("refuses an issuer without the api or users right", () => {
    expect(() =>
      assertApiKeyRemovable({ ...issuer, role: { id: OWN } }, { type: "api", super_admin: false }),
    ).toThrow("You are not authorized to manage API keys.");
  });
});

// Final-review fixes: fields that looked like plain data but are not.
describe("team is an access grant, not just attribution", () => {
  const inTeamA: any = { ...issuer, team: { id: "team-a", name: "A" } };
  const roleKey = { id: 10, type: "api", super_admin: false, scope_mode: "admin", role: OWN };

  it("lets an issuer put a key in their own team", async () => {
    const result = await prepareApiKeyCreate(
      inTeamA,
      { ...base, scope_mode: "admin", team: "team-a" },
      makeDeps(),
    );
    expect(result.team).toBe("team-a");
  });

  it("accepts the issuer's team when auth left it as a bare id", async () => {
    const result = await prepareApiKeyCreate(
      { ...issuer, team: "team-a" },
      { ...base, scope_mode: "admin", team: "team-a" },
      makeDeps(),
    );
    expect(result.team).toBe("team-a");
  });

  it("refuses a foreign team on create without users write", async () => {
    await expect(
      prepareApiKeyCreate(inTeamA, { ...base, scope_mode: "admin", team: "team-b" }, makeDeps()),
    ).rejects.toThrow("You can only put an API key in your own team.");
  });

  it("refuses any team for an issuer who has none", async () => {
    await expect(
      prepareApiKeyCreate(issuer, { ...base, scope_mode: "admin", team: "team-b" }, makeDeps()),
    ).rejects.toThrow("You can only put an API key in your own team.");
  });

  it("lets a users-write issuer choose any team", async () => {
    const result = await prepareApiKeyCreate(
      roleAssigner,
      { ...base, scope_mode: "admin", team: "team-b" },
      makeDeps(),
    );
    expect(result.team).toBe("team-b");
  });

  it("refuses a foreign team on update, allows clearing it", async () => {
    await expect(
      prepareApiKeyUpdate(inTeamA, roleKey, { team: "team-b" }, makeDeps()),
    ).rejects.toThrow("You can only put an API key in your own team.");
    await expect(prepareApiKeyUpdate(inTeamA, roleKey, { team: null }, makeDeps())).resolves.toEqual({
      team: null,
    });
    await expect(
      prepareApiKeyUpdate(inTeamA, roleKey, { team: "team-a" }, makeDeps()),
    ).resolves.toEqual({ team: "team-a" });
  });
});

describe("the stored credential and its synthetic email", () => {
  it.each([undefined, null, "", "no-slash", "hash/", "/name", 42])(
    "refuses apikey %p: a row without a usable key breaks key authentication",
    async (apikey) => {
      await expect(
        prepareApiKeyCreate(issuer, { ...base, apikey, scope_mode: "admin" }, makeDeps()),
      ).rejects.toThrow('apikey must have the form "<hash>/<name>".');
    },
  );

  it.each([undefined, null, "", "boss@customer.com", "x@exulu-api-user.com.evil.org", 7])(
    "refuses email %p: only the synthetic key address is allowed",
    async (email) => {
      await expect(
        prepareApiKeyCreate(issuer, { ...base, email, scope_mode: "admin" }, makeDeps()),
      ).rejects.toThrow("An API key's email must end with @exulu-api-user.com.");
    },
  );

  it("accepts the address the Keys page generates, in any case", async () => {
    const result = await prepareApiKeyCreate(
      issuer,
      { ...base, email: "$2a$10$AbC./xyz@Exulu-Api-User.com", scope_mode: "admin" },
      makeDeps(),
    );
    expect(result.email).toBe("$2a$10$AbC./xyz@Exulu-Api-User.com");
  });
});

describe("assertNoSuperAdminKey", () => {
  const msg = "An API key cannot be a super admin.";
  it("refuses creating a super-admin key", () => {
    expect(() => assertNoSuperAdminKey(undefined, { type: "api", super_admin: true })).toThrow(msg);
  });
  it("refuses promoting a stored key", () => {
    expect(() => assertNoSuperAdminKey({ type: "api", super_admin: false }, { super_admin: true })).toThrow(msg);
  });
  it("refuses turning a super-admin person into a key", () => {
    expect(() => assertNoSuperAdminKey({ type: "user", super_admin: true }, { type: "api" })).toThrow(msg);
  });
  it("allows people to be super admins", () => {
    expect(() => assertNoSuperAdminKey(undefined, { type: "user", super_admin: true })).not.toThrow();
    expect(() => assertNoSuperAdminKey({ type: "user", super_admin: false }, { super_admin: true })).not.toThrow();
  });
  it("allows editing a key without touching super_admin", () => {
    expect(() => assertNoSuperAdminKey({ type: "api", super_admin: false }, { firstname: "x" })).not.toThrow();
    expect(() => assertNoSuperAdminKey({ type: "api", super_admin: false, role: null }, { team: "t1" })).not.toThrow();
  });
});

describe("assertPlatformKeyHasRole", () => {
  const msg = "An API key with role scope needs a role.";
  const roleless = { type: "api", scope_mode: "admin", role: null };

  it("refuses creating a Platform key without a role", () => {
    expect(() => assertPlatformKeyHasRole(undefined, { type: "api", scope_mode: "admin" })).toThrow(msg);
    expect(() => assertPlatformKeyHasRole(undefined, { type: "api", scope_mode: "admin", role: "" })).toThrow(msg);
    // A key without scope_mode acts as role scope.
    expect(() => assertPlatformKeyHasRole(undefined, { type: "api" })).toThrow(msg);
  });

  it("allows creating a Platform key with a role, an Agents key, and a person", () => {
    expect(() => assertPlatformKeyHasRole(undefined, { type: "api", scope_mode: "admin", role: OWN })).not.toThrow();
    expect(() => assertPlatformKeyHasRole(undefined, { type: "api", scope_mode: "agents" })).not.toThrow();
    expect(() => assertPlatformKeyHasRole(undefined, { type: "user" })).not.toThrow();
  });

  it("refuses clearing a stored Platform key's role", () => {
    const stored = { type: "api", scope_mode: "admin", role: OWN };
    expect(() => assertPlatformKeyHasRole(stored, { role: null })).toThrow(msg);
    expect(() => assertPlatformKeyHasRole(stored, { role: "" })).toThrow(msg);
    expect(() => assertPlatformKeyHasRole(roleless, { role: null })).toThrow(msg);
  });

  it("keeps a stored role-less key editable when the edit leaves role alone", () => {
    expect(() => assertPlatformKeyHasRole(roleless, { firstname: "renamed" })).not.toThrow();
    expect(() => assertPlatformKeyHasRole(roleless, { team: "t1", project: "p1" })).not.toThrow();
    expect(() => assertPlatformKeyHasRole(roleless, { role: OWN })).not.toThrow();
  });

  it("refuses turning a row into a Platform key without a role", () => {
    expect(() => assertPlatformKeyHasRole({ type: "api", scope_mode: "agents" }, { scope_mode: "admin" })).toThrow(msg);
    expect(() => assertPlatformKeyHasRole({ type: "user", role: null }, { type: "api" })).toThrow(msg);
    expect(() =>
      assertPlatformKeyHasRole({ type: "api", scope_mode: "agents" }, { scope_mode: "admin", role: OWN }),
    ).not.toThrow();
  });

  it("ignores role on Agents keys and on people", () => {
    expect(() => assertPlatformKeyHasRole({ type: "api", scope_mode: "agents", role: OWN }, { role: null })).not.toThrow();
    expect(() => assertPlatformKeyHasRole({ type: "user", role: OWN }, { role: null })).not.toThrow();
  });
});
