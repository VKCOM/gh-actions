#!/usr/bin/env node

import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import process from 'node:process';
import type { ConfigurationPartial } from '../architecture/entities/config.ts';
import { Configuration } from '../architecture/entities/config.ts';
import type { Context } from '../architecture/entities/context.ts';
import type { Repositories } from '../architecture/entities/repositories.ts';
import { libRepository } from '../architecture/repositories/repositories.ts';
import { MainService } from '../architecture/services/main.ts';
import { createTimingRecorder, measure } from '../lib/timings.ts';

class SystemSignalAbortError extends Error {
  constructor() {
    super('System signal received');
  }
}

function mainContext(): Context {
  const controller = new AbortController();

  const abortProcess = () => {
    console.log('System signal received. Aborting operations...');
    controller.abort(new SystemSignalAbortError());
  };

  process.on('SIGINT', abortProcess);
  process.on('SIGTERM', abortProcess);

  return { signal: controller.signal };
}

async function loadConfig(configPath: string): Promise<ConfigurationPartial> {
  const absolutePath = path.isAbsolute(configPath)
    ? configPath
    : path.resolve(process.cwd(), configPath);

  const content = await fs.readFile(absolutePath, { encoding: 'utf-8' });
  const json = JSON.parse(content) as unknown;

  return Configuration.partial().parse(json);
}

async function main() {
  const ctx = mainContext();
  const recordTiming = createTimingRecorder('esm-deploy-timings.ndjson');
  if (recordTiming) ctx.recordTiming = recordTiming;

  console.log('start');
  await measure(ctx, 'deploy', async () => {
    const config = await loadConfig('esm-s3-deployer.json');
    const repositories: Repositories = await libRepository(ctx, config, {
      publicationManifest: true,
    });
    await new MainService(repositories).run(ctx, (packages, error) => {
      const message = `Skipped ESM publication for ${packages.join(', ')} due to a build error.`;
      if (process.env.GITHUB_ACTIONS === 'true') console.log(`::warning::${message}`);
      console.warn(message, error);
    });
  });

  console.log('end');
  process.exit(0);
}

void main();
