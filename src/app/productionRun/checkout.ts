/**
 * What the checkout must be before the production run touches anything. Imports node builtins only: this runs before
 * any module of the application is loaded, because several of them read .env files when they load.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export class ProductionRunRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProductionRunRefusal";
  }
}

/** The root of the checkout this code is in. */
export const CHECKOUT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const ENV_FILES = [".env", ".env.local"] as const;

const samePath = (a: string, b: string): boolean => {
  const normal = (value: string) => {
    const real = fs.realpathSync.native(path.resolve(value));
    return process.platform === "win32" ? real.toLowerCase() : real;
  };
  return normal(a) === normal(b);
};

/** Refuses a checkout with an env file (pipeline modules would load it), and a run started from elsewhere. */
export function assertNoEnvFiles(root: string, cwd: string = process.cwd()): void {
  if (!samePath(root, cwd)) throw new ProductionRunRefusal("Run this command from the root of the checkout.");
  for (const name of ENV_FILES) {
    if (fs.existsSync(path.join(root, name))) {
      throw new ProductionRunRefusal(`The checkout holds ${name}; the pipeline worker would load it. Use a checkout without env files.`);
    }
  }
}

const git = (root: string, args: readonly string[]): string =>
  execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

/** Refuses unless the checkout is exactly at `commit` with no change, tracked or untracked. */
export function assertCheckoutAtCommit(root: string, commit: string): void {
  let head: string;
  let status: string;
  try {
    head = git(root, ["rev-parse", "HEAD"]).trim();
    status = git(root, ["status", "--porcelain", "--untracked-files=all"]).trim();
  } catch {
    throw new ProductionRunRefusal("The checkout state could not be read with git.");
  }
  if (head.toLowerCase() !== commit.toLowerCase()) throw new ProductionRunRefusal("The checkout is not at the commit given with --commit.");
  if (status !== "") throw new ProductionRunRefusal("The checkout has uncommitted changes (git status is not empty).");
}

/** The log folder holds ids and worker output: it must be outside the checkout, or ignored by git. */
export function assertPrivateFolder(root: string, folder: string): void {
  const relative = path.relative(root, path.resolve(folder));
  if (relative !== "" && (relative.startsWith("..") || path.isAbsolute(relative))) return;
  try {
    if (relative === "") throw new Error("root");
    git(root, ["check-ignore", "-q", `${relative.split(path.sep).join("/")}/x`]);
  } catch {
    throw new ProductionRunRefusal("--log-dir must be outside the checkout or in a folder git ignores (such as private/).");
  }
}
