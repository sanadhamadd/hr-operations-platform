export type DataConfig = {
  url: string;
  database: string;
};

// MongoDB refuses database names longer than 64 bytes or containing /\. "$ and spaces; this
// stricter set also keeps names portable across operating systems.
const databaseNamePattern = /^[A-Za-z0-9_-]{1,64}$/;

export function isValidDatabaseName(name: string): boolean {
  return databaseNamePattern.test(name);
}

/**
 * Reads the application's connection settings. The URL carries the application user's
 * credentials; the setup-only root URL and user passwords are never read here.
 */
export function readDataConfig(env: Record<string, string | undefined> = process.env): DataConfig {
  const url = env.MONGODB_URL?.trim();
  const database = env.MONGODB_DATABASE?.trim();

  if (!url || !database) {
    throw new Error("MONGODB_URL and MONGODB_DATABASE must be set.");
  }
  if (!/^mongodb(\+srv)?:\/\//.test(url)) {
    throw new Error("MONGODB_URL must be a mongodb:// or mongodb+srv:// connection string.");
  }
  if (!isValidDatabaseName(database)) {
    throw new Error("MONGODB_DATABASE must be 1 to 64 letters, digits, hyphens or underscores.");
  }

  return { url, database };
}
