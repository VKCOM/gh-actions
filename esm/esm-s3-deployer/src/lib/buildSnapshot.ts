import { createHash } from 'node:crypto';
import * as path from 'node:path/posix';
import { init, parse } from 'es-module-lexer';
import { dependencyGroups } from './dependencyGroups.ts';

export type BuildSnapshot = {
  files: ReadonlyMap<string, { immutableKey: string; immutable: Buffer; entry: Buffer }>;
  skipped: ReadonlyMap<string, string>;
};

export async function buildSnapshot(
  files: ReadonlyMap<string, Buffer>,
  unavailable: ReadonlySet<string> = new Set(),
  unavailablePackages: ReadonlySet<string> = new Set(),
): Promise<BuildSnapshot> {
  await init();

  const sorted = [...files].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const graph = new Map(sorted.map(([key]) => [key, new Set<string>()]));
  const modules = new Map<string, ReturnType<typeof parse>>();
  const directories = new Map<string, string[]>();
  const skipped = new Map<string, string>();

  function directory(key: string) {
    return key
      .split('/')
      .slice(0, key.startsWith('@') ? 2 : 1)
      .join('/');
  }

  function isUnavailable(key: string) {
    return (
      unavailable.has(key) ||
      (unavailablePackages.size > 0 && unavailablePackages.has(directory(key)))
    );
  }

  function importFile(key: string, specifier: string) {
    if (!specifier.startsWith('/') && !specifier.startsWith('.')) return;

    const suffixIndex = specifier.search(/[?#]/);
    const pathname = suffixIndex === -1 ? specifier : specifier.slice(0, suffixIndex);
    const suffix = suffixIndex === -1 ? '' : specifier.slice(suffixIndex);
    const target = pathname.startsWith('/')
      ? pathname.slice(1)
      : path.join(path.dirname(key), pathname);

    if (!files.has(target) && !isUnavailable(target)) {
      throw new Error(`Missing snapshot module ${specifier} imported by ${key}`);
    }

    return { target, suffix };
  }

  for (const [key, contents] of sorted) {
    if (!/\.m?js$/.test(key)) continue;

    const parsed = parse(contents.toString('utf8'));
    modules.set(key, parsed);

    for (const imported of parsed[0]) {
      if (imported.type === 'dynamic' && imported.glob) continue;
      const dependency = imported.specifier && importFile(key, imported.specifier);
      if (dependency) graph.get(key)?.add(dependency.target);
    }
  }

  if (unavailable.size || unavailablePackages.size) {
    // Propagate missing entries along actual imports before grouping files for runtime URLs.
    for (const group of dependencyGroups(graph)) {
      const missing = group
        .flatMap((key) => [key, ...(graph.get(key) ?? [])])
        .find((key) => isUnavailable(key) || skipped.has(key));
      if (!missing) continue;
      for (const key of group) {
        if (!graph.delete(key)) continue;
        skipped.set(key, missing);
        modules.delete(key);
      }
    }
  }

  for (const key of graph.keys()) {
    const root = directory(key);
    const members = directories.get(root) ?? [];
    members.push(key);
    directories.set(root, members);
  }

  for (const [key, [imports]] of modules) {
    if (
      !imports.some(
        (entry) =>
          entry.type === 'import-meta' ||
          (entry.type === 'dynamic' && (entry.specifier === undefined || entry.glob)),
      )
    )
      continue;

    // Computed imports and import.meta may reference paths the lexer cannot
    // enumerate, including Rspack's publicPath for assets and workers. Keep that
    // package's output together so those relative paths still work.
    for (const member of directories.get(directory(key)) ?? []) {
      graph.get(key)?.add(member);
      graph.get(member)?.add(key);
    }
  }

  const immutableKeys = new Map<string, string>();

  for (const group of dependencyGroups(graph)) {
    const members = new Set(group);
    const hash = createHash('sha256').update('esm-s3-deployer:files-v2');

    for (const key of group.sort()) {
      const contents = files.get(key);
      if (!contents) throw new Error(`Missing snapshot file ${key}`);

      hash.update(JSON.stringify([key, contents.length])).update(contents);

      for (const dependency of [...(graph.get(key) ?? [])].sort()) {
        if (members.has(dependency)) continue;

        const target = immutableKeys.get(dependency);
        if (!target) throw new Error(`Unhashed snapshot dependency ${dependency}`);

        hash.update(JSON.stringify([dependency, target]));
      }
    }

    const prefix = `__builds/${hash.digest('hex')}`;
    for (const key of group) immutableKeys.set(key, `${prefix}/${key}`);
  }

  const snapshot: BuildSnapshot['files'] = new Map(
    sorted
      .filter(([key]) => !skipped.has(key))
      .map(([key, contents]) => {
        const immutableKey = immutableKeys.get(key);
        if (!immutableKey) throw new Error(`Unhashed snapshot file ${key}`);

        const parsed = modules.get(key);
        if (!parsed) return [key, { immutableKey, immutable: contents, entry: contents }];

        let code = contents.toString('utf8');
        const [imports, exports] = parsed;

        // Work backwards so replacing one specifier leaves earlier lexer offsets valid.
        for (const imported of [...imports].reverse()) {
          if (imported.type === 'dynamic' && imported.glob) continue;
          const dependency = imported.specifier && importFile(key, imported.specifier);
          if (!dependency) continue;

          const target = JSON.stringify(
            `/${immutableKeys.get(dependency.target)}${dependency.suffix}`,
          );
          const start = imported.type === 'dynamic' ? imported.start : imported.start - 1;
          const end = imported.type === 'dynamic' ? imported.end : imported.end + 1;
          code = code.slice(0, start) + target + code.slice(end);
        }

        const url = JSON.stringify(`/${immutableKey}`);
        const hasDefault = exports.some(
          (entry) => entry.type !== 'reexport-all' && entry.name === 'default',
        );
        const entry = `export * from ${url};${hasDefault ? ` export { default } from ${url};` : ''}\n`;

        return [key, { immutableKey, immutable: Buffer.from(code), entry: Buffer.from(entry) }];
      }),
  );

  return { files: snapshot, skipped };
}
