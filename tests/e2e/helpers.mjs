import { expect } from '@playwright/test';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const RUN = Date.now().toString(36).slice(-5);
export const title = (s) => `E2E-${RUN}-${s}`;
export const E2E_DATA = path.join(os.tmpdir(), 'cabinet-e2e');

export async function apiGet(request, url) {
  const res = await request.get(url);
  expect(res.ok()).toBeTruthy();
  return res.json();
}
export async function apiPost(request, url, data = {}, status) {
  const res = await request.post(url, { data });
  if (status !== undefined) expect(res.status()).toBe(status);
  else expect(res.ok()).toBeTruthy();
  return res.json();
}
export async function apiPatch(request, url, data = {}) {
  const res = await request.patch(url, { data });
  expect(res.ok()).toBeTruthy();
  return res.json();
}

export const createProject = (request, name, extra = {}) => apiPost(request, '/api/projects', { name, ...extra });
export async function newProject(request, name, dirs = []) {
  await request.post('/api/projects', { data: { name, dirs } });
  return name;
}
export const addTask = (request, project, over = {}) =>
  apiPost(request, '/api/tasks', typeof project === 'object' ? { classify: false, ...project } : { classify: false, project, ...over });

export async function seedTask(request, name, taskOver = {}, projOver = {}) {
  const project = await createProject(request, title(name), projOver);
  const task = await addTask(request, project.name, { title: title(name), ...taskOver });
  return { project, task };
}

export const allTasks = async (request) => (await apiGet(request, '/api/tasks?include_archived=1')).tasks;
export const getTask = (request, id) => apiGet(request, `/api/tasks/${id}`);
export const getSessions = async (request, id) => (await apiGet(request, `/api/tasks/${id}/sessions`)).sessions;
export const addSession = async (request, id, data) => (await apiPost(request, `/api/tasks/${id}/sessions`, data)).session;
export const addDecision = async (request, id, data) => (await apiPost(request, `/api/tasks/${id}/decisions`, data)).decision;
export const saveContext = (request, id, body, extra = {}) =>
  apiPost(request, `/api/tasks/${id}/context`, { body, expectedVersion: 0, ...extra });

export async function withSettings(request, patch, fn) {
  const before = await apiGet(request, '/api/settings');
  await apiPost(request, '/api/settings', patch);
  try { return await fn(before); }
  finally { await apiPost(request, '/api/settings', Object.fromEntries(Object.keys(patch).map((k) => [k, before[k]]))); }
}

export function initGitRepo(dir, files = {}, branch = 'feature/e2e', msg = 'baseline') {
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content);
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  const commit = (m = 'work') => {
    git('add', '-A');
    git('-c', 'user.name=Cabinet', '-c', 'user.email=cabinet@example.test', 'commit', '-qm', m);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '-b', branch);
  const head = Object.keys(files).length ? commit(msg) : '';
  return { dir, git, commit, head };
}

export function makeTempDir(prefix = 'cabinet-e2e-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
export function makeTempRepo(prefix, files = {}, branch = 'feature/e2e') {
  const tmp = makeTempDir(prefix);
  return { ...initGitRepo(tmp.dir, files, branch), cleanup: tmp.cleanup };
}

export function withE2EDb(fn) {
  const db = new DatabaseSync(path.join(E2E_DATA, 'tasks.db'));
  try { return fn(db); } finally { db.close(); }
}

export function insertArtifact(taskId, {
  id, rel, content, kind = 'diff', sourceKind = 'task', sourceId = null,
  mediaType = 'text/x-diff', checkState = 'checked', meta = '{}'
}) {
  const abs = path.join(E2E_DATA, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
  const buf = Buffer.from(content, 'utf8');
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  withE2EDb((db) => {
    db.prepare(`INSERT INTO artifacts
      (id, task_id, source_kind, source_id, kind, path, sha256, bytes, media_type,
       check_state, check_note, meta, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      id, taskId, sourceKind, sourceId, kind, rel, sha, buf.length, mediaType, checkState, '', meta, new Date().toISOString()
    );
  });
}

export const cardOf = (page, id) => page.locator(`.card[data-id="${id}"]`);
export const btn = (scope, name, exact) => scope.getByRole('button', exact ? { name, exact: true } : { name });
export const clickBtn = (scope, name, exact) => btn(scope, name, exact).click();

export async function waitPost(page, suffix, action, timeout) {
  const wait = page.waitForResponse(
    (r) => r.url().endsWith(suffix) && r.request().method() === 'POST',
    timeout ? { timeout } : undefined
  );
  await action();
  return wait;
}

export async function openCard(page, taskId, { url = '/#board', view, project, tab, sect, toggleSect } = {}) {
  if (url) await page.goto(url);
  if (project) await page.locator('#navProjects').getByText(project, { exact: true }).click();
  if (view) await page.locator(`[data-view="${view}"]`).click();
  await cardOf(page, taskId).click();
  if (tab) await page.locator(`[data-dr-tab="${tab}"]`).click();
  if (!sect) return page.locator('#drOverview');
  const loc = page.locator(`.sect[data-k="${sect}"]`);
  if (toggleSect) await loc.locator(toggleSect === true ? '.sect-h' : toggleSect).click();
  return loc;
}

export async function openMoreAction(page, label) {
  await page.getByLabel('更多操作').click();
  await clickBtn(page.locator('#drMore'), label, true);
}

export async function openSettingsTab(page, tabName, gotoUrl) {
  if (gotoUrl) await page.goto(gotoUrl);
  await page.locator('#settingsBtn').click();
  const tab = page.getByRole('tab', { name: tabName });
  await tab.click();
  return tab;
}

export async function expectTexts(locator, texts, opts) {
  for (const text of texts) await expect(locator).toContainText(text, opts);
}
export async function expectNotTexts(locator, texts) {
  for (const text of texts) await expect(locator).not.toContainText(text);
}
export async function expectVisible(...locs) {
  for (const loc of locs) await expect(loc).toBeVisible();
}
export async function expectHidden(...locs) {
  for (const loc of locs) await expect(loc).toBeHidden();
}
export async function expectHiddenButtons(scope, names) {
  for (const name of names) await expect(btn(scope, name)).toHaveCount(0);
}
export async function expectNoOverflow(locator, tol = 0) {
  expect(await locator.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(tol);
}

export async function dragCardTo(page, id, col) {
  await page.evaluate(([taskId, column]) => {
    const src = document.querySelector(`.card[data-id="${taskId}"]`);
    const target = document.querySelector(`.col[data-col="${column}"]`);
    if (!src || !target) throw new Error('卡片或列不存在: ' + taskId);
    const dt = new DataTransfer();
    src.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
    target.dispatchEvent(new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }));
    target.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    src.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt }));
  }, [id, col]);
}
