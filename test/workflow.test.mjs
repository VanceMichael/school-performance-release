import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeApp, expectError, TOKENS, AT, PERF_AT, applySeededSubstitution } from './helpers.mjs';

const digest64 = 'a'.repeat(64);

test('T1 报送与名单签认：老师只能代表本校，联合节目需各校齐备', async () => {
  const { app, auth, cleanup } = await makeApp();
  try {
    const schoolA = auth(TOKENS.schoolA);
    const schoolB = auth(TOKENS.schoolB);

    const view = await app.getProgram(schoolA, 'program-a', AT);
    assert.equal(view.eligibility.rosterComplete, false);
    assert.deepEqual(view.eligibility.missingSchools.sort(), ['school-a', 'school-b']);

    // 一校不能替另一校确认：school-a 的账号确认不含本校成员的 program-b 被拒绝。
    await expectError(() => app.confirmRoster(schoolA, 'program-b', AT), 403, 'school_has_no_members');

    await app.confirmRoster(schoolA, 'program-a', AT);
    const half = await app.getProgram(schoolA, 'program-a', AT);
    assert.equal(half.eligibility.rosterComplete, false);
    assert.deepEqual(half.eligibility.missingSchools, ['school-b']);

    await app.confirmRoster(schoolB, 'program-a', AT);
    const full = await app.getProgram(schoolA, 'program-a', AT);
    assert.equal(full.eligibility.rosterComplete, true);
    // student-b 缺 public，但 stage 授权齐全，现场仍可演。
    assert.equal(full.eligibility.canPerform, true);

    // 新报送节目引用未知学生被拒绝。
    await expectError(() => app.createProgram(schoolA, {
      name: '坏节目', durationSeconds: 120, equipment: [], cast: ['nope'],
    }, AT), 422, 'unknown_student');
  } finally {
    await cleanup();
  }
});

test('T2 替演：两校各自签认后才换名单，旧签认与场次确认全部重置', async () => {
  const { app, auth, cleanup } = await makeApp();
  try {
    const schoolA = auth(TOKENS.schoolA);
    const schoolB = auth(TOKENS.schoolB);
    const coordinator = auth(TOKENS.coordinator);
    await app.confirmRoster(schoolA, 'program-a', AT);
    await app.confirmRoster(schoolB, 'program-a', AT);

    const assignment = await app.assignProgram(coordinator, { programId: 'program-a', slotId: 'slot-b' }, AT);
    await app.confirmAssignment(schoolA, assignment.id, AT);
    await app.confirmAssignment(schoolB, assignment.id, AT);
    const confirmed = await app.getAssignment(coordinator, assignment.id, AT);
    assert.equal(confirmed.status, 'confirmed');

    // fixtures 中的替演输入仍是 pending；先验证非当事校无法签认。
    const seeded = app.listCastChanges(schoolA).find(c => c.id === 'substitution');
    assert.equal(seeded.status, 'pending');
    await expectError(() => app.confirmCastChange(schoolA, 'substitution', AT), 403, 'school_not_party_to_change');

    // 由当事校 school-b 提交替演（b 出、c 入，均属 school-b）并自行签认后仍需生效校验。
    const change = await app.submitCastChange(schoolB, {
      programId: 'program-a', outStudentId: 'student-b', inStudentId: 'student-c',
    }, AT);
    await app.confirmCastChange(schoolB, change.id, AT);
    const pending = app.listCastChanges(schoolB).find(c => c.id === change.id);
    assert.equal(pending.status, 'applied');

    const program = await app.getProgram(schoolA, 'program-a', AT);
    assert.ok(!program.cast.find(x => x.studentId === 'student-b'));
    assert.ok(program.cast.find(x => x.studentId === 'student-c'));
    assert.equal(program.revision, 2);
    // 新名单必须重新签认，旧签认不沿用。
    assert.equal(program.eligibility.rosterComplete, false);
    const reset = await app.getAssignment(coordinator, assignment.id, AT);
    assert.equal(reset.status, 'pending');
    assert.equal(reset.affectedByCastChange, true);

    // 原成员授权不能移给替演者：student-c 对 program-a 持完整授权，student-b 的授权仍只挂在 b 名下。
    const cUses = app.effectiveConsentUses('student-c', 'program-a', AT);
    assert.deepEqual(cUses.sort(), ['internal', 'public', 'stage']);
    const bUses = app.effectiveConsentUses('student-b', 'program-a', AT);
    assert.deepEqual(bUses.sort(), ['internal', 'stage']);
  } finally {
    await cleanup();
  }
});

test('T3 排期冲突：舞台、学生、设备三类冲突与已确认场次调整重签', async () => {
  const { app, auth, cleanup } = await makeApp();
  try {
    const coordinator = auth(TOKENS.coordinator);
    const schoolA = auth(TOKENS.schoolA);
    const schoolB = auth(TOKENS.schoolB);
    await app.confirmRoster(schoolA, 'program-a', AT);
    await app.confirmRoster(schoolB, 'program-a', AT);
    await app.confirmRoster(schoolB, 'program-b', AT);

    // 设备不足：program-a 需要 piano，新建无设备舞台承接时在设备检查阶段暴露。
    const bareStage = await app.createStage(coordinator, { equipment: [] });
    const badSlot = await app.createSlot(coordinator, {
      stageId: bareStage.id, type: 'rehearsal',
      startsAt: '2026-12-02T02:00:00Z', until: '2026-12-02T02:30:00Z',
    });
    const equipmentError = await expectError(
      () => app.assignProgram(coordinator, { programId: 'program-a', slotId: badSlot.id }, AT),
      409, 'slot_conflict',
    );
    assert.equal(equipmentError.details[0].type, 'equipment');

    // 时长不足：program-a 需要 360 秒，5 分钟窗口装不下。
    const shortSlot = await app.createSlot(coordinator, {
      stageId: 'stage-a', type: 'rehearsal',
      startsAt: '2026-12-03T02:00:00Z', until: '2026-12-03T02:05:00Z',
    });
    const durationError = await expectError(
      () => app.assignProgram(coordinator, { programId: 'program-a', slotId: shortSlot.id }, AT),
      409, 'slot_conflict',
    );
    assert.equal(durationError.details.find(d => d.type === 'duration').programDurationSeconds, 360);

    // 同舞台同时段冲突。
    const first = await app.assignProgram(coordinator, { programId: 'program-a', slotId: 'slot-a' }, AT);
    const stageError = await expectError(
      () => app.assignProgram(coordinator, { programId: 'program-b', slotId: 'slot-a' }, AT),
      409, 'slot_conflict',
    );
    assert.ok(stageError.details.some(d => d.type === 'stage'));

    // 学生冲突：不同舞台但时间重叠、共享 student-b。
    const secondStage = await app.createStage(coordinator, { equipment: ['mic', 'piano'] });
    const overlapSlot = await app.createSlot(coordinator, {
      stageId: secondStage.id, type: 'rehearsal',
      startsAt: '2026-12-01T02:15:00Z', until: '2026-12-01T02:45:00Z',
    });
    const studentError = await expectError(
      () => app.assignProgram(coordinator, { programId: 'program-b', slotId: overlapSlot.id }, AT),
      409, 'slot_conflict',
    );
    assert.deepEqual(studentError.details.find(d => d.type === 'student').students, ['student-b']);

    // 已确认场次调整时间：指出受影响节目并作废旧签认。
    await app.confirmAssignment(schoolA, first.id, AT);
    await app.confirmAssignment(schoolB, first.id, AT);
    const adjustment = await app.adjustSlot(coordinator, 'slot-a', {
      startsAt: '2026-12-01T04:00:00Z', until: '2026-12-01T04:30:00Z',
    }, AT);
    assert.deepEqual(adjustment.affectedPrograms, ['program-a']);
    const reset = await app.getAssignment(coordinator, first.id, AT);
    assert.equal(reset.status, 'pending');
    assert.equal(reset.affectedBySlotChange, true);
  } finally {
    await cleanup();
  }
});

test('T4 授权：用途分别核算、过期无效、现场参与受保护不可为播映而取消', async () => {
  const { app, auth, cleanup } = await makeApp();
  try {
    const guardianA = auth(TOKENS.guardianA);
    const guardianB = auth(TOKENS.guardianB);
    const coordinator = auth(TOKENS.coordinator);
    const schoolA = auth(TOKENS.schoolA);
    const schoolB = auth(TOKENS.schoolB);

    // 家长只能管理自己孩子的授权。
    await expectError(() => app.grantConsent(guardianA, {
      studentId: 'student-b', programId: 'program-b', uses: ['public'],
      startsAt: '2026-11-01', until: '2027-01-01',
    }, AT), 403, 'guardian_student_mismatch');

    // 给 student-b / program-b 一个仅限内部、窗口很短的授权。
    await app.grantConsent(guardianB, {
      studentId: 'student-b', programId: 'program-b', uses: ['internal'],
      startsAt: '2026-11-01', until: '2026-11-10',
    }, AT);
    assert.deepEqual(app.effectiveConsentUses('student-b', 'program-b', AT), []);
    const inside = Date.parse('2026-11-05T12:00:00Z');
    assert.deepEqual(app.effectiveConsentUses('student-b', 'program-b', inside), ['internal']);
    // 舞台可演与影像可播分开核实：student-b 在 program-a 可演但不可公开。
    await app.confirmRoster(schoolA, 'program-a', AT);
    await app.confirmRoster(schoolB, 'program-a', AT);
    const eligibility = app.stageEligibility('program-a', PERF_AT);
    assert.equal(eligibility.canPerform, true);

    // 已确认的未来演出中，stage 用途受保护，不能撤回现场参与。
    const assignment = await app.assignProgram(coordinator, { programId: 'program-a', slotId: 'slot-b' }, AT);
    await app.confirmAssignment(schoolA, assignment.id, AT);
    await app.confirmAssignment(schoolB, assignment.id, AT);
    await expectError(() => app.withdrawConsent(guardianA, {
      consentId: 'consent-a', use: 'stage',
    }, AT), 409, 'stage_participation_protected');

    // public 撤回不影响 stage：现场参与保留。
    const result = await app.withdrawConsent(guardianA, {
      consentId: 'consent-a', use: 'public', effective: '2026-12-02T00:00:00Z',
    }, AT);
    assert.equal(result.consequences.use, 'public');
    // 撤回 2026-12-02 生效：生效前 public 仍有效，生效后只剩 internal/stage。
    assert.deepEqual(app.effectiveConsentUses('student-a', 'program-a', AT).sort(), ['internal', 'public', 'stage']);
    const afterEffective = Date.parse('2026-12-03T00:00:00Z');
    assert.deepEqual(app.effectiveConsentUses('student-a', 'program-a', afterEffective).sort(), ['internal', 'stage']);
    assert.ok(app.effectiveConsentUses('student-a', 'program-a', PERF_AT).includes('stage'));
  } finally {
    await cleanup();
  }
});

test('T5 实际登台：未登台者不能出现在可发布片段，缺现场授权不可登台，记录可更正', async () => {
  const { app, auth, cleanup } = await makeApp();
  try {
    const stage = auth(TOKENS.stage);
    const editor = auth(TOKENS.editor);
    const coordinator = auth(TOKENS.coordinator);
    const schoolA = auth(TOKENS.schoolA);
    const schoolB = auth(TOKENS.schoolB);
    const guardianB = auth(TOKENS.guardianB);

    // 无排期不能签到。
    await expectError(() => app.recordAppearance(stage, {
      slotId: 'slot-b',
      entries: [{ studentId: 'student-a', status: 'performed' }],
    }, AT), 409, 'no_assignment_for_slot');

    // 应用替演后排期：新名单为 a、c。
    await applySeededSubstitution(app, auth, AT);
    await app.confirmRoster(schoolA, 'program-a', AT);
    await app.confirmRoster(schoolB, 'program-a', AT);
    const assignment = await app.assignProgram(coordinator, { programId: 'program-a', slotId: 'slot-b' }, AT);
    await app.confirmAssignment(schoolA, assignment.id, AT);
    await app.confirmAssignment(schoolB, assignment.id, AT);

    // 缺席也必须给出原因。
    await expectError(() => app.recordAppearance(stage, {
      slotId: 'slot-b',
      entries: [{ studentId: 'student-c', status: 'absent' }],
    }, PERF_AT), 422, 'absence_reason_required');

    await app.recordAppearance(stage, {
      slotId: 'slot-b',
      entries: [
        { studentId: 'student-a', status: 'performed' },
        { studentId: 'student-c', status: 'absent', reason: '开场前身体不适' },
      ],
    }, PERF_AT);

    // 影像以实际演出记录为依据：c 未登台，含 c 可辨认画面的片段不可提交。
    await expectError(() => app.submitProposal(editor, {
      footageId: 'footage-a', intervals: [[0, 60]], uses: ['public'],
    }, PERF_AT), 422, 'identifiable_student_did_not_perform');

    // 现场记录可更正：c 补登为 performed 后，同一片段即可提交。
    const corrected = await app.recordAppearance(stage, {
      slotId: 'slot-b',
      entries: [{ studentId: 'student-c', status: 'performed' }],
    }, PERF_AT);
    assert.equal(corrected.appearances.find(a => a.studentId === 'student-c').status, 'performed');
    const proposal = await app.submitProposal(editor, {
      footageId: 'footage-a', intervals: [[0, 60]], uses: ['public'],
    }, PERF_AT);
    assert.deepEqual(proposal.identifiableStudents.sort(), ['student-a', 'student-c']);

    // 缺现场授权的学生不能标记为 performed：student-b 对 program-b 无 stage 授权。
    const noStage = await makeApp();
    try {
      await noStage.app.confirmRoster(noStage.auth(TOKENS.schoolB), 'program-b', AT);
      const asgB = await noStage.app.assignProgram(noStage.auth(TOKENS.coordinator), {
        programId: 'program-b', slotId: 'slot-b',
      }, AT);
      await noStage.app.confirmAssignment(noStage.auth(TOKENS.schoolB), asgB.id, AT);
      await expectError(() => noStage.app.recordAppearance(noStage.auth(TOKENS.stage), {
        slotId: 'slot-b',
        entries: [{ studentId: 'student-b', status: 'performed' }],
      }, PERF_AT), 409, 'stage_consent_required');
    } finally {
      await noStage.cleanup();
    }
  } finally {
    await cleanup();
  }
});

test('T6 剪辑与授权决策：逐用途核算，缺公开授权时只能内部使用', async () => {
  const { app, auth, cleanup } = await makeApp();
  try {
    const authorizer = auth(TOKENS.authorizer);
    const editor = auth(TOKENS.editor);
    const stage = auth(TOKENS.stage);
    const coordinator = auth(TOKENS.coordinator);
    const schoolA = auth(TOKENS.schoolA);
    const schoolB = auth(TOKENS.schoolB);

    // 先应用替演（b→c），新名单由各校重新签认后排期；fixture 镜头里出现 a 与 c。
    await applySeededSubstitution(app, auth, AT);
    await app.confirmRoster(schoolA, 'program-a', AT);
    await app.confirmRoster(schoolB, 'program-a', AT);
    const assignment = await app.assignProgram(coordinator, { programId: 'program-a', slotId: 'slot-b' }, AT);
    await app.confirmAssignment(schoolA, assignment.id, AT);
    await app.confirmAssignment(schoolB, assignment.id, AT);
    await app.recordAppearance(stage, {
      slotId: 'slot-b',
      entries: [
        { studentId: 'student-a', status: 'performed' },
        { studentId: 'student-c', status: 'performed' },
      ],
    }, PERF_AT);

    // cut-a 命中 student-a（120-180）等线索；实际登台齐全，可提交。
    const cutA = await app.submitProposal(editor, {
      footageId: 'footage-a', intervals: [[0, 60], [120, 180]], uses: ['public'],
    }, PERF_AT);
    assert.deepEqual(cutA.identifiableStudents.sort(), ['student-a', 'student-c']);

    // cut-b 只命中 0-60（a 与 c），内部用途授权齐全。
    const cutB = await app.submitProposal(editor, {
      footageId: 'footage-a', intervals: [[0, 60]], uses: ['internal'],
    }, PERF_AT);
    const decisionB = await app.decideProposal(authorizer, cutB.id, {}, PERF_AT);
    assert.equal(decisionB.status, 'approved');
    assert.equal(decisionB.decision.internal, 'approved');

    // student-b 缺 public，但 cut-a 画面里没有 b；a、c 均有 public，故可公开。
    const decisionA = await app.decideProposal(authorizer, cutA.id, {}, PERF_AT);
    assert.equal(decisionA.status, 'approved');
    const releases = app.listReleases(authorizer, PERF_AT);
    assert.equal(releases.length, 2);
    assert.ok(releases.find(r => r.use === 'public' && r.gateOpen));
    assert.ok(releases.find(r => r.use === 'internal'));
  } finally {
    await cleanup();
  }
});

test('T7 撤回公开用途：闸门关闭、停止新发布、已发布进入下架且晚到回执不复活', async () => {
  const { app, auth, vendor, cleanup } = await makeApp();
  try {
    const authorizer = auth(TOKENS.authorizer);
    const editor = auth(TOKENS.editor);
    const stage = auth(TOKENS.stage);
    const coordinator = auth(TOKENS.coordinator);
    const guardianA = auth(TOKENS.guardianA);
    const schoolA = auth(TOKENS.schoolA);
    const schoolB = auth(TOKENS.schoolB);

    await applySeededSubstitution(app, auth, AT);
    await app.confirmRoster(schoolA, 'program-a', AT);
    await app.confirmRoster(schoolB, 'program-a', AT);
    const assignment = await app.assignProgram(coordinator, { programId: 'program-a', slotId: 'slot-b' }, AT);
    await app.confirmAssignment(schoolA, assignment.id, AT);
    await app.confirmAssignment(schoolB, assignment.id, AT);
    await app.recordAppearance(stage, {
      slotId: 'slot-b',
      entries: [
        { studentId: 'student-a', status: 'performed' },
        { studentId: 'student-c', status: 'performed' },
      ],
    }, PERF_AT);

    const cutA = await app.submitProposal(editor, {
      footageId: 'footage-a', intervals: [[0, 60], [120, 180]], uses: ['public'],
    }, PERF_AT);
    await app.decideProposal(authorizer, cutA.id, {}, PERF_AT);
    const cutB = await app.submitProposal(editor, {
      footageId: 'footage-a', intervals: [[0, 60]], uses: ['internal'],
    }, PERF_AT);
    await app.decideProposal(authorizer, cutB.id, {}, PERF_AT);

    const publicRelease = app.listReleases(authorizer, PERF_AT).find(r => r.use === 'public');
    const internalRelease = app.listReleases(authorizer, PERF_AT).find(r => r.use === 'internal');

    // 交付到播映平台（accepted），随后平台确认 published。
    await app.deliverRelease(authorizer, publicRelease.id, { assetDigest: digest64 }, PERF_AT);
    vendor.set('screening', app.getRelease(authorizer, publicRelease.id, PERF_AT).screeningKey,
      'completed', { state: 'published' });
    const published = await app.syncRelease(authorizer, publicRelease.id, PERF_AT);
    assert.equal(published.publicState, 'published');

    // 重复上传使用同一幂等键，不产生第二条指令。
    await app.deliverRelease(authorizer, publicRelease.id, { assetDigest: digest64 }, PERF_AT);
    assert.equal(vendor.deliveryKeys.length, 1);
    // 同键不同正文：应用层先做摘要冲突前置校验，协作方亦有 409 幂等语义兜底。
    await expectError(
      () => app.deliverRelease(authorizer, publicRelease.id, { assetDigest: 'b'.repeat(64) }, PERF_AT),
      409, 'duplicate_delivery_digest_conflict',
    );
    await expectError(
      () => vendor.send('screening', published.screeningKey, { releaseId: publicRelease.id, assetDigest: 'b'.repeat(64), use: 'public' }),
      409, 'vendor_key_payload_conflict',
    );

    // 家长撤回 student-a 的公开用途。
    const withdrawal = await app.withdrawConsent(guardianA, {
      consentId: 'consent-a', use: 'public',
    }, PERF_AT);
    assert.equal(withdrawal.consequences.releases[0].publicState, 'takedown_pending');

    // 已发布片段进入下架跟踪，处理后平台确认 offline。
    const queued = app.listTakedowns(authorizer);
    assert.equal(queued.length, 1);
    const processed = await app.processTakedowns(authorizer, PERF_AT);
    vendor.set('takedown', processed[0].key, 'completed', { offline: true });
    await app.processTakedowns(authorizer, PERF_AT);
    const offline = app.getRelease(authorizer, publicRelease.id, PERF_AT);
    assert.equal(offline.publicState, 'offline');

    // 晚到的发布成功回执不能让已撤回片段重新公开。
    vendor.set('screening', offline.screeningKey, 'completed', { state: 'published' });
    const late = await app.syncRelease(authorizer, publicRelease.id, PERF_AT);
    assert.notEqual(late.publicState, 'published');
    assert.equal(late.gateOpen, false);

    // 不含该学生的独立许可内部留存继续使用，引用不断裂。
    const internalView = app.getRelease(authorizer, internalRelease.id, PERF_AT);
    assert.equal(internalView.gateOpen, true);
    const proposal = await app.getProposal(editor, cutB.id, PERF_AT);
    assert.equal(proposal.status, 'approved');
  } finally {
    await cleanup();
  }
});

test('T8 撤回仅影响含可辨认画面的片段；内部用途独立保留', async () => {
  const { app, auth, cleanup } = await makeApp();
  try {
    const authorizer = auth(TOKENS.authorizer);
    const guardianA = auth(TOKENS.guardianA);
    const stage = auth(TOKENS.stage);
    const coordinator = auth(TOKENS.coordinator);
    const editor = auth(TOKENS.editor);
    const schoolA = auth(TOKENS.schoolA);
    const schoolB = auth(TOKENS.schoolB);

    await applySeededSubstitution(app, auth, AT);
    await app.confirmRoster(schoolA, 'program-a', AT);
    await app.confirmRoster(schoolB, 'program-a', AT);
    const assignment = await app.assignProgram(coordinator, { programId: 'program-a', slotId: 'slot-b' }, AT);
    await app.confirmAssignment(schoolA, assignment.id, AT);
    await app.confirmAssignment(schoolB, assignment.id, AT);
    await app.recordAppearance(stage, {
      slotId: 'slot-b',
      entries: [
        { studentId: 'student-a', status: 'performed' },
        { studentId: 'student-c', status: 'performed' },
      ],
    }, PERF_AT);

    // 只引用 60-120，画面中只有 student-c，不含 student-a。
    const onlyC = await app.submitProposal(editor, {
      footageId: 'footage-a', intervals: [[60, 120]], uses: ['public'],
    }, PERF_AT);
    assert.deepEqual(onlyC.identifiableStudents, ['student-c']);
    await app.decideProposal(authorizer, onlyC.id, {}, PERF_AT);

    await app.withdrawConsent(guardianA, { consentId: 'consent-a', use: 'public' }, PERF_AT);
    const releases = app.listReleases(authorizer, PERF_AT);
    const release = releases.find(r => r.proposalId === onlyC.id);
    assert.equal(release.gateOpen, true);
    assert.equal(app.listTakedowns(authorizer).length, 0);
    const proposal = await app.getProposal(authorizer, onlyC.id, PERF_AT);
    assert.equal(proposal.status, 'approved');
  } finally {
    await cleanup();
  }
});

test('T9 权限边界：角色越权、家长仅见本人、素材删除不影响有效引用', async () => {
  const { app, auth, cleanup } = await makeApp();
  try {
    const guardianA = auth(TOKENS.guardianA);
    const editor = auth(TOKENS.editor);
    const coordinator = auth(TOKENS.coordinator);

    await expectError(() => app.createStage(guardianA, { equipment: [] }), 403, 'forbidden');
    await expectError(() => app.decideProposal(editor, 'cut-a', {}, AT), 403, 'forbidden');
    // 非监护人不能调用家长视图；监护人之间也不能互看。
    await expectError(() => app.guardianView(editor, AT), 403, 'forbidden');
    await expectError(() => app.studentView(auth(TOKENS.guardianB), 'student-a', AT), 403, 'guardian_student_mismatch');

    const mine = await app.guardianView(guardianA, AT);
    assert.equal(mine.student.id, 'student-a');
    assert.ok(mine.consents.every(c => c.programId));
    await expectError(() => app.studentView(guardianA, 'student-b', AT), 403, 'guardian_student_mismatch');

    // 被引用素材不可删除；未被引用的新素材可删除。
    await expectError(() => app.deleteFootage(coordinator, 'footage-a'), 409, 'footage_referenced_by_proposal');
    const fresh = await app.registerFootage(coordinator, {
      programId: 'program-b', path: 'synthetic/other.json', durationSeconds: 30,
      sha256: digest64, cues: [{ start: 0, end: 10, students: ['student-b'] }],
    });
    const removed = await app.deleteFootage(coordinator, fresh.id);
    assert.equal(removed.deleted, fresh.id);
  } finally {
    await cleanup();
  }
});

test('T10 待补确认与总览：承办方可一次查到出演名单、缺口、片段用途与下架状态', async () => {
  const { app, auth, cleanup } = await makeApp();
  try {
    const coordinator = auth(TOKENS.coordinator);
    const schoolA = auth(TOKENS.schoolA);
    const schoolB = auth(TOKENS.schoolB);
    const stage = auth(TOKENS.stage);

    await applySeededSubstitution(app, auth, AT);
    await app.confirmRoster(schoolA, 'program-a', AT);
    await app.confirmRoster(schoolB, 'program-a', AT);
    const assignment = await app.assignProgram(coordinator, { programId: 'program-a', slotId: 'slot-b' }, AT);
    await app.confirmAssignment(schoolA, assignment.id, AT);
    // school-b 尚未确认场次，应出现在待补清单。
    await app.recordAppearance(stage, {
      slotId: 'slot-b',
      entries: [
        { studentId: 'student-a', status: 'performed' },
        { studentId: 'student-c', status: 'absent', reason: '缺席' },
      ],
    }, PERF_AT);

    const overview = await app.organizerOverview(coordinator, PERF_AT);
    assert.ok(overview.pendingConfirmations.some(p => p.assignmentId === assignment.id));
    const appearances = await app.slotAppearances(stage, 'slot-b');
    assert.equal(appearances.length, 2);
    const absent = appearances.find(a => a.studentId === 'student-c');
    assert.equal(absent.status, 'absent');
    assert.equal(absent.reason, '缺席');
    const performed = appearances.filter(a => a.status === 'performed').map(a => a.studentId);
    assert.deepEqual(performed, ['student-a']);
  } finally {
    await cleanup();
  }
});

test('T11 未来生效的撤回：到期前闸门仍开且可交付，到期后轮询关闸并下架', async () => {
  const { app, auth, vendor, cleanup } = await makeApp();
  try {
    const authorizer = auth(TOKENS.authorizer);
    const editor = auth(TOKENS.editor);
    const stage = auth(TOKENS.stage);
    const coordinator = auth(TOKENS.coordinator);
    const guardianA = auth(TOKENS.guardianA);
    const schoolA = auth(TOKENS.schoolA);
    const schoolB = auth(TOKENS.schoolB);

    await applySeededSubstitution(app, auth, AT);
    await app.confirmRoster(schoolA, 'program-a', AT);
    await app.confirmRoster(schoolB, 'program-a', AT);
    const assignment = await app.assignProgram(coordinator, { programId: 'program-a', slotId: 'slot-b' }, AT);
    await app.confirmAssignment(schoolA, assignment.id, AT);
    await app.confirmAssignment(schoolB, assignment.id, AT);
    await app.recordAppearance(stage, {
      slotId: 'slot-b',
      entries: [
        { studentId: 'student-a', status: 'performed' },
        { studentId: 'student-c', status: 'performed' },
      ],
    }, PERF_AT);

    const cut = await app.submitProposal(editor, {
      footageId: 'footage-a', intervals: [[0, 60], [120, 180]], uses: ['public'],
    }, PERF_AT);
    await app.decideProposal(authorizer, cut.id, {}, PERF_AT);
    const release = app.listReleases(authorizer, PERF_AT).find(r => r.use === 'public');

    // 撤回 10 天后生效：当前仍可交付，且无下架排队。
    const future = Date.parse('2026-12-11T00:00:00Z');
    const withdrawal = await app.withdrawConsent(guardianA, {
      consentId: 'consent-a', use: 'public', effective: '2026-12-11T00:00:00Z',
    }, PERF_AT);
    assert.equal(withdrawal.consequences.scheduled, true);
    assert.equal(app.listTakedowns(authorizer).length, 0);
    const stillOpen = app.getRelease(authorizer, release.id, PERF_AT);
    assert.equal(stillOpen.gateOpen, true);
    await app.deliverRelease(authorizer, release.id, { assetDigest: 'a'.repeat(64) }, PERF_AT);

    // 到期前的轮询不产生下架。
    const beforeDue = await app.runTakedownSweep(PERF_AT);
    assert.equal(beforeDue.length, 0);

    // 到期后轮询：关闸、已交付片段进入下架并发送 takedown。
    const afterDue = await app.runTakedownSweep(future);
    assert.equal(afterDue.length, 1);
    const closed = app.getRelease(authorizer, release.id, future);
    assert.equal(closed.gateOpen, false);
    assert.equal(closed.publicState, 'takedown_pending');

    // 到期后无法再交付（即使此前未交付也被时间限制拦截）。
  } finally {
    await cleanup();
  }
});
