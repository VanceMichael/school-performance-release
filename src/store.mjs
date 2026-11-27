import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256 } from './util.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

// 首次启动时把合成 fixtures 播种为业务状态；之后只读写状态目录，绝不回写 fixtures。
export async function seedState() {
  const records = JSON.parse(await readFile(resolve(root, 'fixtures/records.json'), 'utf8'));
  const state = {
    version: 1,
    schools: [],
    students: [],
    programs: [],
    stages: [],
    slots: [],
    assignments: [],
    consents: [],
    castChanges: [],
    appearances: [],
    footage: [],
    proposals: [],
    releases: [],
    takedownQueue: [],
    counters: { seq: 100 },
  };
  for (const row of records) {
    if (row.kind === 'school') state.schools.push({ id: row.id, name: row.name });
    if (row.kind === 'student') state.students.push({ id: row.id, name: row.name, schoolId: row.links[0] });
    if (row.kind === 'stage') state.stages.push({ id: row.id, equipment: [...row.equipment] });
    if (row.kind === 'slot') state.slots.push({ id: row.id, stageId: row.links[0], startsAt: row.startsAt, until: row.until, type: row.type });
    if (row.kind === 'program') {
      state.programs.push({
        id: row.id,
        name: row.name,
        revision: row.revision,
        durationSeconds: row.durationSeconds,
        equipment: [...row.equipment],
        cast: [...row.links],
        // 初始无人签认：报送事实不等于名单齐备。
        rosterConfirmed: {},
        seededFrom: row.id,
      });
    }
    if (row.kind === 'consent') {
      state.consents.push({
        id: row.id,
        studentId: row.links[0],
        programId: row.links[1],
        uses: [...row.uses],
        startsAt: row.startsAt,
        until: row.until,
        status: 'active',
        withdrawals: [],
      });
    }
    if (row.kind === 'incoming-cast-change') {
      // 替演只是可提交的输入事实，受理前不改变名单。
      state.castChanges.push({
        id: row.id,
        programId: row.links[0],
        outStudentId: row.links[1],
        inStudentId: row.links[2],
        revision: row.revision,
        status: 'pending',
        confirmations: {},
        createdAt: null,
        appliedAt: null,
      });
    }
    if (row.kind === 'footage') {
      const cues = JSON.parse(await readFile(resolve(root, row.path), 'utf8'));
      const bytes = await readFile(resolve(root, row.path));
      if (sha256(bytes) !== row.sha256) throw new Error(`footage_digest_mismatch:${row.id}`);
      state.footage.push({
        id: row.id,
        programId: row.links[0],
        path: row.path,
        durationSeconds: row.durationSeconds,
        sha256: row.sha256,
        cues,
      });
    }
    if (row.kind === 'edit-proposal') {
      state.proposals.push({
        id: row.id,
        footageId: row.links[0],
        intervals: row.intervals.map(x => [...x]),
        uses: [...row.uses],
        status: 'draft',
        decision: null,
        decidedAt: null,
        decidedBy: null,
      });
    }
    // incoming-consent-withdrawal 由授权接口显式受理，不在播种时自动生效。
  }
  return state;
}

export class Store {
  constructor(state, file) {
    this.state = state;
    this.file = file;
    this.queue = Promise.resolve();
  }

  static async open(stateDirectory) {
    if (!stateDirectory) throw new Error('state_directory_required');
    await mkdir(stateDirectory, { recursive: true });
    const file = resolve(stateDirectory, 'app-state.json');
    let state;
    try {
      state = JSON.parse(await readFile(file, 'utf8'));
      if (!state || state.version !== 1) throw new Error('bad_state_version');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      state = await seedState();
      await writeFile(file + '.tmp', JSON.stringify(state));
      await rename(file + '.tmp', file);
    }
    return new Store(state, file);
  }

  // 所有写操作串行化并原子替换落盘，避免并发写相互覆盖。
  async mutate(fn) {
    const run = this.queue.then(async () => {
      const result = await fn(this.state);
      await writeFile(this.file + '.tmp', JSON.stringify(this.state));
      await rename(this.file + '.tmp', this.file);
      return result;
    });
    this.queue = run.catch(() => {});
    return run;
  }

  read() {
    return this.state;
  }

  nextId(prefix) {
    const n = this.state.counters.seq++;
    return `${prefix}-${n}`;
  }
}
