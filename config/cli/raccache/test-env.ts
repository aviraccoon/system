// Point RACCACHE_* env at temp paths; tests pass explicit paths where homedir() would cache.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "raccache-test-env-"));
process.once("exit", () => rmSync(root, { recursive: true, force: true }));
process.env.RACCACHE_CONFIG_DIR = join(root, ".config/raccache");
process.env.RACCACHE_LOG = join(root, "raccache.log");
process.env.RACCACHE_SECRETS_ENV = join(root, "no-secrets.env");
delete process.env.RACCACHE_NTFY_URL;
