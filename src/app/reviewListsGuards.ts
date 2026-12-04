/**
 * What keeps the review-lists command inside its limits: no connection but the database's own, and no output into files
 * git could track. No environment file is loaded and nothing here reads a setting.
 */
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

export class ReviewListsRefusal extends Error {}

export interface Endpoint {
  readonly host: string;
  readonly port: number;
}

export interface NetworkGuard {
  /** The one endpoint connections may go to from now on. */
  allow(endpoint: Endpoint): void;
  restore(): void;
}

interface Target {
  readonly host: string;
  /** null for a local socket path. */
  readonly port: number | null;
}

/** Where a socket is being connected, in any of the forms Node accepts. */
function connectionTarget(args: readonly unknown[]): Target {
  // net.connect hands the socket its arguments already normalised, as an array.
  const [first, second] = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
  if (typeof first === "object" && first !== null) {
    const options = first as { host?: string; port?: number | string; path?: string };
    if (options.path) return { host: options.path, port: null };
    return { host: options.host ?? "localhost", port: Number(options.port) };
  }
  if (typeof first === "string" && !/^\d+$/.test(first)) return { host: first, port: null };
  return { host: typeof second === "string" ? second : "localhost", port: Number(first) };
}

/**
 * Refuses every outgoing TCP or socket connection of this process (fetch, http, https and tls all open one) except to
 * the endpoint given to `allow`. The refusal names no host.
 */
export function installNetworkGuard(): NetworkGuard {
  const original = net.Socket.prototype.connect;
  let allowed: Endpoint | null = null;
  const isAllowed = (target: Target): boolean => {
    if (!allowed) return false;
    // A socket path is the database's own only when the database is given as a directory.
    if (target.port === null) return allowed.host.startsWith("/") && target.host.startsWith(`${allowed.host}/`);
    return target.host.toLowerCase() === allowed.host.toLowerCase() && target.port === allowed.port;
  };
  net.Socket.prototype.connect = function guardedConnect(this: net.Socket, ...args: unknown[]) {
    if (!isAllowed(connectionTarget(args))) {
      throw new ReviewListsRefusal("Refusing a network connection: this command connects only to its database.");
    }
    return (original as (...values: unknown[]) => net.Socket).apply(this, args);
  } as typeof net.Socket.prototype.connect;
  return {
    allow: (endpoint) => { allowed = endpoint; },
    restore: () => { net.Socket.prototype.connect = original; },
  };
}

/** The path with the links of its existing part resolved. */
function realPath(value: string): string {
  const absolute = path.resolve(value);
  if (fs.existsSync(absolute)) return fs.realpathSync.native(absolute);
  const parent = path.dirname(absolute);
  return parent === absolute ? absolute : path.join(realPath(parent), path.basename(absolute));
}

/**
 * Inside a git repository only its top-level private/ folder (which git ignores) may be written. Links are followed
 * first, so a folder that points back into the tracked tree is refused too.
 */
export function requireUntrackedOutput(directory: string): void {
  const real = realPath(directory);
  for (let current = real; ; current = path.dirname(current)) {
    if (fs.existsSync(path.join(current, ".git"))) {
      const [first] = path.relative(current, real).split(path.sep);
      if (first?.toLowerCase() === "private") return;
      throw new ReviewListsRefusal(
        "Refusing to write inside the repository's tracked tree: use the repository's top-level private folder, or a folder outside it.",
      );
    }
    if (path.dirname(current) === current) return;
  }
}
