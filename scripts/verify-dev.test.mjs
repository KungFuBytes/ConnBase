import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyDev } from './verify-dev.mjs';

const sha = 'a'.repeat(40);
const other = 'b'.repeat(40);
const sync = { syncGitee: true, giteeToken: 'local-only' };

function fixture(t) {
  const run = {
    id: 42, event: 'push', head_sha: sha, head_branch: 'dev',
    head_repository: { full_name: 'KungFuBytes/ConnBase' },
    status: 'completed', conclusion: 'success',
  };
  const state = {
    run, job: { name: 'verify', head_sha: sha, conclusion: 'success' },
    giteeHead: sha, checks: [],
  };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const { hostname, pathname, searchParams } = new URL(url);
    assert.equal(options.redirect, 'error');
    if (hostname === 'api.github.com') {
      assert.equal(options.headers.Authorization, undefined);
      if (pathname.endsWith('/branches/dev')) return Response.json({ commit: { sha } });
      if (pathname.endsWith('/desktop.yml/runs')) {
        assert.equal(searchParams.get('head_sha'), sha);
        return Response.json({ workflow_runs: [run] });
      }
      if (pathname.endsWith('/runs/42/jobs')) return Response.json({ jobs: [state.job] });
    } else if (hostname === 'gitee.com') {
      assert.equal(options.headers.Authorization, 'Bearer local-only');
      if (pathname.endsWith('/branches/dev')) return Response.json({ commit: { sha: state.giteeHead } });
      if (pathname.endsWith('/commits/' + sha + '/check-runs')) return Response.json({ check_runs: state.checks });
      if (pathname.endsWith('/check-runs') && options.method === 'POST') {
        const check = JSON.parse(options.body);
        state.checks.push(check);
        return Response.json(check, { status: 201 });
      }
    }
    assert.fail(url);
  });
  return state;
}

test('PR must point to the current tested dev commit', async t => {
  fixture(t);
  await verifyDev({ prHead: sha });
  await assert.rejects(verifyDev({ prHead: other }), /PR 提交/);
  await assert.rejects(verifyDev({}), /PR 提交/);
});

test('never publish an unrelated, pending, failed or skipped build', async t => {
  const { run, job, checks } = fixture(t);
  for (const patch of [
    { head_sha: other }, { head_branch: 'feature' }, { event: 'pull_request' },
    { head_repository: { full_name: 'fork/ConnBase' } },
    { status: 'in_progress' }, { conclusion: 'failure' },
  ]) {
    const original = { ...run };
    Object.assign(run, patch);
    await assert.rejects(verifyDev(sync), /推送测试/);
    Object.assign(run, original);
  }
  job.conclusion = 'skipped';
  await assert.rejects(verifyDev(sync), /verify 未通过/);
  assert.equal(checks.length, 0);
});

test('publish once per matching dev commit, with a link to the real run', async t => {
  const state = fixture(t);
  state.giteeHead = other;
  await assert.rejects(verifyDev(sync), /两边 dev/);
  assert.equal(state.checks.length, 0);
  state.giteeHead = sha;
  await verifyDev(sync);
  await verifyDev(sync);
  assert.equal(state.checks.length, 1);
  const [check] = state.checks;
  assert.equal(check.name, 'dev-verify');
  assert.equal(check.head_sha, sha);
  assert.equal(check.conclusion, 'success');
  assert.equal(check.details_url, 'https://github.com/KungFuBytes/ConnBase/actions/runs/42');
});
