# Private platform source rehearsal

Use the reviewed checkout, Git, Node 26.13.1 and npm 12.2.3. Choose the full
commit ID of a revision containing this exporter. The source command reads
committed Git blobs, not working-tree application files; its own code and
policies must match the revision. Use new output directories outside the
checkout. For example, from the source root:

```sh
node tools/release/source.mjs stage-platform REVISION ../platform-a
node tools/release/source.mjs stage-platform REVISION ../platform-b
node tools/release/source.mjs verify-platform REVISION ../platform-a
node tools/release/source.mjs verify-platform REVISION ../platform-b
```

Compare the two ZIPs, detached checksums and manifests byte for byte. Each
manifest records the revision, archive digest, source paths, Git blob IDs,
modes, byte counts, SHA-256 digests and npm package inventories. The archive
contains only reviewed source inputs and pinned local fixtures. It has no
private captures, live receipt, witnesses or signing secrets. The synthetic
native and Stellar fixtures and the Kit's pinned **local** receipt and proof
parameters are not live evidence.

## Check a private npm package

Extract a verified ZIP into a new directory (for example `../platform-unpack`).
A package with `mode: pack-check` in the source manifest has a reviewed npm
inventory. A package with `mode: source-only` has no such claim. Do not install
dependencies or add generated files to this unpack for this check.

Create a new private pack output directory outside the unpack. From the specific
package root in the unpack (for example `platform/room`), run:

```sh
npm pack --offline --ignore-scripts --json --pack-destination ABSOLUTE_PACK_DIR > ABSOLUTE_PACK_DIR/pack.json
```

The output must contain exactly `pack.json` (UTF-8) and its reported tarball.
Back in the original source checkout, run:

```sh
node tools/release/source.mjs verify-platform-pack REVISION ../platform-a ../platform-unpack platform/room ABSOLUTE_PACK_DIR
```

The command verifies the source outputs, the full unpack, package entry points
(including conditional exports and type declarations), the npm report and
actual tarball contents. It prints the tarball SHA-256. Use a separate output
directory for each package. This check does not install or run the package,
test a binding, build a native binary, deploy, check a ledger or grant rights.
Do not publish any output.

## Review inventory changes

Add new platform source files by exact tracked path in `platform-policy.mjs`.
Review the files and their reference closure, including locks, licenses and
notice files. Do not add a directory glob, private checkout references, operator
files or captures. If source needs a URL exception, review the exact URL in
that particular file. To enroll another npm package for pack checks, also name
its root in `packRoots` and supply an explicit `files` list and all of its entry
points in committed source. Directory members in npm's `files` list can only
come from the reviewed source inventory; they do not admit new source files.
