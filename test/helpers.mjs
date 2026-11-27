import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.mjs';
import { createAppWithActors, loadActors } from '../src/app.mjs';

export const AT = Date.parse('2026-11-27T06:00:00Z');
export const PERF_AT = Date.parse('2026-12-01T03:05:00Z');

export const TOKENS = {
  schoolA: 'synthetic-school-performance-release-school',
  schoolB: 'synthetic-q8-school-b-agent',
  guardianA: 'synthetic-school-performance-release-guardian',
  guardianB: 'synthetic-q8-guardian-b',
  guardianC: 'synthetic-q8-guardian-c',
  stage: 'synthetic-school-performance-release-stage',
  editor: 'synthetic-school-performance-release-editor',
  coordinator: 'synthetic-school-performance-release-coordinator',
  authorizer: 'synthetic-school-performance-release-authorizer',
};

// 内存模拟协作方：实现与 support/vendor.mjs 相同的幂等语义，便于驱动终态。
export class FakeVendor {
  constructor() {
    this.records = new Map();
    this.deliveryKeys = [];
  }
  key(provider, key) {
    return `${provider}:${key}`;
  }
  async send(provider, key, payload) {
    const id = this.key(provider, key);
    const existing = this.records.get(id);
    if (existing) {
      if (JSON.stringify(existing.payload) !== JSON.stringify(payload)) {
        const error = new Error('vendor_key_payload_conflict');
        error.status = 409;
        error.code = 'vendor_key_payload_conflict';
        throw error;
      }
      return existing;
    }
    const record = { key, provider, payload, status: 'accepted', result: null, revision: 1 };
    this.records.set(id, record);
    if (provider === 'screening') this.deliveryKeys.push(key);
    return record;
  }
  async query(provider, key) {
    const record = this.records.get(this.key(provider, key));
    if (!record) {
      const error = new Error('vendor_unknown_command');
      error.status = 404;
      error.code = 'vendor_unknown_command';
      throw error;
    }
    return record;
  }
  set(provider, key, status, result) {
    const record = this.records.get(this.key(provider, key));
    if (!record) throw new Error(`missing fake record ${id}`);
    record.status = status;
    record.result = result;
    record.revision++;
  }
}

export async function makeApp({ vendor = new FakeVendor(), clock = () => AT } = {}) {
  const stateDirectory = await mkdtemp(join(tmpdir(), 'app-'));
  const store = await Store.open(stateDirectory);
  const actors = await loadActors();
  const app = createAppWithActors(store, actors, { vendor, clock });
  return {
    app,
    store,
    vendor,
    stateDirectory,
    auth: token => app.authenticate(token),
    cleanup: () => rm(stateDirectory, { recursive: true, force: true }),
  };
}

// 接收 thunk 而非已启动的 promise，确保拒绝发生在 try 内被捕获。
export async function expectError(thunk, status, code) {
  let error;
  try {
    await thunk();
  } catch (caught) {
    error = caught;
  }
  if (error === undefined) throw new Error(`expected ${status}/${code} but resolved`);
  if (error.status !== status || error.code !== code) {
    throw new Error(`expected ${status}/${code} got ${error.status}/${error.code}`);
  }
  return error;
}

// 应用 fixtures 中预置的替演（student-b → student-c），双方学校各自签认后生效。
export async function applySeededSubstitution(app, auth, at = AT) {
  await app.confirmCastChange(auth(TOKENS.schoolB), 'substitution', at);
}