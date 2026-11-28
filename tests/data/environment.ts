/**
 * The root connection for the data tests. MONGODB_ROOT_URL wins; otherwise the URL is built from
 * the same HR_DATA_PORT and root credentials that compose.yaml uses.
 */
export function rootUrlFromEnvironment(env: Record<string, string | undefined> = process.env) {
  if (env.MONGODB_ROOT_URL) return env.MONGODB_ROOT_URL;

  const port = env.HR_DATA_PORT || "27018";
  const username = encodeURIComponent(env.MONGODB_ROOT_USERNAME || "root");
  const password = encodeURIComponent(env.MONGODB_ROOT_PASSWORD || "local-root-password");
  return `mongodb://${username}:${password}@127.0.0.1:${port}/?directConnection=true&authSource=admin`;
}
