import { readFile } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  USES, consentActive, overlaps, validInterval, mergeIntervals,
  studentsInIntervals, startMs, endMs, iso, requireString, requireArray, requireUses,
} from './util.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, '..');

export class AppError extends Error {
  constructor(status, code, details = undefined) {
    super(code);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}
const fail = (status, code, details) => { throw new AppError(status, code, details); };
const roles = (...allowed) => actor => {
  if (!allowed.includes(actor.role)) throw new AppError(403, 'forbidden');
};

export async function loadActors() {
  const rows = JSON.parse(await readFile(resolve(root, 'fixtures/actors.json'), 'utf8'));
  return new Map(rows.map(row => [row.token, row]));
}

// 权限来自已验证身份（token → actors.json），请求不能自行声明角色。
export function authenticate(actors, token) {
  const actor = actors.get(token);
  if (!actor) throw new AppError(401, 'unauthenticated');
  return actor;
}

// ---------- 基础查找 ----------
export const findStudent = (s, id) => s.students.find(x => x.id === id);
export const findProgram = (s, id) => s.programs.find(x => x.id === id);
export const findSlot = (s, id) => s.slots.find(x => x.id === id);
export const findStage = (s, id) => s.stages.find(x => x.id === id);
export const findFootage = (s, id) => s.footage.find(x => x.id === id);
export const findProposal = (s, id) => s.proposals.find(x => x.id === id);
export const findConsent = (s, id) => s.consents.find(x => x.id === id);
export const findAssignment = (s, id) => s.assignments.find(x => x.id === id);
const schoolOfStudent = (s, studentId) => findStudent(s, studentId)?.schoolId;

// 某学生对某节目在某时刻仍有效的用途集合：授权有效且该用途未被撤回。
export function effectiveConsentUses(s, studentId, programId, atMs) {
  const uses = new Set();
  for (const consent of s.consents) {
    if (consent.studentId !== studentId || consent.programId !== programId) continue;
    if (consent.status !== 'active' || !consentActive(consent, atMs)) continue;
    for (const use of consent.uses) {
      const withdrawn = consent.withdrawals.some(w => w.use === use && startMs(w.effective) <= atMs);
      if (!withdrawn) uses.add(use);
    }
  }
  return [...uses];
}

export function hasConsentUse(s, studentId, programId, use, atMs) {
  return effectiveConsentUses(s, studentId, programId, atMs).includes(use);
}

// 现场可演：名单齐备且每名登台成员在演出时刻持有有效 stage 授权。
export function stageEligibility(s, program, atMs) {
  const missingConsent = program.cast
    .filter(id => !hasConsentUse(s, id, program.id, 'stage', atMs))
    .map(id => ({ studentId: id, schoolId: schoolOfStudent(s, id) }));
  const confirmedSchools = new Set(Object.keys(program.rosterConfirmed));
  const missingSchools = [...new Set(program.cast.map(id => schoolOfStudent(s, id)))]
    .filter(schoolId => !confirmedSchools.has(schoolId));
  return {
    rosterComplete: missingSchools.length === 0,
    missingSchools,
    stageConsentComplete: missingConsent.length === 0,
    missingStageConsent: missingConsent,
    canPerform: missingSchools.length === 0 && missingConsent.length === 0,
  };
}

// ---------- 视图序列化 ----------
export function programView(s, program, atMs) {
  const cast = program.cast.map(id => {
    const student = findStudent(s, id);
    return {
      studentId: id,
      name: student?.name ?? null,
      schoolId: student?.schoolId ?? null,
      confirmedBySchool: Boolean(program.rosterConfirmed[student?.schoolId]),
    };
  });
  return {
    id: program.id,
    name: program.name,
    revision: program.revision,
    durationSeconds: program.durationSeconds,
    equipment: program.equipment,
    cast,
    rosterConfirmed: Object.entries(program.rosterConfirmed).map(([schoolId, v]) => ({
      schoolId, actorId: v.actorId, at: v.at,
    })),
    eligibility: stageEligibility(s, program, atMs),
  };
}

export function assignmentView(s, assignment, atMs) {
  const program = findProgram(s, assignment.programId);
  const slot = findSlot(s, assignment.slotId);
  const stage = slot && findStage(s, slot.stageId);
  const schools = [...new Set(program.cast.map(id => schoolOfStudent(s, id)))];
  return {
    id: assignment.id,
    programId: assignment.programId,
    slotId: assignment.slotId,
    slot: slot && { startsAt: slot.startsAt, until: slot.until, type: slot.type, stageId: slot.stageId, stageEquipment: stage.equipment },
    status: assignment.status,
    affectedBySlotChange: assignment.affectedBySlotChange ?? false,
    affectedByCastChange: assignment.affectedByCastChange ?? false,
    confirmations: schools.map(schoolId => ({
      schoolId,
      confirmed: Boolean(assignment.schoolConfirmations?.[schoolId]),
      at: assignment.schoolConfirmations?.[schoolId]?.at ?? null,
    })),
    eligibility: stageEligibility(s, program, atMs),
  };
}

// ---------- 应用工厂 ----------
export function createApp(store, { vendor = null, clock = () => Date.now() } = {}) {
  const requireRole = (...allowed) => actor => roles(...allowed)(actor);

  // ===== 学校与节目报送 =====
  function createProgram(actor, body, atMs) {
    requireRole('school')(actor);
    const name = requireString(body.name, 'name');
    const durationSeconds = Number(body.durationSeconds);
    if (!Number.isInteger(durationSeconds) || durationSeconds <= 0) fail(422, 'invalid_duration');
    const equipment = requireArray(body.equipment, 'equipment');
    if (equipment.some(e => typeof e !== 'string' || !e)) fail(422, 'invalid_equipment');
    const castIds = requireArray(body.cast, 'cast');
    if (castIds.length === 0) fail(422, 'cast_empty');
    return store.mutate(s => {
      for (const id of castIds) {
        const student = findStudent(s, id);
        if (!student) fail(422, 'unknown_student', { studentId: id });
      }
      if (new Set(castIds).size !== castIds.length) fail(422, 'duplicate_student');
      const id = store.nextId('program');
      const program = {
        id, name, revision: 1, durationSeconds, equipment: [...equipment],
        cast: [...castIds], rosterConfirmed: {},
      };
      s.programs.push(program);
      return programView(s, program, atMs);
    });
  }

  function listPrograms(actor, atMs) {
    const s = store.read();
    return s.programs.map(p => programView(s, p, atMs));
  }

  function listSchools(actor) {
    const s = store.read();
    return s.schools.map(school => ({
      id: school.id,
      name: school.name,
      students: s.students.filter(st => st.schoolId === school.id).map(st => ({ id: st.id, name: st.name })),
    }));
  }

  function getProgram(actor, programId, atMs) {
    const s = store.read();
    const program = findProgram(s, programId) ?? fail(404, 'program_not_found');
    return programView(s, program, atMs);
  }

  // 老师只能代表本校确认本校成员；联合节目需各校各自签认。
  function confirmRoster(actor, programId, atMs) {
    requireRole('school')(actor);
    return store.mutate(s => {
      const program = findProgram(s, programId) ?? fail(404, 'program_not_found');
      const schoolId = actor.subjectId;
      const own = program.cast.filter(id => schoolOfStudent(s, id) === schoolId);
      if (own.length === 0) fail(403, 'school_has_no_members');
      program.rosterConfirmed[schoolId] = { actorId: actor.id, at: iso(atMs) };
      return programView(s, program, atMs);
    });
  }

  // ===== 替演 =====
  function submitCastChange(actor, body, atMs) {
    requireRole('school')(actor);
    const programId = requireString(body.programId, 'programId');
    const outStudentId = requireString(body.outStudentId, 'outStudentId');
    const inStudentId = requireString(body.inStudentId, 'inStudentId');
    return store.mutate(s => {
      const program = findProgram(s, programId) ?? fail(404, 'program_not_found');
      const outStudent = findStudent(s, outStudentId) ?? fail(422, 'unknown_student', { studentId: outStudentId });
      const inStudent = findStudent(s, inStudentId) ?? fail(422, 'unknown_student', { studentId: inStudentId });
      if (!program.cast.includes(outStudentId)) fail(422, 'out_student_not_in_cast');
      if (program.cast.includes(inStudentId)) fail(422, 'in_student_already_in_cast');
      // 报送学校必须与替演双方之一有业务关系，且不能替别的学校确认。
      if (actor.subjectId !== outStudent.schoolId && actor.subjectId !== inStudent.schoolId) {
        fail(403, 'school_not_party_to_change');
      }
      const id = store.nextId('cast-change');
      const change = {
        id, programId, outStudentId, inStudentId,
        revision: program.revision + 1,
        status: 'pending', confirmations: {}, createdAt: iso(atMs), appliedAt: null,
      };
      s.castChanges.push(change);
      return change;
    });
  }

  function confirmCastChange(actor, changeId, atMs) {
    requireRole('school')(actor);
    return store.mutate(s => {
      const change = s.castChanges.find(c => c.id === changeId) ?? fail(404, 'cast_change_not_found');
      if (change.status !== 'pending') fail(409, 'cast_change_not_pending', { status: change.status });
      const program = findProgram(s, change.programId);
      const outSchool = schoolOfStudent(s, change.outStudentId);
      const inSchool = schoolOfStudent(s, change.inStudentId);
      const schoolId = actor.subjectId;
      if (schoolId !== outSchool && schoolId !== inSchool) fail(403, 'school_not_party_to_change');
      change.confirmations[schoolId] = { actorId: actor.id, at: iso(atMs) };
      // 双方学校都签认后才生效；一所学校不能替另一所学校确认。
      if (change.confirmations[outSchool] && change.confirmations[inSchool]) {
        applyCastChange(s, change, atMs, store);
      }
      return { ...change };
    });
  }

  function listCastChanges(actor) {
    return store.read().castChanges.map(c => ({ ...c }));
  }

  function applyCastChange(s, change, atMs, storeRef) {
    const program = findProgram(s, change.programId);
    program.cast = program.cast.filter(id => id !== change.outStudentId);
    program.cast.push(change.inStudentId);
    program.revision = change.revision;
    // 新名单需要重新签认，旧签认不沿用到新版本。
    program.rosterConfirmed = {};
    change.status = 'applied';
    change.appliedAt = iso(atMs);
    // 已排期但尚未演出的场次回到待确认，不能只改名单而保留旧签认。
    for (const assignment of s.assignments) {
      if (assignment.programId !== program.id) continue;
      const slot = findSlot(s, assignment.slotId);
      if (endMs(slot.until) > atMs && assignment.status !== 'cancelled') {
        assignment.status = 'pending';
        assignment.schoolConfirmations = {};
        assignment.affectedByCastChange = true;
        assignment.affectedAt = iso(atMs);
      }
    }
  }

  // ===== 场地与场次 =====
  function createStage(actor, body) {
    requireRole('coordinator')(actor);
    const equipment = requireArray(body.equipment, 'equipment');
    if (equipment.some(e => typeof e !== 'string' || !e)) fail(422, 'invalid_equipment');
    return store.mutate(s => {
      const stage = { id: store.nextId('stage'), equipment: [...equipment] };
      s.stages.push(stage);
      return { ...stage };
    });
  }

  function createSlot(actor, body) {
    requireRole('coordinator')(actor);
    const stageId = requireString(body.stageId, 'stageId');
    const type = requireString(body.type, 'type');
    if (!['rehearsal', 'performance'].includes(type)) fail(422, 'invalid_slot_type');
    const startsAt = requireString(body.startsAt, 'startsAt');
    const until = requireString(body.until, 'until');
    const a = startMs(startsAt);
    const b = startMs(until);
    if (!(b > a)) fail(422, 'invalid_slot_window');
    return store.mutate(s => {
      findStage(s, stageId) ?? fail(422, 'unknown_stage', { stageId });
      const slot = { id: store.nextId('slot'), stageId, startsAt, until, type };
      s.slots.push(slot);
      return { ...slot };
    });
  }

  function listSlots(actor) {
    return store.read().slots.map(x => ({ ...x }));
  }

  function detectConflicts(s, candidate) {
    const slot = findSlot(s, candidate.slotId);
    const program = findProgram(s, candidate.programId);
    const stage = findStage(s, slot.stageId);
    const conflicts = [];
    const missingEquipment = program.equipment.filter(e => !stage.equipment.includes(e));
    if (missingEquipment.length) conflicts.push({ type: 'equipment', missingEquipment });
    // 节目时长必须能容纳在场次窗口内。
    const slotSeconds = (startMs(slot.until) - startMs(slot.startsAt)) / 1000;
    if (program.durationSeconds > slotSeconds) {
      conflicts.push({ type: 'duration', programDurationSeconds: program.durationSeconds, slotSeconds });
    }
    for (const other of s.assignments) {
      if (other.id === candidate.id || other.status === 'cancelled') continue;
      const otherSlot = findSlot(s, other.slotId);
      if (!overlaps(startMs(slot.startsAt), startMs(slot.until), startMs(otherSlot.startsAt), startMs(otherSlot.until))) continue;
      const otherProgram = findProgram(s, other.programId);
      // 同一舞台同一时段只能安排一个节目。
      if (otherSlot.stageId === slot.stageId) conflicts.push({ type: 'stage', assignmentId: other.id });
      // 学生不能同时出现在两个场次。
      const sharedStudents = program.cast.filter(id => otherProgram.cast.includes(id));
      if (sharedStudents.length) conflicts.push({ type: 'student', assignmentId: other.id, students: sharedStudents });
    }
    return conflicts;
  }

  function assignProgram(actor, body, atMs) {
    requireRole('coordinator')(actor);
    const programId = requireString(body.programId, 'programId');
    const slotId = requireString(body.slotId, 'slotId');
    return store.mutate(s => {
      findProgram(s, programId) ?? fail(422, 'unknown_program', { programId });
      findSlot(s, slotId) ?? fail(422, 'unknown_slot', { slotId });
      if (s.assignments.some(a => a.programId === programId && a.slotId === slotId && a.status !== 'cancelled')) {
        fail(409, 'assignment_exists');
      }
      const assignment = {
        id: store.nextId('assignment'), programId, slotId,
        status: 'pending', schoolConfirmations: {},
      };
      const conflicts = detectConflicts(s, assignment);
      if (conflicts.length) fail(409, 'slot_conflict', conflicts);
      s.assignments.push(assignment);
      return assignmentView(s, assignment, atMs);
    });
  }

  function listAssignments(actor, atMs) {
    return store.read().assignments.map(a => assignmentView(store.read(), a, atMs));
  }

  function getAssignment(actor, assignmentId, atMs) {
    const s = store.read();
    const assignment = findAssignment(s, assignmentId) ?? fail(404, 'assignment_not_found');
    return assignmentView(s, assignment, atMs);
  }

  // 学校对场次的签认；调整后旧签认失效需重新确认。
  function confirmAssignment(actor, assignmentId, atMs) {
    requireRole('school')(actor);
    return store.mutate(s => {
      const assignment = findAssignment(s, assignmentId) ?? fail(404, 'assignment_not_found');
      const program = findProgram(s, assignment.programId);
      const schoolId = actor.subjectId;
      if (!program.cast.some(id => schoolOfStudent(s, id) === schoolId)) fail(403, 'school_has_no_members');
      assignment.schoolConfirmations ??= {};
      assignment.schoolConfirmations[schoolId] = { actorId: actor.id, at: iso(atMs) };
      const schools = new Set(program.cast.map(id => schoolOfStudent(s, id)));
      if ([...schools].every(id => assignment.schoolConfirmations[id])) {
        assignment.status = 'confirmed';
        assignment.affectedBySlotChange = false;
        assignment.affectedByCastChange = false;
      }
      return assignmentView(s, assignment, atMs);
    });
  }

  // 已确认场次调整：指出受影响节目并使旧签认作废，必须重新取得确认。
  function adjustSlot(actor, slotId, body, atMs) {
    requireRole('coordinator')(actor);
    return store.mutate(s => {
      const slot = findSlot(s, slotId) ?? fail(404, 'slot_not_found');
      const next = { ...slot };
      if (body.startsAt !== undefined) next.startsAt = requireString(body.startsAt, 'startsAt');
      if (body.until !== undefined) next.until = requireString(body.until, 'until');
      if (body.stageId !== undefined) next.stageId = requireString(body.stageId, 'stageId');
      if (!(startMs(next.until) > startMs(next.startsAt))) fail(422, 'invalid_slot_window');
      findStage(s, next.stageId) ?? fail(422, 'unknown_stage', { stageId: next.stageId });
      const affected = [];
      for (const assignment of s.assignments) {
        if (assignment.slotId !== slotId || assignment.status === 'cancelled') continue;
        assignment.schoolConfirmations = {};
        assignment.status = 'pending';
        assignment.affectedBySlotChange = true;
        assignment.affectedAt = iso(atMs);
        affected.push(assignment.programId);
      }
      Object.assign(slot, next);
      // 换舞台后重新核对设备。
      const equipmentProblems = [];
      for (const programId of affected) {
        const program = findProgram(s, programId);
        const stage = findStage(s, slot.stageId);
        const missing = program.equipment.filter(e => !stage.equipment.includes(e));
        if (missing.length) equipmentProblems.push({ programId, missingEquipment: missing });
      }
      const conflicts = [];
      for (const assignment of s.assignments.filter(a => a.slotId === slotId && a.status !== 'cancelled')) {
        conflicts.push(...detectConflicts(s, assignment));
      }
      return {
        slot: { ...slot },
        affectedPrograms: [...new Set(affected)],
        equipmentProblems,
        conflicts,
        notice: '旧签认已作废，相关学校须重新确认',
      };
    });
  }

  // ===== 家长授权 =====
  function grantConsent(actor, body, atMs) {
    requireRole('guardian')(actor);
    const studentId = requireString(body.studentId, 'studentId');
    const programId = requireString(body.programId, 'programId');
    const uses = requireUses(body.uses);
    const startsAt = requireString(body.startsAt, 'startsAt');
    const until = requireString(body.until, 'until');
    if (!(endMs(until) > startMs(startsAt))) fail(422, 'invalid_consent_window');
    return store.mutate(s => {
      const student = findStudent(s, studentId) ?? fail(422, 'unknown_student', { studentId });
      if (actor.subjectId !== studentId) fail(403, 'guardian_student_mismatch');
      findProgram(s, programId) ?? fail(422, 'unknown_program', { programId });
      const consent = {
        id: store.nextId('consent'), studentId, programId, uses,
        startsAt, until, status: 'active', withdrawals: [], grantedAt: iso(atMs),
      };
      s.consents.push(consent);
      return { ...consent };
    });
  }

  function listConsents(actor) {
    const s = store.read();
    if (actor.role === 'guardian') {
      return s.consents.filter(c => c.studentId === actor.subjectId).map(c => ({ ...c }));
    }
    if (actor.role === 'authorizer' || actor.role === 'coordinator') return s.consents.map(c => ({ ...c }));
    fail(403, 'forbidden');
  }

  // 撤回某用途：舞台参与受保护，不能为取得播映许可而取消已允许的现场参与。
  function withdrawConsent(actor, body, atMs) {
    requireRole('guardian')(actor);
    const consentId = requireString(body.consentId, 'consentId');
    const use = requireString(body.use, 'use');
    if (!USES.includes(use)) fail(422, 'invalid_uses');
    const effective = body.effective ? requireString(body.effective, 'effective') : iso(atMs);
    const effectiveMs = startMs(effective);
    return store.mutate(s => {
      const consent = findConsent(s, consentId) ?? fail(404, 'consent_not_found');
      if (actor.subjectId !== consent.studentId) fail(403, 'guardian_student_mismatch');
      if (consent.status !== 'active' || !consent.uses.includes(use)) fail(409, 'consent_use_not_active');
      if (consent.withdrawals.some(w => w.use === use)) fail(409, 'use_already_withdrawn');
      if (use === 'stage') {
        // 已确认且在授权有效期内的未来演出：现场参与不得被撤回。
        const protectedPerformance = s.assignments.find(a => {
          if (a.status !== 'confirmed') return false;
          const program = findProgram(s, a.programId);
          if (program.id !== consent.programId || !program.cast.includes(consent.studentId)) return false;
          const slot = findSlot(s, a.slotId);
          return slot.type === 'performance'
            && startMs(slot.startsAt) >= atMs
            && consentActive(consent, startMs(slot.startsAt));
        });
        if (protectedPerformance) {
          fail(409, 'stage_participation_protected', { assignmentId: protectedPerformance.id });
        }
      }
      const withdrawal = { use, effective, requestedAt: iso(atMs), actorId: actor.id };
      consent.withdrawals.push(withdrawal);
      const consequences = applyWithdrawalConsequences(s, consent, use, effectiveMs, atMs, store);
      return { consent: { ...consent }, consequences };
    });
  }

  // 撤回的业务后果：到达生效时刻后闸门关闭、公开片段停止新发布、已发布进入下架跟踪。
  // 生效时刻在未来时只登记计划撤回，闸门在当前时刻仍开，由轮询/查询在到期时执行。
  function applyWithdrawalConsequences(s, consent, use, effectiveMs, atMs, storeRef) {
    const affectedReleases = [];
    if (use !== 'public') {
      return { use, effectiveAt: iso(effectiveMs), releases: affectedReleases, internalUntouched: use === 'internal' };
    }
    const effectiveIso = iso(effectiveMs);
    if (effectiveMs > atMs) {
      // 计划撤回：登记后等待到期，当前不阻断仍在授权窗口内的用途。
      for (const release of s.releases) {
        if (release.use !== 'public' || !release.studentIds.includes(consent.studentId)) continue;
        release.pendingGateClose = { studentId: consent.studentId, use, effective: effectiveIso };
      }
      return { use, effectiveAt: effectiveIso, scheduled: true, releases: affectedReleases };
    }
    closePublicGate(s, consent.studentId, use, effectiveIso, atMs, storeRef, affectedReleases);
    return { use, effectiveAt: effectiveIso, scheduled: false, releases: affectedReleases };
  }

  function closePublicGate(s, studentId, use, effectiveIso, atMs, storeRef, affectedReleases = []) {
    for (const proposal of s.proposals) {
      const footage = findFootage(s, proposal.footageId);
      const identifiable = studentsInIntervals(footage.cues, proposal.intervals);
      if (!identifiable.includes(studentId)) continue;
      // 只关闭被撤回用途；其他用途（如内部留存）有独立许可，不受影响。
      if (proposal.status === 'approved' && proposal.uses.includes(use)) {
        proposal.closedUses ??= [];
        if (!proposal.closedUses.includes(use)) proposal.closedUses.push(use);
        if (proposal.closedUses.length >= proposal.uses.length) proposal.status = 'gate_closed';
        proposal.gateClosedAt = iso(atMs);
        proposal.gateReason = { studentId, use, effective: effectiveIso };
      }
    }
    for (const release of s.releases) {
      if (release.use !== 'public' || !release.studentIds.includes(studentId)) continue;
      release.gateOpen = false;
      release.pendingGateClose = null;
      release.gateClosedBy = { studentId, use, at: iso(atMs), effective: effectiveIso };
      if (release.publicState === 'published' || release.publicState === 'publishing') {
        // 已在下架跟踪则不重复排队。
        if (!release.takedownKey) {
          release.publicState = 'takedown_pending';
          enqueueTakedown(s, release, 'consent_withdrawn', atMs, storeRef);
        }
      } else if (release.publicState === 'unpublished') {
        release.publicState = 'blocked';
      }
      affectedReleases.push({ releaseId: release.id, publicState: release.publicState });
    }
  }

  // 到期执行：把未来生效的计划撤回落地为关闸与下架。
  function applyDueGateCloses(s, atMs, storeRef) {
    const due = [];
    for (const release of s.releases) {
      const pending = release.pendingGateClose;
      if (pending && startMs(pending.effective) <= atMs) {
        due.push({ studentId: pending.studentId, use: pending.use, effective: pending.effective });
      }
    }
    const affectedReleases = [];
    for (const item of due) {
      closePublicGate(s, item.studentId, item.use, item.effective, atMs, storeRef, affectedReleases);
    }
    return affectedReleases;
  }

  function enqueueTakedown(s, release, reason, atMs, storeRef) {
    const key = `td-${release.id}-${s.counters.seq}`;
    s.counters.seq++;
    const item = {
      key, releaseId: release.id, reason, status: 'queued',
      vendorStatus: null, result: null, queuedAt: iso(atMs), sentAt: null,
    };
    s.takedownQueue.push(item);
    release.takedownKey = key;
    return item;
  }

  // ===== 现场签到与实际登台 =====
  function recordAppearance(actor, body, atMs) {
    requireRole('stage')(actor);
    const slotId = requireString(body.slotId, 'slotId');
    const entries = requireArray(body.entries, 'entries');
    return store.mutate(s => {
      const slot = findSlot(s, slotId) ?? fail(404, 'slot_not_found');
      if (slot.type !== 'performance') fail(422, 'slot_not_performance');
      const assignment = s.assignments.find(a => a.slotId === slotId && a.status !== 'cancelled')
        ?? fail(409, 'no_assignment_for_slot');
      const program = findProgram(s, assignment.programId);
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') fail(422, 'invalid_appearance_entry');
        const student = findStudent(s, entry.studentId) ?? fail(422, 'unknown_student', { studentId: entry.studentId });
        if (!program.cast.includes(entry.studentId)) fail(422, 'student_not_in_program_cast', { studentId: entry.studentId });
        if (!['performed', 'absent'].includes(entry.status)) fail(422, 'invalid_appearance_status');
        if (entry.status === 'absent' && typeof entry.reason !== 'string') fail(422, 'absence_reason_required');
        // 现场许可有效的节目才能演出：标记 performed 必须持有当前有效的 stage 授权。
        if (entry.status === 'performed' && !hasConsentUse(s, entry.studentId, program.id, 'stage', atMs)) {
          fail(409, 'stage_consent_required', { studentId: entry.studentId, programId: program.id });
        }
      }
      const recorded = [];
      for (const entry of entries) {
        const existing = s.appearances.find(a => a.slotId === slotId && a.studentId === entry.studentId);
        const record = existing ?? { id: store.nextId('appearance'), slotId, programId: program.id, studentId: entry.studentId };
        record.status = entry.status;
        record.reason = entry.status === 'absent' ? entry.reason : null;
        record.recordedAt = iso(atMs);
        record.recordedBy = actor.id;
        if (!existing) s.appearances.push(record);
        recorded.push({ ...record });
      }
      return { slotId, programId: program.id, appearances: recorded };
    });
  }

  function slotAppearances(actor, slotId) {
    const s = store.read();
    findSlot(s, slotId) ?? fail(404, 'slot_not_found');
    return s.appearances.filter(a => a.slotId === slotId).map(a => ({ ...a }));
  }

  // ===== 镜头与剪辑提案 =====
  function registerFootage(actor, body) {
    requireRole('coordinator')(actor);
    const programId = requireString(body.programId, 'programId');
    const path = requireString(body.path, 'path');
    const durationSeconds = Number(body.durationSeconds);
    const sha = requireString(body.sha256, 'sha256');
    const cues = requireArray(body.cues, 'cues');
    if (!Number.isInteger(durationSeconds) || durationSeconds <= 0) fail(422, 'invalid_duration');
    return store.mutate(s => {
      findProgram(s, programId) ?? fail(422, 'unknown_program', { programId });
      for (const cue of cues) {
        if (!cue || !validInterval([cue.start, cue.end], durationSeconds)) fail(422, 'invalid_cue');
        if (!Array.isArray(cue.students) || cue.students.some(id => !findStudent(s, id))) fail(422, 'invalid_cue_students');
      }
      const footage = {
        id: store.nextId('footage'), programId, path, durationSeconds, sha256: sha,
        cues: cues.map(c => ({ start: c.start, end: c.end, students: [...c.students] })),
      };
      s.footage.push(footage);
      return { ...footage };
    });
  }

  function listFootage(actor) {
    return store.read().footage.map(f => ({ ...f }));
  }

  function deleteFootage(actor, footageId) {
    requireRole('coordinator')(actor);
    return store.mutate(s => {
      const idx = s.footage.findIndex(f => f.id === footageId);
      if (idx < 0) fail(404, 'footage_not_found');
      if (s.proposals.some(p => p.footageId === footageId)) fail(409, 'footage_referenced_by_proposal');
      s.footage.splice(idx, 1);
      return { deleted: footageId };
    });
  }

  function submitProposal(actor, body, atMs) {
    requireRole('editor')(actor);
    const footageId = requireString(body.footageId, 'footageId');
    const intervals = requireArray(body.intervals, 'intervals');
    const uses = requireUses(body.uses);
    return store.mutate(s => {
      const footage = findFootage(s, footageId) ?? fail(422, 'unknown_footage', { footageId });
      for (const pair of intervals) {
        if (!validInterval(pair, footage.durationSeconds)) fail(422, 'invalid_interval');
      }
      if (mergeIntervals(intervals).length !== intervals.length) fail(422, 'intervals_overlap');
      // 影像以实际演出记录为依据：可辨认者必须实际登台，不能只沿用计划名单。
      const identifiable = studentsInIntervals(footage.cues, intervals);
      const program = findProgram(s, footage.programId);
      const performed = new Set(
        s.appearances
          .filter(a => a.programId === program.id && a.status === 'performed')
          .map(a => a.studentId),
      );
      const notPerformed = identifiable.filter(id => !performed.has(id));
      if (notPerformed.length) fail(422, 'identifiable_student_did_not_perform', { studentIds: notPerformed });
      const proposal = {
        id: store.nextId('proposal'), footageId,
        intervals: intervals.map(x => [...x]), uses,
        status: 'draft', decision: null, decidedAt: null, decidedBy: null,
        identifiableStudents: identifiable,
        submittedAt: iso(atMs), submittedBy: actor.id,
      };
      s.proposals.push(proposal);
      return { ...proposal };
    });
  }

  function listProposals(actor, atMs) {
    const s = store.read();
    return s.proposals.map(p => proposalView(s, p, atMs));
  }

  function getProposal(actor, proposalId, atMs) {
    const s = store.read();
    const proposal = findProposal(s, proposalId) ?? fail(404, 'proposal_not_found');
    return proposalView(s, proposal, atMs);
  }

  function proposalView(s, proposal, atMs) {
    const footage = findFootage(s, proposal.footageId);
    const identifiable = proposal.identifiableStudents
      ?? studentsInIntervals(footage.cues, proposal.intervals);
    const perUse = proposal.uses.map(use => {
      const missing = identifiable.filter(id => !hasConsentUse(s, id, footage.programId, use, atMs));
      return {
        use,
        authorized: missing.length === 0,
        missingConsent: missing.map(id => ({ studentId: id, schoolId: schoolOfStudent(s, id) })),
      };
    });
    return {
      id: proposal.id,
      footageId: proposal.footageId,
      programId: footage.programId,
      intervals: proposal.intervals,
      uses: proposal.uses,
      identifiableStudents: identifiable,
      status: proposal.status,
      decision: proposal.decision,
      decidedAt: proposal.decidedAt ?? null,
      perUseCurrent: perUse,
    };
  }

  // 授权人员按当前有效授权逐用途决定可发布范围。
  function decideProposal(actor, proposalId, body, atMs) {
    requireRole('authorizer')(actor);
    return store.mutate(s => {
      const proposal = findProposal(s, proposalId) ?? fail(404, 'proposal_not_found');
      if (proposal.status === 'decided' || proposal.status === 'approved' || proposal.status === 'rejected') {
        fail(409, 'proposal_already_decided', { status: proposal.status });
      }
      const footage = findFootage(s, proposal.footageId);
      const identifiable = proposal.identifiableStudents
        ?? studentsInIntervals(footage.cues, proposal.intervals);
      const decision = {};
      const approvedUses = [];
      for (const use of proposal.uses) {
        const missing = identifiable.filter(id => !hasConsentUse(s, id, footage.programId, use, atMs));
        decision[use] = missing.length === 0 ? 'approved' : 'rejected';
        if (missing.length) decision[`${use}Reason`] = { missingConsent: missing };
        if (decision[use] === 'approved') approvedUses.push(use);
      }
      proposal.decision = decision;
      proposal.decidedAt = iso(atMs);
      proposal.decidedBy = actor.id;
      proposal.status = approvedUses.length ? 'approved' : 'rejected';
      // 为每个获准用途建立发布载体；一个原片可被多个集锦引用，各自独立跟踪。
      for (const use of approvedUses) {
        if (!s.releases.some(r => r.proposalId === proposal.id && r.use === use)) {
          s.releases.push({
            id: store.nextId('release'),
            proposalId: proposal.id,
            footageId: footage.id,
            programId: footage.programId,
            use,
            studentIds: [...identifiable],
            gateOpen: true,
            deliveryState: 'undelivered',
            publicState: 'unpublished',
            screeningKey: null,
            screeningResult: null,
            takedownKey: null,
            createdAt: iso(atMs),
          });
        }
      }
      return proposalView(s, proposal, atMs);
    });
  }

  // ===== 播映平台交付与下架 =====
  function releaseView(s, release, atMs) {
    const gateCurrentlyOpen = release.use === 'internal'
      ? release.studentIds.every(id => hasConsentUse(s, id, release.programId, 'internal', atMs))
      : release.studentIds.every(id => hasConsentUse(s, id, release.programId, release.use, atMs));
    return {
      id: release.id,
      proposalId: release.proposalId,
      footageId: release.footageId,
      programId: release.programId,
      use: release.use,
      studentIds: release.studentIds,
      gateOpen: release.gateOpen && gateCurrentlyOpen,
      deliveryState: release.deliveryState,
      publicState: release.publicState,
      screeningKey: release.screeningKey,
      screeningResult: release.screeningResult,
      takedownKey: release.takedownKey,
      takedown: release.takedownKey ? s.takedownQueue.find(t => t.key === release.takedownKey) ?? null : null,
    };
  }

  function listReleases(actor, atMs) {
    requireRole('authorizer', 'coordinator')(actor);
    const s = store.read();
    return s.releases.map(r => releaseView(s, r, atMs));
  }

  function getRelease(actor, releaseId, atMs) {
    requireRole('authorizer', 'coordinator')(actor);
    const s = store.read();
    const release = s.releases.find(r => r.id === releaseId) ?? fail(404, 'release_not_found');
    return releaseView(s, release, atMs);
  }

  async function deliverRelease(actor, releaseId, body, atMs) {
    requireRole('authorizer')(actor);
    if (!vendor) fail(503, 'vendor_not_configured');
    // 先应用任何已到期的计划撤回，防止绕过时间限制交付。
    await store.mutate(s => applyDueGateCloses(s, atMs, store));
    const before = store.read().releases.find(r => r.id === releaseId) ?? fail(404, 'release_not_found');
    if (before.use !== 'public') fail(422, 'only_public_use_delivered_to_screening');
    if (before.gateOpen === false) fail(409, 'gate_closed_cannot_deliver');
    const assetDigest = requireString(body.assetDigest, 'assetDigest');
    if (before.deliveryState === 'delivered' && before.assetDigest && before.assetDigest !== assetDigest) {
      fail(409, 'duplicate_delivery_digest_conflict');
    }
    // 幂等键先在串行写事务里生成并落盘，之后重试始终用同一键。
    const key = before.screeningKey ?? await store.mutate(s => {
      const target = s.releases.find(r => r.id === releaseId);
      const generated = `scr-${target.id}-${s.counters.seq++}`;
      target.screeningKey = generated;
      return generated;
    });
    const payload = { releaseId: before.id, assetDigest, use: before.use };
    const record = await vendor.send('screening', key, payload);
    return store.mutate(s => {
      const target = s.releases.find(r => r.id === releaseId);
      target.assetDigest = assetDigest;
      target.deliveryState = 'delivered';
      target.deliveredAt = iso(atMs);
      target.screeningResult = record.result;
      if (record.status === 'accepted' && target.publicState === 'unpublished') target.publicState = 'publishing';
      return releaseView(s, target, atMs);
    });
  }

  // 回查平台：延迟确认与晚到回执不能让已撤回片段重新公开。
  async function syncRelease(actor, releaseId, atMs) {
    requireRole('authorizer', 'coordinator')(actor);
    if (!vendor) fail(503, 'vendor_not_configured');
    const release = store.read().releases.find(r => r.id === releaseId) ?? fail(404, 'release_not_found');
    if (!release.screeningKey) fail(409, 'release_not_delivered');
    const record = await vendor.query('screening', release.screeningKey);
    await store.mutate(s => applyDueGateCloses(s, atMs, store));
    return store.mutate(s => {
      const target = s.releases.find(r => r.id === releaseId);
      target.screeningResult = record.result;
      target.vendorStatus = record.status;
      if (record.status === 'completed' && record.result?.state === 'published') {
        const gateOpenNow = target.gateOpen
          && target.studentIds.every(id => hasConsentUse(s, id, target.programId, target.use, atMs));
        if (gateOpenNow) {
          target.publicState = 'published';
          target.publishedAt = iso(atMs);
        } else if (target.publicState !== 'offline' && !target.takedownKey) {
          // 晚到的发布成功回执：拒绝重新公开，直接转入下架（已在跟踪则不重复排队）。
          target.publicState = 'takedown_pending';
          enqueueTakedown(s, target, 'late_receipt_after_withdrawal', atMs, store);
        }
      } else if (record.status === 'rejected') {
        target.publicState = 'rejected_by_platform';
      } else if (record.status === 'accepted') {
        if (target.publicState === 'unpublished') target.publicState = 'publishing';
      }
      return releaseView(s, target, atMs);
    });
  }

  // 处理下架队列：向 takedown 协作方发送指令并回查。
  async function processTakedowns(actor, atMs) {
    requireRole('authorizer', 'coordinator')(actor);
    if (!vendor) fail(503, 'vendor_not_configured');
    return runTakedownSweep(atMs);
  }

  // 系统定时器入口：无人工鉴权，复用同一套下架逻辑，保证到期撤回可自动跟踪。
  async function runTakedownSweep(atMs = clock()) {
    if (!vendor) return [];
    // 先让未来生效的计划撤回到期落地（关闸并入下架队列），再处理队列。
    await store.mutate(s => applyDueGateCloses(s, atMs, store));
    const results = [];
    const queued = store.read().takedownQueue.filter(t => t.status === 'queued' || t.status === 'sent');
    for (const item of queued) {
      const release = store.read().releases.find(r => r.id === item.releaseId);
      const payload = { releaseId: release.id, reason: item.reason };
      const record = await vendor.send('takedown', item.key, payload);
      await store.mutate(s => {
        const queuedItem = s.takedownQueue.find(t => t.key === item.key);
        queuedItem.status = 'sent';
        queuedItem.sentAt = queuedItem.sentAt ?? iso(atMs);
        queuedItem.vendorStatus = record.status;
        queuedItem.result = record.result;
      });
      if (record.status === 'completed' && record.result?.offline === true) {
        await store.mutate(s => {
          const queuedItem = s.takedownQueue.find(t => t.key === item.key);
          queuedItem.status = 'completed';
          queuedItem.vendorStatus = 'completed';
          queuedItem.result = record.result;
          const target = s.releases.find(r => r.id === item.releaseId);
          target.publicState = 'offline';
          target.offlineAt = iso(atMs);
        });
      }
      results.push(store.read().takedownQueue.find(t => t.key === item.key));
    }
    return results;
  }

  function listTakedowns(actor) {
    requireRole('authorizer', 'coordinator')(actor);
    return store.read().takedownQueue.map(t => ({ ...t }));
  }

  // ===== 查询 =====
  function organizerOverview(actor, atMs) {
    requireRole('coordinator', 'authorizer')(actor);
    const s = store.read();
    return {
      programs: s.programs.map(p => programView(s, p, atMs)),
      assignments: s.assignments.map(a => assignmentView(s, a, atMs)),
      pendingConfirmations: s.assignments
        .filter(a => a.status === 'pending')
        .map(a => ({ assignmentId: a.id, programId: a.programId, slotId: a.slotId })),
      releases: s.releases.map(r => releaseView(s, r, atMs)),
      takedownQueue: s.takedownQueue.map(t => ({ ...t })),
    };
  }

  function programEligibility(actor, programId, atMs) {
    const s = store.read();
    const program = findProgram(s, programId) ?? fail(404, 'program_not_found');
    const view = programView(s, program, atMs);
    const assignments = s.assignments
      .filter(a => a.programId === programId && a.status !== 'cancelled')
      .map(a => assignmentView(s, a, atMs));
    return { program: view, assignments };
  }

  // 家长只看自己孩子的信息。
  function guardianView(actor, atMs) {
    requireRole('guardian')(actor);
    const s = store.read();
    const studentId = actor.subjectId;
    const student = findStudent(s, studentId) ?? fail(404, 'student_not_found');
    const consents = s.consents
      .filter(c => c.studentId === studentId)
      .map(c => ({
        id: c.id, programId: c.programId, grantedUses: c.uses,
        effectiveUses: effectiveConsentUses(s, studentId, c.programId, atMs),
        startsAt: c.startsAt, until: c.until, withdrawals: c.withdrawals,
      }));
    const appearances = s.appearances.filter(a => a.studentId === studentId).map(a => ({ ...a }));
    const clips = [];
    for (const release of s.releases) {
      if (!release.studentIds.includes(studentId)) continue;
      const proposal = findProposal(s, release.proposalId);
      clips.push({
        releaseId: release.id, proposalId: release.proposalId, use: release.use,
        publicState: release.publicState, gateOpen: releaseView(s, release, atMs).gateOpen,
        intervals: proposal.intervals,
      });
    }
    return { student: { id: student.id, name: student.name, schoolId: student.schoolId }, consents, appearances, clips };
  }

  function studentView(actor, studentId, atMs) {
    const s = store.read();
    const student = findStudent(s, studentId) ?? fail(404, 'student_not_found');
    if (actor.role === 'guardian' && actor.subjectId !== studentId) fail(403, 'guardian_student_mismatch');
    if (actor.role === 'school' && actor.subjectId !== student.schoolId) fail(403, 'school_scope_violation');
    const consents = s.consents.filter(c => c.studentId === studentId).map(c => ({
      id: c.id, programId: c.programId,
      effectiveUses: effectiveConsentUses(s, studentId, c.programId, atMs),
      startsAt: c.startsAt, until: c.until, withdrawals: c.withdrawals,
    }));
    return {
      student: { id: student.id, name: student.name, schoolId: student.schoolId },
      consents,
      appearances: s.appearances.filter(a => a.studentId === studentId).map(a => ({ ...a })),
    };
  }

  return {
    listSchools,
    createProgram, listPrograms, getProgram, confirmRoster,
    submitCastChange, confirmCastChange, listCastChanges,
    createStage, createSlot, listSlots, assignProgram, listAssignments, getAssignment,
    confirmAssignment, adjustSlot,
    grantConsent, listConsents, withdrawConsent,
    recordAppearance, slotAppearances,
    registerFootage, listFootage, deleteFootage,
    submitProposal, listProposals, getProposal, decideProposal,
    listReleases, getRelease, deliverRelease, syncRelease, processTakedowns, runTakedownSweep, listTakedowns,
    organizerOverview, programEligibility, guardianView, studentView,
    // 供测试直接调用纯函数。
    effectiveConsentUses: (studentId, programId, at) => effectiveConsentUses(store.read(), studentId, programId, at),
    stageEligibility: (programId, at) => {
      const s = store.read();
      return stageEligibility(s, findProgram(s, programId), at);
    },
  };
}

// actors 在 server 启动时加载一次并注入，避免每请求读文件。
export function createAppWithActors(store, actors, options) {
  const app = createApp(store, options);
  app.authenticate = token => authenticate(actors, token);
  return app;
}
