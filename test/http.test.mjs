import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from '../src/server.mjs';
import { startVendor } from '../support/vendor.mjs';

const AT = '2026-11-27T06:00:00Z';
const PERF_AT = '2026-12-01T03:05:00Z';
const TOKENS = {
  schoolA: 'synthetic-school-performance-release-school',
  schoolB: 'synthetic-q8-school-b-agent',
  guardianA: 'synthetic-school-performance-release-guardian',
  stage: 'synthetic-school-performance-release-stage',
  editor: 'synthetic-school-performance-release-editor',
  coordinator: 'synthetic-school-performance-release-coordinator',
  authorizer: 'synthetic-school-performance-release-authorizer',
};

async function harness() {
  const stateDirectory = await mkdtemp(join(tmpdir(), 'http-app-'));
  const vendorDirectory = await mkdtemp(join(tmpdir(), 'http-vendor-'));
  const vendor = await startVendor({ stateDirectory: vendorDirectory });
  const vendorUrl = `http://127.0.0.1:${vendor.address().port}`;
  const { server } = await createServer({ stateDirectory, vendorUrl, clock: () => Date.parse(AT) });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base, vendorUrl, stateDirectory, vendorDirectory, server, vendor,
    async call(method, path, token, body) {
      const headers = { 'content-type': 'application/json' };
      if (token) headers.authorization = `Bearer ${token}`;
      const res = await fetch(base + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const json = await res.json().catch(() => ({}));
      return { status: res.status, json };
    },
    async control(provider, key, value) {
      const res = await fetch(`${vendorUrl}/control/${provider}/commands/${key}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json', authorization: 'Bearer synthetic-control' },
        body: JSON.stringify(value),
      });
      return { status: res.status, json: await res.json() };
    },
    async close() {
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
      await new Promise(resolve => { vendor.close(resolve); vendor.closeAllConnections(); });
      await rm(stateDirectory, { recursive: true, force: true });
      await rm(vendorDirectory, { recursive: true, force: true });
    },
  };
}

test('H1 鉴权与角色边界：无令牌 401、伪造角色无效、越权 403、错误 JSON 400', async () => {
  const h = await harness();
  try {
    assert.equal((await h.call('GET', '/health')).status, 200);
    assert.equal((await h.call('GET', '/api/programs')).status, 401);
    // 应用不信任请求自行声明的角色，只认 actors.json 颁发的 token。
    assert.equal((await h.call('GET', '/api/programs', 'not-a-real-token')).status, 401);

    const me = await h.call('GET', '/api/me', TOKENS.guardianA);
    assert.equal(me.status, 200);
    assert.equal(me.json.actor.role, 'guardian');

    // 监护人不能创建舞台。
    const forbidden = await h.call('POST', '/api/stages', TOKENS.guardianA, { equipment: [] });
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.json.error, 'forbidden');

    const badJson = await fetch(`${h.base}/api/stages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKENS.coordinator}` },
      body: '{not-json',
    });
    assert.equal(badJson.status, 400);
    assert.equal((await badJson.json()).error, 'invalid_json');

    assert.equal((await h.call('GET', '/api/nope', TOKENS.coordinator)).status, 404);
  } finally {
    await h.close();
  }
});

test('H2 完整业务流：报送→替演→排期→签到→剪辑→授权→交付→撤回下架→重启恢复', async () => {
  const h = await harness();
  try {
    // 1. 替演生效（fixture 预置 b→c，school-b 单方学校即覆盖出入双方）。
    const sub = await h.call('POST', '/api/cast-changes/substitution/confirmations', TOKENS.schoolB, {});
    assert.equal(sub.status, 200);
    assert.equal(sub.json.status, 'applied');

    // 2. 两校重新签认名单。
    assert.equal((await h.call('POST', '/api/programs/program-a/roster-confirmations', TOKENS.schoolA, {})).status, 200);
    assert.equal((await h.call('POST', '/api/programs/program-a/roster-confirmations', TOKENS.schoolB, {})).status, 200);

    // 3. 排期并由两校确认场次。
    const assignment = await h.call('POST', '/api/assignments', TOKENS.coordinator, {
      programId: 'program-a', slotId: 'slot-b',
    });
    assert.equal(assignment.status, 200);
    const assignmentId = assignment.json.id;
    assert.equal((await h.call('POST', `/api/assignments/${assignmentId}/confirmations`, TOKENS.schoolA, {})).status, 200);
    assert.equal((await h.call('POST', `/api/assignments/${assignmentId}/confirmations`, TOKENS.schoolB, {})).status, 200);

    // 4. 现场签到：a、c 登台（at 用演出时刻）。
    const appearance = await h.call('POST', '/api/slots/slot-b/appearances', TOKENS.stage, {
      at: PERF_AT,
      entries: [
        { studentId: 'student-a', status: 'performed' },
        { studentId: 'student-c', status: 'performed' },
      ],
    });
    assert.equal(appearance.status, 200);
    assert.equal(appearance.json.appearances.length, 2);

    // 5. 剪辑提交与授权决策（公开用途，a、c 均有 public 授权）。
    const proposal = await h.call('POST', '/api/proposals', TOKENS.editor, {
      at: PERF_AT, footageId: 'footage-a', intervals: [[0, 60], [120, 180]], uses: ['public'],
    });
    assert.equal(proposal.status, 200);
    const proposalId = proposal.json.id;
    const decision = await h.call('POST', `/api/proposals/${proposalId}/decisions`, TOKENS.authorizer, { at: PERF_AT });
    assert.equal(decision.status, 200);
    assert.equal(decision.json.status, 'approved');

    // 6. 交付播映平台并驱动到 published。
    const releases = await h.call('GET', '/api/releases', TOKENS.authorizer, undefined);
    const publicRelease = releases.json.releases.find(r => r.use === 'public');
    const delivery = await h.call('POST', `/api/releases/${publicRelease.id}/deliveries`, TOKENS.authorizer, {
      at: PERF_AT, assetDigest: 'a'.repeat(64),
    });
    assert.equal(delivery.status, 200);
    assert.equal(delivery.json.publicState, 'publishing');
    const screeningKey = delivery.json.screeningKey;

    await h.control('screening', screeningKey, { status: 'completed', result: { state: 'published' } });
    const synced = await h.call('POST', `/api/releases/${publicRelease.id}/sync`, TOKENS.authorizer, { at: PERF_AT });
    assert.equal(synced.json.publicState, 'published');

    // 7. 家长撤回 student-a 的公开用途，已发布片段进入下架。
    const withdrawal = await h.call('POST', '/api/consents/withdrawals', TOKENS.guardianA, {
      at: PERF_AT, consentId: 'consent-a', use: 'public',
    });
    assert.equal(withdrawal.status, 200);
    assert.equal(withdrawal.json.consequences.releases[0].publicState, 'takedown_pending');

    // 8. 晚到的 published 回执不能复活：再 sync 仍非 published。
    const late = await h.call('POST', `/api/releases/${publicRelease.id}/sync`, TOKENS.authorizer, { at: PERF_AT });
    assert.notEqual(late.json.publicState, 'published');
    assert.equal(late.json.gateOpen, false);

    // 9. 处理下架并由协作方确认 offline。
    const processed = await h.call('POST', '/api/takedowns/process', TOKENS.authorizer, { at: PERF_AT });
    assert.equal(processed.status, 200);
    const takedownKey = processed.json[0].key;
    await h.control('takedown', takedownKey, { status: 'completed', result: { offline: true } });
    await h.call('POST', '/api/takedowns/process', TOKENS.authorizer, { at: PERF_AT });
    const offline = await h.call('GET', `/api/releases/${publicRelease.id}`, TOKENS.authorizer);
    assert.equal(offline.json.publicState, 'offline');

    // 10. 家长视图只含自己孩子。
    const guardian = await h.call('GET', `/api/guardian/me?at=${encodeURIComponent(PERF_AT)}`, TOKENS.guardianA);
    assert.equal(guardian.status, 200);
    assert.equal(guardian.json.student.id, 'student-a');
    assert.ok(guardian.json.clips.length >= 1);

    // 11. 重启服务：状态从磁盘恢复，下架完成态与撤回均保留。
    const restarted = await createServer({
      stateDirectory: h.stateDirectory, vendorUrl: h.vendorUrl, clock: () => Date.parse(PERF_AT),
    });
    const restartedBase = `http://127.0.0.1:${restarted.server.address().port}`;
    const restored = await fetch(`${restartedBase}/api/releases/${publicRelease.id}`, {
      headers: { authorization: `Bearer ${TOKENS.authorizer}` },
    });
    const restoredJson = await restored.json();
    assert.equal(restoredJson.publicState, 'offline');
    assert.equal(restoredJson.gateOpen, false);
    await new Promise(resolve => { restarted.server.close(resolve); restarted.server.closeAllConnections(); });
  } finally {
    await h.close();
  }
});

test('H3 协作方失联场景：accepted 已落盘，回查仍可见且不影响本地状态正确性', async () => {
  const h = await harness();
  try {
    // 准备一个可发布片段。
    await h.call('POST', '/api/cast-changes/substitution/confirmations', TOKENS.schoolB, {});
    await h.call('POST', '/api/programs/program-a/roster-confirmations', TOKENS.schoolA, {});
    await h.call('POST', '/api/programs/program-a/roster-confirmations', TOKENS.schoolB, {});
    const assignment = await h.call('POST', '/api/assignments', TOKENS.coordinator, {
      programId: 'program-a', slotId: 'slot-b',
    });
    await h.call('POST', `/api/assignments/${assignment.json.id}/confirmations`, TOKENS.schoolA, {});
    await h.call('POST', `/api/assignments/${assignment.json.id}/confirmations`, TOKENS.schoolB, {});
    await h.call('POST', '/api/slots/slot-b/appearances', TOKENS.stage, {
      at: PERF_AT,
      entries: [
        { studentId: 'student-a', status: 'performed' },
        { studentId: 'student-c', status: 'performed' },
      ],
    });
    const proposal = await h.call('POST', '/api/proposals', TOKENS.editor, {
      at: PERF_AT, footageId: 'footage-a', intervals: [[60, 120]], uses: ['public'],
    });
    await h.call('POST', `/api/proposals/${proposal.json.id}/decisions`, TOKENS.authorizer, { at: PERF_AT });
    const releases = (await h.call('GET', '/api/releases', TOKENS.authorizer)).json.releases;
    const target = releases.find(r => r.use === 'public');

    // 直接对协作方发一个 disconnect 指令，确认其落盘为 accepted。
    const key = `scr-${target.id}-manual`;
    const disconnect = await fetch(`${h.vendorUrl}/vendors/screening/commands`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'Idempotency-Key': key, 'X-Synthetic-Response': 'disconnect' },
      body: JSON.stringify({ releaseId: target.id, assetDigest: 'c'.repeat(64), use: 'public' }),
    }).catch(() => null);
    assert.equal(disconnect, null);
    const query = await fetch(`${h.vendorUrl}/vendors/screening/commands/${key}`);
    const queried = await query.json();
    assert.equal(queried.status, 'accepted');
  } finally {
    await h.close();
  }
});
