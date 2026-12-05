import test from 'node:test';
import assert from 'node:assert/strict';
import worker, {createStandaloneEdeWorker} from '../ede/worker.mjs';

const env = {EDE_ORIGIN:'https://eddiesworld.de', EDE_API_ORIGIN:'https://eddie-ede.keschflow.workers.dev'};
const path = '/api/ede/surveys';
function request({origin=env.EDE_ORIGIN, target=env.EDE_API_ORIGIN, pathname=path, method='POST', headers={}}={}) {
  return new Request(target + pathname, {method, headers:{Origin:origin, ...headers}});
}

test('standalone allows only the configured site for JSON POST preflight, without credentials', async () => {
  const options = {method:'OPTIONS', headers:{'Access-Control-Request-Method':'POST','Access-Control-Request-Headers':'content-type'}};
  const res = await worker.fetch(request(options), env);
  assert.equal(res.status, 204);
  assert.equal(res.headers.get('access-control-allow-origin'), env.EDE_ORIGIN);
  assert.equal(res.headers.get('access-control-allow-methods'), 'POST');
  assert.equal(res.headers.get('access-control-allow-headers'), 'Content-Type');
  assert.equal(res.headers.get('access-control-allow-credentials'), null);
  const hostile = await worker.fetch(request({...options, origin:'https://elsewhere.example'}), env);
  assert.equal(hostile.status, 403);
  assert.equal(hostile.headers.get('access-control-allow-origin'), null);
  const unsupported = await worker.fetch(request({...options, headers:{...options.headers,'Access-Control-Request-Headers':'authorization'}}), env);
  assert.equal(unsupported.status, 403);
});

test('standalone forwards only allowlisted paths and preserves API responses for the site', async () => {
  let calls = 0;
  const wrapped = createStandaloneEdeWorker(async () => { calls++; return Response.json({message:'checked'}, {status:400}); });
  const result = await wrapped.fetch(request(), env);
  assert.equal(result.status, 400);
  assert.equal(result.headers.get('access-control-allow-origin'), env.EDE_ORIGIN);
  assert.deepEqual(await result.json(), {message:'checked'});
  assert.equal((await wrapped.fetch(request({pathname:'/api/delivery/authorize'}), env)).status, 404);
  assert.equal((await wrapped.fetch(request({pathname:'/api/ede/unknown'}), env)).status, 404);
  assert.equal((await wrapped.fetch(request({pathname:path+'?x=1'}), env)).status, 404);
  assert.equal((await wrapped.fetch(request({target:env.EDE_ORIGIN}), env)).status, 403);
  assert.equal((await wrapped.fetch(request(), {...env, EDE_ORIGIN:'https://elsewhere.example'})).status, 503);
  assert.equal(calls, 1);
});

test('standalone API exposes missing database readiness as a readable 503', async () => {
  const result = await worker.fetch(request(), env);
  assert.equal(result.status, 503);
  assert.equal(result.headers.get('access-control-allow-origin'), env.EDE_ORIGIN);
});
