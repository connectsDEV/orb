import { randomUUID } from 'node:crypto';
import { requireThat } from '../../kit/release-policy.mjs';
import { reviewed } from './bundle.mjs';

const allow = condition => requireThat(condition, 'forbidden');
const label = text => typeof text === 'string' && /^[A-Za-z0-9][A-Za-z0-9 _-]{0,47}$/.test(text) && text === text.trim();
const credit = ({ id, title, author, license }) => ({ id, title, author, license });

function *ancestry(entry) {
  for (let item = entry; item; item = item.parent) yield item;
}

function listing(entry) {
  return { ...credit(entry), lineage: Array.from(ancestry(entry.parent), credit).reverse() };
}

// One private rehearsal. Only the host enrolls profiles and registers independently
// reviewed builds. Members receive neither the deployment nor the source bundle.
export function openCatalog() {
  const names = new Set(), members = new WeakMap(), entries = new Map(), artifacts = new Set();
  const drafts = new WeakMap(), reports = new Map();

  function visible(member, entry) {
    for (const item of ancestry(entry)) {
      if (!item.shared || item.owner.blocked.has(member.name) || member.blocked.has(item.author) ||
          item.deployment.status().active !== item.artifact) return false;
    }
    return Boolean(entry);
  }
  function lookup(member, id) {
    const entry = entries.get(id);
    allow(visible(member, entry));
    return entry;
  }
  function remove(entry) {
    // Descendants cannot be republished without the licensed ancestor. Keep
    // only the artifact tombstone so the same build cannot be relisted.
    for (const item of entries.values()) {
      if (ancestry(item).some(source => source === entry)) {
        item.shared = false;
        entries.delete(item.id);
        reports.delete(item.id);
      }
    }
  }
  function join(member, entry) {
    const ticket = entry.deployment.admit();
    if (ticket.artifact !== entry.artifact) {
      ticket.end();
      allow(false);
    }
    return Object.freeze({
      read(path) {
        lookup(member, entry.id);
        return ticket.read(path);
      },
      end: ticket.end,
    });
  }
  function remix(member, id) {
    const entry = lookup(member, id);
    allow(entry.license);
    const session = join(member, entry);
    try {
      const files = Object.create(null);
      for (const path of entry.publicPaths) files[path] = session.read(path);
      const draft = Object.freeze({ files, source: listing(entry) });
      drafts.set(draft, { member, id });
      return draft;
    } finally { session.end(); }
  }
  function enroll(name) {
    requireThat(label(name) && !names.has(name), 'invalid_profile');
    const member = { name, blocked: new Set() };
    function own(id) {
      const entry = entries.get(id);
      allow(entry?.owner === member);
      return entry;
    }
    const access = Object.freeze({
      share(id) { own(id).shared = true; },
      withdraw(id) { own(id).shared = false; },
      remove(id) { remove(own(id)); },
      discover() {
        const result = [];
        for (const entry of entries.values()) {
          if (visible(member, entry)) result.push(listing(entry));
        }
        return result;
      },
      join: id => join(member, lookup(member, id)),
      remix: id => remix(member, id),
      block(author) {
        allow(names.has(author) && author !== name);
        member.blocked.add(author);
      },
      report(id) {
        lookup(member, id);
        if (!reports.has(id)) reports.set(id, new Set());
        reports.get(id).add(name);
      },
    });
    names.add(name);
    members.set(access, member);
    return access;
  }
  function register(access, { deployment, bundle, digest }, { title, license = null, from }) {
    const owner = members.get(access);
    allow(owner && label(title) && (license === null || license === 'CC-BY-4.0'));
    let parent;
    if (from !== undefined) {
      const grant = drafts.get(from);
      allow(grant?.member === owner);
      parent = lookup(owner, grant.id);
    }
    reviewed(bundle, digest);
    const { id: artifact, manifest } = bundle.plan.snapshot;
    allow(!artifacts.has(artifact) && deployment.status().active === artifact);
    const publicPaths = manifest.files.filter(file => file.visibility === 'public').map(file => file.path);
    const id = randomUUID();
    entries.set(id, { id, owner, title, author: owner.name, license, deployment, artifact, publicPaths,
      shared: false, parent });
    artifacts.add(artifact);
    drafts.delete(from);
    return id;
  }
  return Object.freeze({ enroll, register,
    reports: () => [...reports].flatMap(([id, names]) => [...names].map(reporter => ({ id, reporter }))),
    takedown(id) { allow(entries.has(id)); remove(entries.get(id)); },
  });
}
