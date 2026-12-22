import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SavedRun } from "../core/runtime";

/** What a saved file must match before it is resumed. */
export interface RunIdentity {
  /** `rehearsal` and `live` never share a file: pretend holdings must not turn into real ones. */
  kind: "rehearsal" | "live";
  mint: string;
  wallet: string;
}

interface SavedFile extends RunIdentity {
  version: 1;
  savedAt: number;
  run: SavedRun;
}

/**
 * Keeps the bot's books on disk so a restart carries on instead of forgetting what it
 * holds and what it paid. Writes go to a temporary file first, then replace the old one
 * in a single step, so a crash mid-write cannot leave a half-written file.
 */
export class StateStore {
  constructor(
    readonly path: string,
    private readonly identity: RunIdentity,
  ) {}

  /** The saved run, or null if there is none yet. Throws rather than guess when the file is wrong. */
  load(): SavedRun | null {
    if (!existsSync(this.path)) return null;
    let file: SavedFile;
    try {
      file = JSON.parse(readFileSync(this.path, "utf8")) as SavedFile;
    } catch {
      throw new Error(`${this.path} cannot be read. Move it aside to start from nothing (the bot will then ignore tokens already in the wallet).`);
    }
    if (file.version !== 1 || !file.run?.engine) throw new Error(`${this.path} is not a state file this version understands.`);
    for (const key of ["kind", "mint", "wallet"] as const) {
      if (file[key] !== this.identity[key]) {
        throw new Error(`${this.path} was saved for a different ${key} (${file[key]}). Move it aside or point STATE_DIR elsewhere.`);
      }
    }
    return file.run;
  }

  save(run: SavedRun): void {
    const file: SavedFile = { version: 1, savedAt: Date.now(), ...this.identity, run };
    mkdirSync(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.tmp`;
    writeFileSync(temporary, JSON.stringify(file));
    renameSync(temporary, this.path);
  }
}
