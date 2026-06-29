import { copyFileSync, cpSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

const files = [{ from: "src/db/schema.sql", to: "dist/db/schema.sql" }];
for (const asset of files) {
  const destination = join(process.cwd(), asset.to);
  mkdirSync(dirname(destination), { recursive: true });
  copyFileSync(join(process.cwd(), asset.from), destination);
}

// Static /docs site -> dist/docs-site (served by @fastify/static)
cpSync(join(process.cwd(), "docs-site"), join(process.cwd(), "dist/docs-site"), { recursive: true });
