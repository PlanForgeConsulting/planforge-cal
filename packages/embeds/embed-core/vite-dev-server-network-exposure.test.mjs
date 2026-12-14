import assert from "node:assert/strict";
import http from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const packageDir = path.dirname(fileURLToPath(import.meta.url));

const networkDevScripts = [
  "dev",
  "dev-no-open",
  "dev-https",
  "buildWatchAndServer",
  "buildWatchAndServer-no-auto-open",
  "buildWatchAndServer-https",
];

function scriptBindsAllInterfaces(script) {
  return typeof script === "string" && /(?:^|\s)--host(?:\s|$)/.test(script);
}

function request(port, urlPath, hostHeader) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: urlPath,
        method: "GET",
        headers: { host: hostHeader },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => {
          chunks.push(chunk);
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

test("network client of the embed dev server cannot read files outside the project", async () => {
  const pkg = JSON.parse(await readFile(path.join(packageDir, "package.json"), "utf8"));
  const exposedScripts = networkDevScripts.filter((name) => scriptBindsAllInterfaces(pkg.scripts[name]));
  const root = await mkdtemp(path.join(tmpdir(), "embed-dev-root-"));
  const outside = await mkdtemp(path.join(tmpdir(), "embed-dev-outside-"));
  const secretPath = path.join(outside, "secret.txt");
  const marker = "embed-dev-server-outside-file-marker";
  await writeFile(secretPath, `${marker}\n`);

  const server = await createServer({
    root,
    configFile: false,
    logLevel: "silent",
    base: "/embed/",
    server: {
      host: exposedScripts.length > 0,
      port: 0,
    },
  });

  try {
    await server.listen();
    const address = server.httpServer?.address();
    assert.ok(address && typeof address === "object");
    const networkBound = address.address === "0.0.0.0" || address.address === "::";
    if (!networkBound) {
      assert.equal(exposedScripts.length, 0);
      return;
    }

    const port = address.port;
    // An IPv4 Host is accepted even when it is not listed in server.allowedHosts.
    const hostHeader = `203.0.113.50:${port}`;
    const fsUrl = `/embed/@fs${secretPath}`;
    const before = await request(port, fsUrl, hostHeader);
    assert.equal(before.body.includes(marker), false);

    const peerDep = "`);import " + JSON.stringify(secretPath) + ";/*";
    const parentDep = "*/(0||`";
    const virtualId = `__vite-optional-peer-dep:${peerDep}:${parentDep}`;
    const attackPath = `/embed/@id/${encodeURI(virtualId)}?import`;
    const injected = await request(port, attackPath, hostHeader);
    const after = await request(port, fsUrl, hostHeader);

    assert.equal(injected.body.includes(marker), false);
    assert.equal(after.body.includes(marker), false);
  } finally {
    await server.close();
    await rm(root, { recursive: true, force: true });
    await rm(outside, { recursive: true, force: true });
  }
});
