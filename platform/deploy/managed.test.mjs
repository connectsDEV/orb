import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rehearseManaged } from './managed.mjs';

const executable = process.env.BAGLE_BEACON_WORKERD;
test('managed Beacon keeps Beta live through Alpha rollback, authority loss and deletion', {
  skip: !executable || process.env.BAGLE_DEPLOY_TLS_TEST !== '1', timeout: 60000,
}, async t => {
  const views = [];
  const recipients = [];
  const result = await rehearseManaged({ executable, onView: view => views.push(view),
    async onPreview({ tenantId, artifact, url }) {
      const response = await fetch(url);
      assert.equal(response.status, 200);
      assert.match(await response.text(), /Beacon · private release preview/);
      recipients.push([tenantId, artifact]);
    },
  });
  t.diagnostic(JSON.stringify(result));
  const { alpha, beta, rollback } = result;
  assert.notEqual(alpha.artifact, beta.artifact);
  assert.equal(rollback.draining, alpha.artifact);
  assert.notEqual(rollback.draining, rollback.restored);
  assert.equal(rollback.newAdmission, rollback.restored);
  assert.deepEqual(recipients, [ ['alpha', rollback.restored], ['beta', beta.artifact], ['alpha', alpha.artifact] ]
    .flatMap(entry => [entry, entry]));
  assert.equal(alpha.foreignGrant, 'forbidden');
  for (const project of [alpha, beta]) {
    assert.deepEqual(project.epochs, [1, 2, 3, 4]);
    assert.deepEqual(project.phases, ['frozen', 'frozen', 'frozen', 'interrupted']);
    assert.equal(project.staleGrant, 'forbidden');
    assert.equal(project.terminalAction, 'unavailable');
    assert.equal(project.terminalSubmit, 'unavailable');
    assert.equal(project.snapshot.position, 5);
    assert.equal(project.effects.length, 1);
    assert.equal(project.effects[0][1], 'Ada:1');
  }
  assert.deepEqual(views.filter(v => v.status === 'interrupted').map(v => v.tenantId), ['alpha', 'beta']);
  assert.doesNotMatch(JSON.stringify(result), /token|credential|secret|archive|assignment|127\.0\.0\.1/i);
});
