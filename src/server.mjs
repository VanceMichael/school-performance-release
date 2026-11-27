import http from 'node:http';
import { createAppWithActors, loadActors, AppError } from './app.mjs';
import { Store } from './store.mjs';
import { createVendorClient } from './vendor-client.mjs';
import { nowAt } from './util.mjs';

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 2 * 1024 * 1024) throw new AppError(413, 'body_too_large');
  }
  if (!raw) return {};
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch {
    throw new AppError(400, 'invalid_json');
  }
}

const send = (res, status, value) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
};

// 路由表：method + 正则。处理函数签名 (app, actor, params, body, query, atMs)。
const routes = [
  ['GET', /^\/api\/me$/, (app, actor) => ({ actor: { id: actor.id, role: actor.role, subjectId: actor.subjectId, organisation: actor.organisation } })],
  ['GET', /^\/api\/schools$/, (app, actor) => ({ schools: app.listSchools(actor) })],

  ['POST', /^\/api\/programs$/, (app, actor, p, b, q, at) => app.createProgram(actor, b, at)],
  ['GET', /^\/api\/programs$/, (app, actor, p, b, q, at) => ({ programs: app.listPrograms(actor, at) })],
  ['GET', /^\/api\/programs\/([\w-]+)$/, (app, actor, p, b, q, at) => app.getProgram(actor, p[0], at)],
  ['GET', /^\/api\/programs\/([\w-]+)\/eligibility$/, (app, actor, p, b, q, at) => app.programEligibility(actor, p[0], at)],
  ['POST', /^\/api\/programs\/([\w-]+)\/roster-confirmations$/, (app, actor, p, b, q, at) => app.confirmRoster(actor, p[0], at)],

  ['POST', /^\/api\/cast-changes$/, (app, actor, p, b, q, at) => app.submitCastChange(actor, b, at)],
  ['GET', /^\/api\/cast-changes$/, (app, actor) => ({ castChanges: app.listCastChanges(actor) })],
  ['POST', /^\/api\/cast-changes\/([\w-]+)\/confirmations$/, (app, actor, p, b, q, at) => app.confirmCastChange(actor, p[0], at)],

  ['POST', /^\/api\/stages$/, (app, actor, p, b) => app.createStage(actor, b)],
  ['POST', /^\/api\/slots$/, (app, actor, p, b) => app.createSlot(actor, b)],
  ['GET', /^\/api\/slots$/, (app, actor) => ({ slots: app.listSlots(actor) })],
  ['POST', /^\/api\/slots\/([\w-]+)\/adjustments$/, (app, actor, p, b, q, at) => app.adjustSlot(actor, p[0], b, at)],

  ['POST', /^\/api\/assignments$/, (app, actor, p, b, q, at) => app.assignProgram(actor, b, at)],
  ['GET', /^\/api\/assignments$/, (app, actor, p, b, q, at) => ({ assignments: app.listAssignments(actor, at) })],
  ['POST', /^\/api\/assignments\/([\w-]+)\/confirmations$/, (app, actor, p, b, q, at) => app.confirmAssignment(actor, p[0], at)],

  ['POST', /^\/api\/slots\/([\w-]+)\/appearances$/, (app, actor, p, b, q, at) => app.recordAppearance(actor, { ...b, slotId: p[0] }, at)],
  ['GET', /^\/api\/slots\/([\w-]+)\/appearances$/, (app, actor, p) => ({ appearances: app.slotAppearances(actor, p[0]) })],

  ['POST', /^\/api\/consents$/, (app, actor, p, b, q, at) => app.grantConsent(actor, b, at)],
  ['GET', /^\/api\/consents$/, (app, actor) => ({ consents: app.listConsents(actor) })],
  ['POST', /^\/api\/consents\/withdrawals$/, (app, actor, p, b, q, at) => app.withdrawConsent(actor, b, at)],

  ['POST', /^\/api\/footage$/, (app, actor, p, b) => app.registerFootage(actor, b)],
  ['GET', /^\/api\/footage$/, (app, actor) => ({ footage: app.listFootage(actor) })],
  ['DELETE', /^\/api\/footage\/([\w-]+)$/, (app, actor, p) => app.deleteFootage(actor, p[0])],

  ['POST', /^\/api\/proposals$/, (app, actor, p, b, q, at) => app.submitProposal(actor, b, at)],
  ['GET', /^\/api\/proposals$/, (app, actor, p, b, q, at) => ({ proposals: app.listProposals(actor, at) })],
  ['GET', /^\/api\/proposals\/([\w-]+)$/, (app, actor, p, b, q, at) => app.getProposal(actor, p[0], at)],
  ['POST', /^\/api\/proposals\/([\w-]+)\/decisions$/, (app, actor, p, b, q, at) => app.decideProposal(actor, p[0], b, at)],

  ['GET', /^\/api\/releases$/, (app, actor, p, b, q, at) => ({ releases: app.listReleases(actor, at) })],
  ['GET', /^\/api\/releases\/([\w-]+)$/, (app, actor, p, b, q, at) => app.getRelease(actor, p[0], at)],
  ['POST', /^\/api\/releases\/([\w-]+)\/deliveries$/, (app, actor, p, b, q, at) => app.deliverRelease(actor, p[0], b, at)],
  ['POST', /^\/api\/releases\/([\w-]+)\/sync$/, (app, actor, p, b, q, at) => app.syncRelease(actor, p[0], at)],
  ['POST', /^\/api\/takedowns\/process$/, (app, actor, p, b, q, at) => app.processTakedowns(actor, at)],
  ['GET', /^\/api\/takedowns$/, (app, actor) => ({ takedowns: app.listTakedowns(actor) })],

  ['GET', /^\/api\/overview$/, (app, actor, p, b, q, at) => app.organizerOverview(actor, at)],
  ['GET', /^\/api\/guardian\/me$/, (app, actor, p, b, q, at) => app.guardianView(actor, at)],
  ['GET', /^\/api\/students\/([\w-]+)$/, (app, actor, p, b, q, at) => app.studentView(actor, p[0], at)],
];

export async function createServer({ stateDirectory, vendorUrl, clock = () => Date.now(), port = 0, host = '127.0.0.1' }) {
  const store = await Store.open(stateDirectory);
  const actors = await loadActors();
  const vendor = vendorUrl ? createVendorClient(vendorUrl) : null;
  const app = createAppWithActors(store, actors, { vendor, clock });

  const server = http.createServer((req, res) => {
    (async () => {
      const url = new URL(req.url, 'http://localhost');
      if (url.pathname === '/health' && req.method === 'GET') {
        return send(res, 200, { status: 'ok', vendorConfigured: Boolean(vendor) });
      }
      const route = routes.find(([method, re]) => req.method === method && re.test(url.pathname));
      if (!route) return send(res, 404, { error: 'not_found' });
      const [, re, handler] = route;
      const match = re.exec(url.pathname);
      const token = (req.headers.authorization ?? '').startsWith('Bearer ')
        ? req.headers.authorization.slice(7)
        : null;
      const actor = app.authenticate(token);
      const body = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) ? await readJson(req) : {};
      const at = nowAt(body, url.searchParams, clock());
      const result = await handler(app, actor, match.slice(1), body, url.searchParams, at);
      return send(res, 200, result === undefined ? { ok: true } : result);
    })().catch(error => {
      if (error instanceof AppError) return send(res, error.status, { error: error.code, details: error.details });
      return send(res, 500, { error: 'internal_error' });
    });
  });

  await new Promise((ok, fail) => {
    server.once('error', fail);
    server.listen(port, host, ok);
  });
  return { server, store, app };
}
