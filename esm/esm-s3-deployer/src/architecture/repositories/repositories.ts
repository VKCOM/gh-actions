import { Configuration, type ConfigurationPartial } from '../entities/config.ts';
import type { Context } from '../entities/context.ts';
import type { Repositories } from '../entities/repositories.ts';
import { Build } from './build.ts';
import {
  ConfigurationCache,
  ConfigurationFromObject,
  ConfigurationTesting,
} from './configuration.ts';
import { FS } from './fs.ts';
import { Mime } from './mime.ts';
import { Npm, NpmCache } from './npm.ts';
import { Package } from './package.ts';
import { S3, S3Console } from './s3.ts';
import { Semver } from './semver.ts';
import { Unpack } from './unpack.ts';

export async function halfProductionRepository(ctx: Context) {
  const configuration = new ConfigurationCache(new ConfigurationTesting());

  const cfg = await configuration.get(ctx);

  return {
    npm: new NpmCache(new Npm(cfg.registry.server)),
    fs: new FS(),
    unpack: new Unpack(),
    s3: new S3Console(),
    package: new Package(),
    build: new Build(),
    configuration,
    mime: new Mime(),
    semver: new Semver(),
  } satisfies Repositories;
}

export async function libRepository(
  _ctx: Context,
  cfg: ConfigurationPartial,
  { publicationManifest = false } = {},
) {
  const parsed = Configuration.parse(cfg);
  const configuration = new ConfigurationCache(new ConfigurationFromObject(parsed));
  const s3 = new S3(parsed.s3.bucket, parsed.s3.profile);

  return {
    npm: new NpmCache(new Npm(parsed.registry.server)),
    fs: new FS(),
    unpack: new Unpack(),
    s3,
    ...(publicationManifest && { publicationManifest: s3 }),
    package: new Package(),
    build: new Build(),
    configuration: configuration,
    mime: new Mime(),
    semver: new Semver(),
  } satisfies Repositories;
}
