// Fake Harvest credentials and missing secret files; tests pass explicit temp dirs because os.homedir() caches from process start.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "harvest-test-env-"));
process.once("exit", () => rmSync(root, { recursive: true, force: true }));
process.env.HARVEST_TOKEN = "test-token";
process.env.HARVEST_ACCOUNT_ID = "test-account";
process.env.HARVEST_TOKEN_FILE = join(root, "no-token");
process.env.HARVEST_ACCOUNT_FILE = join(root, "no-account");
