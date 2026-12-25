/**
 * esbuild bundling for the Electron main + preload processes.
 *
 * Both bundle to CJS (Electron main-process compatibility) with the embedded
 * @helloovo/daemon engine and @helloovo/shared inlined. Workspace packages are
 * resolved straight to their TypeScript sources so `build:main` works even
 * before a workspace build has produced dist/.
 */

import { build } from "esbuild";
import { fileURLToPath } from "node:url";

const fromHere = (relative) => fileURLToPath(new URL(relative, import.meta.url));

// Build-time default server URL (release builds may pass OVO_DESKTOP_SERVER_URL);
// the runtime environment variable of the same name still overrides it.
const defaultServerUrl = process.env.OVO_DESKTOP_SERVER_URL?.trim() ?? "https://app.helloovo.com";

const workspaceSources = {
  name: "helloovo-workspace-sources",
  setup(build) {
    build.onResolve({ filter: /^@helloovo\/daemon\/security$/ }, () => ({
      path: fromHere("../daemon/src/security.ts"),
    }));
    build.onResolve({ filter: /^@helloovo\/daemon$/ }, () => ({
      path: fromHere("../daemon/src/index.ts"),
    }));
    build.onResolve({ filter: /^@helloovo\/shared$/ }, () => ({
      path: fromHere("../../packages/shared/src/index.ts"),
    }));
  },
};

const shared = {
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  sourcemap: false,
  logLevel: "info",
  external: ["electron", "bufferutil", "utf-8-validate"],
  plugins: [workspaceSources],
  define: {
    __OVO_DESKTOP_DEFAULT_SERVER_URL__: JSON.stringify(defaultServerUrl),
  },
};

await build({
  ...shared,
  entryPoints: ["src/main/index.ts"],
  outfile: "dist/main.cjs",
});

await build({
  ...shared,
  entryPoints: ["src/preload/index.ts"],
  outfile: "dist/preload.cjs",
});
