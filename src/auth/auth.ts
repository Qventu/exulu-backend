import { type User } from "@EXULU_TYPES/models/user";
import bcrypt from "bcryptjs";
import type { Knex } from "knex";
import { asKeyIdentity, asStoredIdentity } from "./key-identity";
import { checkTokenFreshness, personalTokenMaxAgeDays } from "./token-freshness";

export const authentication = async ({
  apikey,
  authtoken,
  internalkey,
  db,
}: {
  authtoken?: any;
  apikey?: string;
  internalkey?: string;
  db: Knex;
}): Promise<{ error: boolean; message?: string; code?: number; user?: User }> => {
  // Used for communication between "internal" services
  // such as between the exulu app and the uppy file uploader
  // in case they run on different networks or environments.
  if (internalkey) {
    if (!process.env.INTERNAL_SECRET) {
      return {
        error: true,
        message: `Header "internal" provided, but no INTERNAL_SECRET was provided in the environment variables.`,
        code: 401,
      };
    }

    if (process.env.INTERNAL_SECRET !== internalkey) {
      return {
        error: true,
        message: `Internal key was provided in header but did not match the INTERNAL_SECRET environment variable.`,
        code: 401,
      };
    }

    return {
      error: false,
      code: 200,
      user: {
        type: "api",
        id: 192837465,
        email: "internal@exulu.com",
        firstname: "API",
        lastname: "User",
        role: {
          id: "internal",
          name: "Internal",
          agents: "read",
          knowledge: "read",
          workflows: "read",
          variables: "read",
          users: "read",
          evals: "read",
        },
      },
    };
  }

  if (authtoken) {
    try {
      // Uses the raw encrypted JWE token provided by next-auth via
      // a "Bearer {token}" in the authorization header.
      if (!authtoken?.email) {
        return {
          error: true,
          message: `No email provided in session ${JSON.stringify(authtoken)}`,
          code: 401,
        };
      }

      const user = await db
        .from("users")
        .select("*")
        .whereRaw("LOWER(email) = LOWER(?)", [authtoken?.email])
        .first();

      if (user?.role) {
        const role = await db.from("roles").select("*").where("id", user?.role).first();
        if (role) {
          user.role = role;
        }
      }

      if (user?.team) {
        const team = await db.from("teams").select("*").where("id", user?.team).first();
        if (team) {
          user.team = team;
        }
      }

      if (user?.project) {
        const project = await db.from("projects").select("*").where("id", user?.project).first();
        if (project) {
          user.project = project;
        }
      }

      if (!user) {
        return {
          error: true,
          message: `No user found for email: ${authtoken.email}`,
          code: 401,
        };
      }

      const freshness = checkTokenFreshness(
        authtoken,
        user,
        new Date(),
        personalTokenMaxAgeDays(),
      );
      if (!freshness.ok) {
        const messages = {
          invalidated: "This token was invalidated. Get a new one from the token page.",
          expired: "This token has expired. Get a new one from the token page.",
          "no-iat": "Invalid token.",
        } as const;
        return { error: true, message: messages[freshness.reason], code: 401 };
      }

      return {
        error: false,
        code: 200,
        // Looked up by email whatever its type: a key row found here is
        // still never a super admin.
        user: asStoredIdentity(user),
      };
    } catch (error: any) {
      console.error("Invalid token error in authentication", error);
      return {
        error: true,
        message: "Invalid token.",
        code: 401,
      };
    }
  }
  if (apikey) {
    const users = await db.from("users").select("*").where("type", "api");
    if (!users || users.length === 0) {
      return {
        error: true,
        message: `No API users found.`,
        code: 401,
      };
    }

    const request_key_parts = apikey.split("/");
    const request_key_name = request_key_parts.pop();
    const request_key_last_slash_index = apikey.lastIndexOf("/");
    const request_key_compare_value = apikey.substring(0, request_key_last_slash_index);

    if (!request_key_name) {
      return {
        error: true,
        message: "Provided api key does not include postfix with key name ({key}/{name}).",
        code: 401,
      };
    }

    if (!request_key_compare_value) {
      return {
        error: true,
        message: "Provided api key is not in the correct format.",
        code: 401,
      };
    }

    // A type "api" row without a stored key must not take key
    // authentication down for every other key.
    const filtered = users.filter(
      ({ apikey }: { apikey: string | null; id: string }) =>
        typeof apikey === "string" && apikey.includes(request_key_name),
    );

    for (const user of filtered) {
      const user_key_last_slash_index = user.apikey.lastIndexOf("/");
      const user_key_compare_value = user.apikey.substring(0, user_key_last_slash_index);
      const isMatch = await bcrypt.compare(request_key_compare_value, user_key_compare_value);
      if (isMatch) {
        // Writes only last_used, so it cannot produce a super-admin key.
        await db
          .from("users")
          .where({ id: user.id })
          .update({
            last_used: new Date(),
          })
          .returning("id");

        if (user?.role) {
          const role = await db.from("roles").select("*").where("id", user?.role).first();
          if (role) {
            user.role = role;
          }
        }

        // Hydrate the key's optional attribution targets (uuid → row) so
        // buildTags can emit team_id_/project_id_ for API-triggered requests.
        if (user?.team) {
          const team = await db.from("teams").select("*").where("id", user?.team).first();
          if (team) {
            user.team = team;
          }
        }

        if (user?.project) {
          const project = await db.from("projects").select("*").where("id", user?.project).first();
          if (project) {
            user.project = project;
          }
        }

        return {
          error: false,
          code: 200,
          // Last step: a key is never a super admin, whatever the row stores.
          user: asKeyIdentity(user) as any,
        };
      }
    }
    console.log("[EXULU] No matching api key found.");
    return {
      error: true,
      message: "No matching api key found.",
      code: 401,
    };
  }

  return {
    error: true,
    message: "Either an api key or authorization key must be provided.",
    code: 401,
  };
};
