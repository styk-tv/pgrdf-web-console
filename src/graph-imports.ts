import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");

export type ImportedFixture = {
  absolutePath: string;
  relativePath: string;
  turtle: string;
};

function sanitizeLabel(label: string): string {
  const slug = label
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");

  return slug || "import";
}

export async function copyUrlToLocalFixture(
  sourceUrl: string,
  label: string,
): Promise<ImportedFixture> {
  const normalizedUrl = new URL(sourceUrl);
  const safeLabel = sanitizeLabel(label);
  const hash = createHash("sha1").update(normalizedUrl.toString()).digest("hex").slice(0, 8);
  const relativePath = path.join("fixtures", "imports", "urls", `${safeLabel}-${hash}.ttl`);
  const absolutePath = path.join(PROJECT_ROOT, relativePath);

  const response = await fetch(normalizedUrl, {
    headers: {
      Accept: "text/turtle, application/x-turtle;q=0.9, */*;q=0.1",
    },
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch ${normalizedUrl}: HTTP ${response.status}`);
  }

  const turtle = await response.text();
  await mkdir(path.dirname(absolutePath), { recursive: true });
  await writeFile(absolutePath, turtle, "utf8");

  return {
    absolutePath,
    relativePath,
    turtle,
  };
}
