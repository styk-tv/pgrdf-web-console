import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

const execFileAsync = promisify(execFile);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, "..");
const SERIES_TAG_PATTERNS = ["v[0-9]*.[0-9]*", "[0-9]*.[0-9]*"];

export function parseUiVersionFromGitDescribe(describe: string): string | null {
  const match = describe.trim().match(/^v?(\d+)\.(\d+)-(\d+)-g[0-9a-f]+(?:-dirty)?$/i);

  if (!match) {
    return null;
  }

  const [, major, minor, patch] = match;

  return `${major}.${minor}.${Number(patch)}`;
}

async function readGitDescribeForPattern(pattern: string, cwd: string): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["describe", "--tags", "--long", "--match", pattern],
      { cwd },
    );

    return stdout.trim() || null;
  } catch {
    return null;
  }
}

export async function resolveUiVersion(cwd = PROJECT_ROOT): Promise<string | null> {
  for (const pattern of SERIES_TAG_PATTERNS) {
    const describe = await readGitDescribeForPattern(pattern, cwd);
    const parsed = describe ? parseUiVersionFromGitDescribe(describe) : null;

    if (parsed) {
      return parsed;
    }
  }

  return null;
}
