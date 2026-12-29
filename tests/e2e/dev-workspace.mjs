import { test as base } from '@playwright/test';
import { makeTempRepo } from './helpers.mjs';

export let devDir;
export const test = base.extend({
  devWorkspace: [async ({}, use) => {
    const repo = makeTempRepo('cabinet-dev-');
    devDir = repo.dir;
    try {
      await use(devDir);
    } finally {
      repo.cleanup();
      devDir = undefined;
    }
  }, { auto: true }]
});
