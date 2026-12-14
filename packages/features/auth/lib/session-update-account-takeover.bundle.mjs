import { existsSync, statSync } from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");
const outfile = process.argv[2];

if (!outfile) {
  throw new Error("Usage: session-update-account-takeover.bundle.mjs <outfile>");
}

await build({
  absWorkingDir: repoRoot,
  stdin: {
    contents: `
      export { ApiAuthStrategy } from "./apps/api/v2/src/modules/auth/strategies/api-auth/api-auth.strategy.ts";
      export { NextAuthStrategy } from "./apps/api/v2/src/modules/auth/strategies/next-auth/next-auth.strategy.ts";
      export { UsersService } from "./apps/api/v2/src/modules/users/services/users.service.ts";
    `,
    resolveDir: repoRoot,
    sourcefile: "session-email-takeover-entry.ts",
    loader: "ts",
  },
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile,
  tsconfigRaw: {
    compilerOptions: {
      experimentalDecorators: true,
      useDefineForClassFields: false,
    },
  },
  plugins: [
    {
      name: "api-v2-paths",
      setup(pluginBuild) {
        pluginBuild.onResolve({ filter: /^@\// }, (args) => {
          const base = path.join(repoRoot, "apps/api/v2/src", args.path.slice(2));
          const resolved = [
            `${base}.ts`,
            `${base}.tsx`,
            path.join(base, "index.ts"),
            path.join(base, "index.tsx"),
            base,
          ].find((candidate) => existsSync(candidate) && statSync(candidate).isFile());
          if (!resolved) return null;
          return { path: resolved };
        });
        pluginBuild.onResolve({ filter: /.*/ }, (args) => {
          if (args.path.startsWith(".") || path.isAbsolute(args.path) || args.path.startsWith("@/"))
            return null;
          return { path: args.path, external: true };
        });
      },
    },
  ],
});
