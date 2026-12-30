import { existsSync, readFileSync } from "node:fs";
import { writeSafely } from "./files";

/** A token the service trades. */
export interface TokenEntry {
  mint: string;
  addedAt: number;
  /** The addresses only this token's transactions touch: how its SOL is told apart in the shared wallet. */
  accounts: string[];
  /**
   * The operator's cut of this token's creator fees, in basis points, as it stood when the
   * token was taken on. It is the rate its creator was shown, so a later change of the
   * setting never applies to it. Absent: none.
   */
  cutBps?: number;
  name?: string;
  ticker?: string;
}

interface RegistryFile {
  version: 1;
  tokens: TokenEntry[];
}

/** The list of connected tokens, kept on disk so a restart serves the same ones. */
export class Registry {
  private tokens: TokenEntry[] = [];

  constructor(readonly path: string) {
    if (!existsSync(path)) return;
    let file: RegistryFile;
    try {
      file = JSON.parse(readFileSync(path, "utf8")) as RegistryFile;
    } catch {
      throw new Error(`${path} cannot be read. It lists the tokens the service trades: restore it from a copy.`);
    }
    if (file.version !== 1 || !Array.isArray(file.tokens)) throw new Error(`${path} is not a token list this version understands.`);
    this.tokens = file.tokens.filter((token) => token && typeof token.mint === "string" && Array.isArray(token.accounts));
  }

  list(): readonly TokenEntry[] {
    return this.tokens;
  }

  get(mint: string): TokenEntry | undefined {
    return this.tokens.find((token) => token.mint === mint);
  }

  add(entry: TokenEntry): void {
    if (this.get(entry.mint)) return;
    this.tokens.push(entry);
    this.save();
  }

  update(mint: string, change: Partial<Omit<TokenEntry, "mint">>): void {
    const entry = this.get(mint);
    if (!entry) return;
    Object.assign(entry, change);
    this.save();
  }

  private save(): void {
    writeSafely(this.path, JSON.stringify({ version: 1, tokens: this.tokens } satisfies RegistryFile));
  }
}
