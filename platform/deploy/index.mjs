import { listenPreview } from '../../kit/preview.mjs';
import { requireThat, sha256 } from '../../kit/release-policy.mjs';
import { openReleaseController } from '../releases/index.mjs';
import { controls, gameDomain, limits, reviewed } from './bundle.mjs';

export { captureBundle, readBundle } from './bundle.mjs';

/** Operator-only disposable controller. No roles or controller tickets cross the preview listener. */
export function openDeployment(first) {
  reviewed(first, first.digest);
  const { scope, definition } = first.plan.snapshot;
  const host = openReleaseController({ database: ':memory:', controlOrigins: controls, gameDomain, limits });
  const { authority, releases } = host;
  authority.register(scope, definition);
  const role = name => authority.issue(scope, name, limits.ticketMs).token;
  const creator = role('creator'), reviewer = role('reviewer'), operator = role('operator'), player = role('player');
  const status = () => releases.status(operator, scope);
  const listeners = new Set();
  const builds = new Map();
  function session({ token, artifact, origin }) {
    return Object.freeze({ artifact, read: path => releases.invoke(token, scope, { op: 'read', origin, path }),
      end: () => releases.end(token, scope) });
  }
  function built(bundle) {
    const { snapshot } = bundle.plan;
    requireThat(builds.get(snapshot.id) === bundle.digest, 'review_changed');
    return snapshot;
  }
  function verify(snapshot) {
    const ticket = session(releases.preview(creator, scope, snapshot.id));
    try {
      for (const file of snapshot.manifest.files) if (file.visibility === 'public') ticket.read(file.path);
    } finally { ticket.end(); }
  }
  function reviewRollback() {
    const { active, fallback, staged } = status();
    requireThat(active && fallback && !staged, 'invalid_transition');
    const change = { scope, expectedActive: active, restore: fallback, existingRooms: 'drain',
      from: builds.get(active), to: builds.get(fallback) };
    return { ...change, digest: sha256(JSON.stringify(change)) };
  }
  return Object.freeze({
    status,
    build(bundle, approval) {
      const inputs = reviewed(bundle, approval);
      const { manifest, id } = bundle.plan.snapshot;
      const plan = releases.plan(creator, scope, manifest);
      requireThat(plan.id === id && plan.reviewId === bundle.plan.reviewId, 'review_changed');
      releases.approve(reviewer, scope, manifest, plan.reviewId);
      const result = releases.build(creator, scope, manifest, inputs);
      builds.set(id, approval);
      return result;
    },
    async preview(bundle) {
      reviewed(bundle, bundle.digest);
      const { id, manifest, definition } = built(bundle);
      const ticket = session(releases.preview(creator, scope, id));
      let listener;
      try { listener = await listenPreview(manifest.files, definition.preview, ticket.read); }
      catch (error) { ticket.end(); throw error; }
      listeners.add(listener);
      return { url: listener.url, async close() {
        if (!listeners.delete(listener)) return;
        await listener.close();
        ticket.end();
      } };
    },
    activate(bundle, approval) {
      reviewed(bundle, approval);
      const snapshot = built(bundle);
      const { active, staged } = status();
      requireThat(!listeners.size && active === bundle.plan.base && (!staged || staged === snapshot.id), 'invalid_transition');
      if (!staged) {
        verify(snapshot);
        releases.stage(operator, scope, snapshot.id);
      }
      verify(snapshot);
      releases.promote(operator, scope, snapshot.id);
      return status();
    },
    admit: () => session(releases.admit(player, scope)),
    reviewRollback,
    rollback(approval) {
      const review = reviewRollback();
      requireThat(approval === review.digest, 'review_changed');
      return releases.rollback(operator, scope, review.expectedActive);
    },
    drain: artifact => releases.finishDrain(operator, scope, artifact),
    async close() {
      try { await Promise.all(Array.from(listeners, listener => listener.close())); }
      finally { listeners.clear(); host.close(); }
    },
  });
}
