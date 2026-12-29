import { ProjectError } from '../../kit/project.mjs';
import { ReleaseError } from '../../kit/release-policy.mjs';
import { captureBundle, openDeployment } from './index.mjs';

async function command([action, target, directory, ...args]) {
  const digest = action === 'plan' ? undefined : args.shift();
  const priorDirectory = args.shift();
  const priorDigest = action === 'preview' ? args.shift() : undefined;
  if (!['plan', 'pack', 'preview'].includes(action) || !directory || args.length ||
      (action !== 'plan' && !digest) || (action === 'preview' && priorDirectory && !priorDigest)) {
    throw new ProjectError('Use plan|pack|preview self|cloudflare DIRECTORY [DIGEST] [PRIOR_DIRECTORY [PRIOR_DIGEST]]');
  }
  const prior = priorDirectory ? await captureBundle(priorDirectory, target) : undefined;
  const bundle = await captureBundle(directory, target, prior);
  if (action === 'plan') return console.log(JSON.stringify({ plan: bundle.plan, digest: bundle.digest }, null, 2));
  if (action === 'pack') return process.stdout.write(bundle.archive(digest));
  if (digest !== bundle.digest) throw new ReleaseError('review_changed');
  const host = openDeployment(prior ?? bundle);
  try {
    if (prior) {
      host.build(prior, priorDigest);
      host.activate(prior, priorDigest);
    }
    host.build(bundle, digest);
    const preview = await host.preview(bundle);
    console.log(JSON.stringify({ target, artifact: bundle.plan.snapshot.id, url: preview.url, mode: 'local-inert' }));
    await new Promise(resolve => {
      const timer = setTimeout(resolve, bundle.plan.localCapacity.ticketMs);
      process.once('SIGINT', () => { clearTimeout(timer); resolve(); });
    });
  } finally { await host.close(); }
}

if (import.meta.main) {
  try { await command(process.argv.slice(2)); }
  catch (error) {
    if (!(error instanceof ReleaseError || error instanceof ProjectError)) throw error;
    console.error(error.message);
    process.exitCode = 1;
  }
}
