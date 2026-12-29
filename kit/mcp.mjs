import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import { validateView } from '@bagle/game-kit/client';
import { doctor, template, verifyExample } from './author.mjs';
import { bindProject, ProjectError, releaseTargets } from './project.mjs';
import { previewStatus } from './preview.mjs';

const empty = z.strictObject({});
const view = z.strictObject({
  seat: z.number().int().min(1).max(7),
  choices: z.array(z.enum(['skip', 'seat-1', 'seat-2', 'seat-3', 'seat-4', 'seat-5', 'seat-6', 'seat-7'])).min(1).max(7),
  observations: z.array(z.string().max(512)).max(128),
});

const target = z.enum(releaseTargets);
const id = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const path = z.string().min(1).max(160);
const positive = z.number().int().positive();
const noItems = z.array(z.never()).length(0);
const scope = z.strictObject({ tenantId: id, gameId: id });
const listedFile = z.strictObject({ path, visibility: z.enum(['public', 'server']) });
const file = listedFile.extend({ bytes: positive, sha256 });
const files = z.array(file).max(128);
const snapshot = z.strictObject({
  target, scope,
  definition: z.strictObject({ runtime: z.enum(['tenant-vm', 'managed-js']), entry: path, preview: path }),
  manifest: z.strictObject({ version: sha256, files, dependencies: noItems }),
  id: sha256,
});
const projectOutput = z.strictObject({
  status: z.enum(['proposed', 'inspected']),
  descriptor: z.strictObject({
    protocol: z.literal('bagle/room/v2'), scope: scope.nullable(), entry: path, preview: path,
    files: z.array(listedFile).max(128), base: snapshot.nullable(),
  }),
  files,
});
const planOutput = z.strictObject({
  status: z.literal('unsigned'), snapshot, reviewId: sha256, base: sha256.nullable(), rollback: sha256.nullable(),
  changes: z.strictObject({
    files: z.array(z.strictObject({ before: file.nullable(), after: file.nullable() })).max(256),
    dependencies: noItems,
  }),
  requirements: z.strictObject({
    status: z.literal('isolation_unavailable'),
    build: z.strictObject({
      isolation: z.literal('ephemeral-vm'), readOnlyInputs: z.literal(true), reviewedDependencyClosure: z.literal(true),
      disableLifecycleScripts: z.literal(true), network: z.literal('none'), credentials: z.literal('none'),
      boundedWorkspaceAndExecution: z.literal(true),
    }),
    invocation: z.strictObject({
      isolation: z.enum(['dynamic-worker', 'per-tenant-vm']), dedicatedNativeSimulation: z.literal(false),
      bindings: noItems, globalOutbound: z.null(), subRequests: z.literal(0),
      cpuMs: positive, memoryBytes: positive, storageBytes: positive, requestBytes: positive,
      requestsPerWindow: positive, windowMs: positive, maxConcurrent: positive,
    }),
  }),
});

function result(value) {
  return { structuredContent: value, content: [{ type: 'text', text: JSON.stringify(value) }] };
}

function createServer(project) {
  const server = new McpServer({ name: 'bagle-game-kit', version: '0.1.0' });
  function register(name, description, inputSchema, operation) {
    server.registerTool(name, {
      description, inputSchema, annotations: { readOnlyHint: true, openWorldHint: false },
    }, async args => result(await operation(args)));
  }
  register('kit_doctor', 'Check local Node, the public proof parameters and local prover availability. No network or wallet checks.', empty, doctor);
  register('kit_template', 'Read the packaged Council starter for the plurality-7-v1 rules.', z.strictObject({ rules: z.literal('plurality-7-v1') }), template);
  register('kit_check_view', 'Check legal choice identifiers and observation sizes. Supply only public observations; this does not redact data.', view, input => {
    validateView(input);
    return { valid: true };
  });
  register('kit_verify_example', 'Verify the pinned public Council example locally. Does not check ledger inclusion.', empty, verifyExample);
  if (project) {
    function registerProject(name, description, inputSchema, outputSchema, operation) {
      server.registerTool(name, {
        description, inputSchema, outputSchema, annotations: { readOnlyHint: true, openWorldHint: false },
      }, async (input, ctx) => {
        try {
          return result(await operation(input, { signal: ctx.mcpReq.signal }));
        } catch (error) {
          const text = error instanceof ProjectError ? error.message : 'Project operation failed.';
          return { isError: true, content: [{ type: 'text', text }] };
        }
      });
    }
    registerProject('kit_project',
      'Inspect the bound trusted project without running or writing files. For a proposal, set tenantId and gameId, list other required built assets, and explicitly save the reviewed descriptor as bagle.json.',
      empty, projectOutput, (_, options) => project.inspect(options));
    registerProject('kit_preview_status',
      'Observe the developer’s local static preview against the current project bytes. Does not start, stop, open or approve a preview.',
      empty, z.strictObject({ status: z.enum(['unconfigured', 'stopped', 'running', 'stale', 'unavailable']) }),
      (_, options) => previewStatus(project, options));
    registerProject('kit_release_plan',
      'Compare an unsigned release for the bound project. Does not build, preview or deploy. Rollback identifies a prior reviewed snapshot only.',
      z.strictObject({ target }), planOutput, ({ target }, options) => project.plan(target, options));
  }
  return server;
}

export async function serve(directory) {
  const project = directory === undefined ? undefined : await bindProject(directory);
  return serveStdio(() => createServer(project), {
    transport: new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 512 * 1024 }),
    onerror: error => console.error(`bagle-kit mcp: ${project ? 'protocol error' : error.message}`),
  });
}
