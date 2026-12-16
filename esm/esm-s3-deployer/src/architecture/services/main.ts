import * as path from 'node:path';
import * as pathPosix from 'node:path/posix';
import { addAbortSignal, Readable } from 'node:stream';
import { buildSnapshot } from '../../lib/buildSnapshot.ts';
import { generateCacheControl } from '../../lib/cache.ts';
import { chunk } from '../../lib/chunk.ts';
import { dependencyGroups } from '../../lib/dependencyGroups.ts';
import { difference } from '../../lib/difference.ts';
import { secondsInYear } from '../../lib/duration.ts';
import { PublicationManifest, publicationHash } from '../../lib/publicationManifest.ts';
import { measure } from '../../lib/timings.ts';
import { type Context, contextWithTimeout } from '../entities/context.ts';
import type { PackageJson } from '../entities/package.ts';
import type { BuildPackage, Repositories } from '../entities/repositories.ts';
import { type PackageVersion, type PackageVersionDependency, RegistryService } from './registry.ts';
import { Service } from './service.ts';

const maxConcurrentUploadFiles = 4;
const maxConcurrentAliasCopies = 8;
const maxDeleteFiles = 1000;
const immutableCacheControl = generateCacheControl({
  public: true,
  maxAge: secondsInYear,
  sMaxAge: secondsInYear,
  immutable: true,
});
const entryCacheControl = generateCacheControl({ public: true, noCache: true });

type PreparedPackage = {
  version: PackageVersion;
  packageJson: PackageJson;
  packagePath: string;
  buildPath: string;
  subpaths: Set<string>;
  requireSubpaths: Set<string>;
  failedEntries: Map<string, unknown>;
  browserEntries?: ReadonlyArray<string> | undefined;
};

type BuildWarning = (targets: readonly string[], error: unknown) => void;

function packageKey({ name, version }: PackageVersionDependency): string {
  return `${name}@${version}`;
}

function getPreparedPackage(
  packages: ReadonlyMap<string, PreparedPackage>,
  version: PackageVersionDependency,
): PreparedPackage {
  const key = packageKey(version);
  const prepared = packages.get(key);

  if (!prepared) throw new Error(`Unprepared dependency ${key}`);

  return prepared;
}

function loggerTask(name: string) {
  console.log(`[${name}]: start`);

  return {
    log: (data: string) => console.log(`[${name}]:`, data),
    [Symbol.dispose]: () => {
      console.log(`[${name}]: finish`);
    },
  };
}

export class MainService extends Service {
  readonly #registry: RegistryService;

  constructor(repositories: Repositories) {
    super(repositories);

    this.#registry = new RegistryService(repositories);
  }

  async #s3Context(ctx: Context): Promise<Context> {
    const configuration = await this.repositories.configuration.get(ctx);

    return contextWithTimeout(ctx, configuration.timeout.s3);
  }

  async #uploadFile(
    ctx: Context,
    key: string,
    stream: Readable,
    cacheControl: string,
    contentLength?: number,
    contentType?: string,
  ) {
    return await this.repositories.s3.upload(
      await this.#s3Context(ctx),
      stream,
      key,
      contentType ?? (await this.repositories.mime.get(ctx, key)),
      { CacheControl: cacheControl, ContentLength: contentLength },
    );
  }

  async #uploadPackageFiles(
    ctx: Context,
    prepared: PreparedPackage,
    generated: ReadonlyMap<string, unknown>,
    uploadedAssets: Set<string>,
    skippedEntries: ReadonlySet<string>,
    manifest: PublicationManifest,
  ) {
    const prefix = packageKey(prepared.version);
    const listContext = await this.#s3Context(ctx);
    let existingKeys: Set<string> | undefined;
    try {
      existingKeys = new Set(await this.repositories.s3.list(listContext, `${prefix}/`));
    } catch (error) {
      ctx.signal.throwIfAborted();
      console.warn(`[${prefix}]: could not list package files, continuing with uploads`, error);
    }

    const files = await this.repositories.package.fileList(ctx, prepared.packagePath);
    for (const fileChunk of chunk(files, maxConcurrentUploadFiles)) {
      await Promise.all(
        fileChunk.map(async (file) => {
          const key = pathPosix.join(prefix, file);
          if (skippedEntries.has(key) || generated.has(key)) return;

          const isJavaScript = /\.m?js$/.test(file);
          const exists = existingKeys?.has(key) ?? false;
          // Versioned non-JS assets are immutable. Their versioned S3 key identifies the source.
          let fingerprint =
            manifest.enabled && !isJavaScript
              ? publicationHash('immutable-asset', key).digest('hex')
              : undefined;
          if (!isJavaScript && exists) {
            manifest.keep(key, fingerprint);
            return;
          }

          const filePath = path.join(prepared.packagePath, file);
          const cacheControl = isJavaScript ? entryCacheControl : immutableCacheControl;
          const contentType = await this.repositories.mime.get(ctx, key);

          if (manifest.enabled && isJavaScript) {
            // A JS key may switch between the original file and a generated entry.
            const hash = publicationHash('file', contentType, cacheControl);
            const stream = addAbortSignal(
              ctx.signal,
              this.repositories.fs.createReadStream(filePath),
            );
            for await (const data of stream) hash.update(data);
            fingerprint = hash.digest('hex');
          }

          if (!manifest.matches(key, fingerprint, exists)) {
            await manifest.beforeMutation();
            await this.#uploadFile(
              ctx,
              key,
              this.repositories.fs.createReadStream(filePath),
              cacheControl,
              undefined,
              contentType,
            );
            if (manifest.enabled && !isJavaScript) uploadedAssets.add(key);
          }
          manifest.keep(key, fingerprint);
        }),
      );
    }
    return existingKeys;
  }

  async #copyMajorAliasFiles(
    ctx: Context,
    files: ReadonlyArray<{ source: string; destination: string }>,
  ): Promise<void> {
    const pending = files.values();
    let failed = false;

    const workers = Array.from(
      { length: Math.min(maxConcurrentAliasCopies, files.length) },
      async () => {
        try {
          for (const { source, destination } of pending) {
            if (failed) return;
            ctx.signal.throwIfAborted();
            await this.repositories.s3.copy(await this.#s3Context(ctx), source, destination, {
              CacheControl: entryCacheControl,
            });
          }
        } catch (error) {
          failed = true;
          throw error;
        }
      },
    );

    // Wait for outstanding copies before propagating a failure or deleting old keys.
    const results = await Promise.allSettled(workers);
    const failure = results.find((result) => result.status === 'rejected');
    if (failure) throw failure.reason;
  }

  async #copyToMajorTag(
    ctx: Context,
    version: PackageVersion,
    skippedEntries: ReadonlySet<string>,
    uploadedAssets: ReadonlySet<string>,
    manifest: PublicationManifest,
  ) {
    const majorTagKeyPrefix = `${version.name}@${version.majorTag}/`;
    const sourcePrefix = `${packageKey(version)}/`;
    const partial = [...skippedEntries].some((key) => key.startsWith(sourcePrefix));

    const listBefore = await this.repositories.s3.list(
      await this.#s3Context(ctx),
      majorTagKeyPrefix,
    );
    const existing = new Set(listBefore);
    const sources = await this.repositories.s3.list(await this.#s3Context(ctx), sourcePrefix);
    const retained: string[] = [];
    const toCopy: Array<{ source: string; destination: string }> = [];

    for (const source of sources) {
      if (skippedEntries.has(source)) continue;

      const destination = source.replace(sourcePrefix, majorTagKeyPrefix);
      const sourceFingerprint = manifest.get(source);
      const fingerprint =
        sourceFingerprint &&
        publicationHash('alias', sourceFingerprint, entryCacheControl).digest('hex');

      // Restoring an asset can change its bytes without changing its key-based fingerprint.
      if (
        uploadedAssets.has(source) ||
        !manifest.matches(destination, fingerprint, existing.has(destination))
      ) {
        toCopy.push({ source, destination });
      }
      retained.push(destination);
      manifest.keep(destination, fingerprint);
    }

    if (toCopy.length > 0) {
      await manifest.beforeMutation();
      await this.#copyMajorAliasFiles(ctx, toCopy);
    }
    if (partial) return;

    const diff = difference(listBefore, retained);
    if (diff.length === 0) return;

    await manifest.beforeMutation();
    for (const keys of chunk(diff, maxDeleteFiles)) {
      await this.repositories.s3.delete(await this.#s3Context(ctx), ...keys);
    }
  }

  async #preparePackageVersion(
    ctx: Context,
    version: PackageVersion,
    packages: Map<string, PreparedPackage>,
    resources: AsyncDisposableStack,
  ) {
    const key = packageKey(version);
    const existing = packages.get(key);

    if (existing) return existing;

    const tmpDir = resources.use(await this.repositories.fs.mkdtempDisposable());

    const packagePath = tmpDir.path;

    await measure(
      ctx,
      'npm.downloadAndUnpack',
      () => this.repositories.unpack.downloadAndUnpack(ctx, version.tarball, packagePath),
      key,
    );

    const packageJson = await this.repositories.package.packageJson(ctx, packagePath);

    const buildDir = resources.use(await this.repositories.fs.mkdtempDisposable());
    const prepared: PreparedPackage = {
      version,
      packageJson,
      packagePath,
      buildPath: buildDir.path,
      subpaths: new Set(),
      requireSubpaths: new Set(),
      failedEntries: new Map(),
    };
    packages.set(key, prepared);

    for (const dependency of version.dependencies) {
      await this.#preparePackageRange(
        ctx,
        dependency.name,
        dependency.version,
        packages,
        resources,
      );
    }

    return prepared;
  }

  async #preparePackageRange(
    ctx: Context,
    name: string,
    range: string,
    packages: Map<string, PreparedPackage>,
    resources: AsyncDisposableStack,
  ): Promise<PreparedPackage[]> {
    const packageResolve = await this.#registry.resolve(ctx, name, range);

    const prepared: PreparedPackage[] = [];

    for (const version of packageResolve) {
      prepared.push(await this.#preparePackageVersion(ctx, version, packages, resources));
    }

    return prepared;
  }

  async #buildPackages(
    ctx: Context,
    packages: ReadonlyMap<string, PreparedPackage>,
    roots: ReadonlySet<PreparedPackage>,
    onBuildWarning?: BuildWarning,
  ) {
    // A new legacy subpath may import more subpaths, including from a dependency
    // already built for another consumer. Finish that graph before publishing.
    const graph = new Map<PreparedPackage, Set<PreparedPackage>>();
    const skipped = new Set<PreparedPackage>();
    const skip = (group: readonly PreparedPackage[], error: unknown) => {
      ctx.signal.throwIfAborted();
      if (!onBuildWarning) throw error;
      onBuildWarning(
        group.map(({ version }) => packageKey(version)),
        error,
      );
      for (const prepared of group) skipped.add(prepared);
    };
    const options = (prepared: PreparedPackage): BuildPackage => {
      prepared.failedEntries.clear();
      return {
        packagePath: prepared.packagePath,
        outputPath: prepared.buildPath,
        packageJson: prepared.packageJson,
        dependencies: prepared.version.dependencies,
        subpaths: [...new Set([...prepared.subpaths, ...(prepared.browserEntries ?? [])])].sort(),
        requireSubpaths: [...prepared.requireSubpaths].sort(),
        includeAllEntries: roots.has(prepared) && prepared.browserEntries === undefined,
        ...(onBuildWarning && {
          onEntryBuildError: (file: string, error: unknown) =>
            prepared.failedEntries.set(file, error),
        }),
      };
    };
    const requireEdges: Array<[PreparedPackage, PreparedPackage]> = [];
    const pending = new Set(roots);

    for (const prepared of pending) {
      pending.delete(prepared);
      if (skipped.has(prepared)) continue;
      if (!graph.has(prepared)) graph.set(prepared, new Set());

      const imports = await this.repositories.build
        .build(ctx, options(prepared))
        .catch((error: unknown) => {
          skip([prepared], error);
        });
      if (!imports) continue;

      const dependencies = new Set<PreparedPackage>();
      graph.set(prepared, dependencies);

      for (const { name, subpath, commonjs } of imports) {
        const dependencyVersion = prepared.version.dependencies.find(
          (dependency) => dependency.name === name,
        );
        if (!dependencyVersion) throw new Error(`Unprepared dependency ${name}`);

        const dependency = getPreparedPackage(packages, dependencyVersion);

        dependencies.add(dependency);
        if (commonjs) requireEdges.push([prepared, dependency]);

        const subpaths = commonjs ? dependency.requireSubpaths : dependency.subpaths;

        if (subpaths.has(subpath)) continue;

        subpaths.add(subpath);
        pending.add(dependency);
      }
    }

    // A require must execute its target at the call site, including lazy calls.
    // Make require edges bidirectional for grouping so connected packages share
    // Rspack's synchronous module cache instead of eager external ESM imports.
    const buildGraph = new Map([...graph].map(([pkg, edges]) => [pkg, new Set(edges)]));
    for (const [consumer, dependency] of requireEdges) buildGraph.get(dependency)?.add(consumer);

    for (const group of dependencyGroups(buildGraph)) {
      // External imports into skipped packages are handled per output in the snapshot.
      const failedDependency = group.find((pkg) => skipped.has(pkg));

      if (failedDependency) {
        const affected = group.filter((pkg) => !skipped.has(pkg));
        if (affected.length) {
          skip(
            affected,
            new Error(`Build depends on skipped ${packageKey(failedDependency.version)}`),
          );
        }
        continue;
      }

      if (group.length < 2) continue;

      group.sort((a, b) => packageKey(a.version).localeCompare(packageKey(b.version)));
      const [first, ...rest] = group;

      if (!first) continue;

      await this.repositories.build
        .build(ctx, { ...options(first), bundledPackages: rest.map(options) })
        .catch((error: unknown) => skip(group, error));
    }

    return { graph, skipped };
  }

  async #publishPackages(
    ctx: Context,
    graph: ReadonlyMap<PreparedPackage, ReadonlySet<PreparedPackage>>,
    skippedPackages: ReadonlySet<string>,
    manifest: PublicationManifest,
    onBuildWarning?: BuildWarning,
  ) {
    const files = new Map<string, Buffer>();
    const skippedEntries = new Set<string>();

    for (const prepared of graph.keys()) {
      const prefix = packageKey(prepared.version);
      for (const [file, error] of prepared.failedEntries) {
        const key = pathPosix.join(prefix, file);
        skippedEntries.add(key);
        onBuildWarning?.([key], error);
      }
      for (const file of await this.repositories.package.fileList(ctx, prepared.buildPath)) {
        files.set(
          pathPosix.join(prefix, file),
          await this.repositories.fs.readFile(ctx, path.join(prepared.buildPath, file)),
        );
      }
    }

    const snapshot = await measure(ctx, 'snapshot.build', () =>
      buildSnapshot(files, skippedEntries, skippedPackages),
    );
    for (const [key, dependency] of snapshot.skipped) {
      skippedEntries.add(key);
      onBuildWarning?.([key], new Error(`Build depends on skipped ${dependency}`));
    }
    const snapshotFiles = [...snapshot.files.values()];
    const prefixes = new Set(
      snapshotFiles.map(({ immutableKey }) => `${immutableKey.split('/', 2).join('/')}/`),
    );
    const existingKeys = new Set<string>();

    await measure(ctx, 'snapshot.listExisting', async () => {
      for (const prefixChunk of chunk([...prefixes], maxConcurrentUploadFiles)) {
        const listings = await Promise.all(
          prefixChunk.map(async (prefix) =>
            this.repositories.s3.list(await this.#s3Context(ctx), prefix),
          ),
        );

        for (const keys of listings) {
          for (const key of keys) existingKeys.add(key);
        }
      }
    });

    const missingFiles = snapshotFiles.filter(
      ({ immutableKey }) => !existingKeys.has(immutableKey),
    );

    // Finish the entire immutable graph before switching any stable entry URL.
    await measure(ctx, 'snapshot.uploadMissing', async () => {
      for (const fileChunk of chunk(missingFiles, maxConcurrentUploadFiles)) {
        await Promise.all(
          fileChunk.map(({ immutableKey, immutable }) =>
            this.#uploadFile(
              ctx,
              immutableKey,
              Readable.from([immutable]),
              immutableCacheControl,
              immutable.length,
            ),
          ),
        );
      }
    });

    const uploadedAssets = new Set<string>();
    const existingEntries = new Set<string>();
    for (const prepared of graph.keys()) {
      using logger = loggerTask(packageKey(prepared.version));
      logger.log('upload package files');
      const existing = await measure(
        ctx,
        'package.uploadFiles',
        () =>
          this.#uploadPackageFiles(
            ctx,
            prepared,
            snapshot.files,
            uploadedAssets,
            skippedEntries,
            manifest,
          ),
        packageKey(prepared.version),
      );
      for (const key of existing ?? []) {
        if (snapshot.files.has(key)) existingEntries.add(key);
      }
    }

    await measure(ctx, 'entries.upload', async () => {
      for (const fileChunk of chunk([...snapshot.files], maxConcurrentUploadFiles)) {
        await Promise.all(
          fileChunk.map(async ([key, { entry }]) => {
            const contentType = await this.repositories.mime.get(ctx, key);
            const fingerprint = manifest.enabled
              ? publicationHash('file', contentType, entryCacheControl).update(entry).digest('hex')
              : undefined;
            if (!manifest.matches(key, fingerprint, existingEntries.has(key))) {
              await manifest.beforeMutation();
              await this.#uploadFile(
                ctx,
                key,
                Readable.from([entry]),
                entryCacheControl,
                entry.length,
                contentType,
              );
            }
            manifest.keep(key, fingerprint);
          }),
        );
      }
    });
    return { skippedEntries, uploadedAssets };
  }

  async run(ctx: Context, onBuildWarning?: BuildWarning) {
    await using resources = new AsyncDisposableStack();
    const packages = new Map<string, PreparedPackage>();
    const roots = new Set<PreparedPackage>();
    const configuration = await this.repositories.configuration.get(ctx);
    const configured = new Map(Object.entries(configuration.packages));

    await measure(ctx, 'packages.prepare', async () => {
      for (const [packageName, range] of configured) {
        for (const prepared of await this.#preparePackageRange(
          ctx,
          packageName,
          range,
          packages,
          resources,
        )) {
          prepared.browserEntries = configuration.browserEntries[packageName];
          roots.add(prepared);
        }
      }
    });

    const { graph, skipped } = await measure(ctx, 'packages.build', () =>
      this.#buildPackages(ctx, packages, roots, onBuildWarning),
    );

    const publishable = new Map([...graph].filter(([prepared]) => !skipped.has(prepared)));
    const skippedPackages = new Set([...skipped].map(({ version }) => packageKey(version)));
    const storage = this.repositories.publicationManifest;
    const manifest = await PublicationManifest.load(
      storage && {
        read: () =>
          measure(ctx, 'manifest.read', async () =>
            storage.readPublicationManifest(await this.#s3Context(ctx)),
          ),
        write: (body) =>
          measure(ctx, 'manifest.write', async () =>
            storage.writePublicationManifest(await this.#s3Context(ctx), body),
          ),
      },
    );
    const { skippedEntries, uploadedAssets } = await this.#publishPackages(
      ctx,
      publishable,
      skippedPackages,
      manifest,
      onBuildWarning,
    );

    const aliases = new Map<string, PackageVersion>();

    for (const { version } of graph.keys()) {
      if (!version.majorTag) continue;

      const key = `${version.name}@${version.majorTag}`;
      const previous = aliases.get(key);

      if (
        !previous ||
        this.repositories.semver
          .latestByMajor([previous.version, version.version])
          .get(version.majorTag) === version.version
      ) {
        aliases.set(key, version);
      }
    }

    for (const [alias, version] of aliases) {
      // Keep the existing alias when the newest version was skipped.
      if (!publishable.has(getPreparedPackage(packages, version))) continue;
      await measure(
        ctx,
        'alias.update',
        () => this.#copyToMajorTag(ctx, version, skippedEntries, uploadedAssets, manifest),
        alias,
      );
    }
    await manifest.commit();
  }
}
