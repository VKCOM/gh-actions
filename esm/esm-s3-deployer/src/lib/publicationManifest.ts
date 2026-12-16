import { createHash } from 'node:crypto';
import { z } from 'zod';

const completedManifest = z.object({
  version: z.literal(1),
  fingerprints: z.record(z.string(), z.string().regex(/^[a-f0-9]{64}$/)),
});

type ManifestStorage = {
  read: () => Promise<string | undefined>;
  write: (body: string) => Promise<void>;
};

export function publicationHash(...fields: string[]) {
  return createHash('sha256').update(JSON.stringify(fields));
}

export class PublicationManifest {
  readonly #storage: ManifestStorage | undefined;
  readonly #previous: Map<string, string> | undefined;
  readonly #current = new Map<string, string>();
  #invalidation: Promise<void> | undefined;

  private constructor(storage?: ManifestStorage, previous?: Map<string, string>) {
    this.#storage = storage;
    this.#previous = previous;
  }

  static async load(storage?: ManifestStorage) {
    const body = await storage?.read();
    if (body === undefined) return new PublicationManifest(storage);

    let data: unknown;
    try {
      data = JSON.parse(body);
    } catch (error) {
      if (error instanceof SyntaxError) return new PublicationManifest(storage);
      throw error;
    }

    const result = completedManifest.safeParse(data);
    const previous = result.success ? new Map(Object.entries(result.data.fingerprints)) : undefined;
    return new PublicationManifest(storage, previous);
  }

  get enabled() {
    return this.#storage !== undefined;
  }

  matches(key: string, fingerprint: string | undefined, exists: boolean): boolean {
    return exists && fingerprint !== undefined && this.#previous?.get(key) === fingerprint;
  }

  get(key: string): string | undefined {
    return this.#current.get(key);
  }

  keep(key: string, fingerprint: string | undefined) {
    if (fingerprint !== undefined) this.#current.set(key, fingerprint);
  }

  async beforeMutation() {
    // An interrupted deploy may leave some stable keys with new content. Retire the
    // previous manifest before writing any of those keys so a retry reconciles them.
    if (!this.#previous || !this.#storage) return;
    this.#invalidation ??= this.#storage.write(JSON.stringify({ version: 1, inProgress: true }));
    await this.#invalidation;
  }

  async commit() {
    if (!this.#storage) return;
    if (
      !this.#invalidation &&
      this.#previous?.size === this.#current.size &&
      [...this.#current].every(([key, value]) => this.#previous?.get(key) === value)
    ) {
      return;
    }

    await this.#storage.write(
      JSON.stringify({ version: 1, fingerprints: Object.fromEntries(this.#current) }),
    );
  }
}
