/**
 * Admin CLI. Talks to the database directly (run it where the server runs, with the same env).
 *
 *   npm run admin -- create-admin <email> [name]   create an admin and print a generated password
 *   npm run admin -- reset-password <email>        print a new password and sign the user out everywhere
 *   npm run admin -- list-users
 */
import { loadConfig } from "./config.js";
import { openDatabase } from "./db.js";
import { generatePassword, UserService } from "./users.js";

async function main() {
  const [command, email, ...rest] = process.argv.slice(2);
  const config = loadConfig();
  const db = openDatabase(config.databasePath);
  const users = new UserService(db, config.sessionTtlMs);
  try {
    switch (command) {
      case "create-admin": {
        if (!email) throw new Error("usage: create-admin <email> [name]");
        const { user, password } = await users.create({ email, name: rest.join(" ") || undefined, role: "admin" });
        console.log(`Created admin ${user.email}\nPassword: ${password}\nSign in at ${config.publicUrl}/admin and change it.`);
        break;
      }
      case "reset-password": {
        const user = email ? users.getByEmail(email) : undefined;
        if (!user) throw new Error(`No user with email ${email ?? "(missing)"}`);
        const password = generatePassword();
        await users.setPassword(user.id, password);
        console.log(`New password for ${user.email}: ${password}`);
        break;
      }
      case "list-users":
        for (const u of users.list()) {
          console.log(`${u.role.padEnd(6)} ${u.disabled ? "disabled " : ""}${u.email}  projects: ${u.project_ids.join(", ") || "-"}`);
        }
        break;
      default:
        console.log("Commands: create-admin <email> [name] | reset-password <email> | list-users");
        process.exitCode = command ? 1 : 0;
    }
  } finally {
    db.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
