import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, mergeConfig } from "vitest/config";
import rootConfig from "../../../../vitest.config.mts";

const signupDir = path.dirname(fileURLToPath(import.meta.url));

// The app resolves @server from apps/web/tsconfig.json. The default Vitest
// config does not, so this test config adds that alias and nothing else.
export default mergeConfig(
  rootConfig,
  defineConfig({
    resolve: {
      alias: [{ find: "@server", replacement: path.resolve(signupDir, "../../server") }],
    },
  })
);
