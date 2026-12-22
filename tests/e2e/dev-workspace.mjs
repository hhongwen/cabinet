// A real, disposable work branch. Never run a simulated developer in the checkout under test.
import { test as base } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export let devDir;
export const test = base.extend({
  devWorkspace: [async ({}, use) => {
    devDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cabinet-dev-')));
    try {
      execFileSync('git', ['init', '-q', '-b', 'feature/e2e', devDir]);
      await use(devDir);
    } finally {
      fs.rmSync(devDir, { recursive: true, force: true });
      devDir = undefined;
    }
  }, { auto: true }]
});
