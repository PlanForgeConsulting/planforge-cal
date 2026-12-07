import path from "node:path";
import { fileURLToPath } from "node:url";
import { defineConfig, mergeConfig } from "vitest/config";
import rootConfig from "../../../../../../vitest.config.mts";

const directory = path.dirname(fileURLToPath(import.meta.url));

export default mergeConfig(
  rootConfig,
  defineConfig({
    resolve: {
      alias: [
        { find: "@server", replacement: path.resolve(directory, "../../..") },
        { find: "@components", replacement: path.resolve(directory, "../../../../components") },
        { find: "@pages", replacement: path.resolve(directory, "../../../../pages") },
      ],
    },
  })
);
