# Orbit — private contributor index

## Start with the task

- **Product work:** [Bagle Game Kit — Build, deploy, operate and monetize multiplayer games with your coding agent](https://github.com/brianzilla/orbit/issues/50). Start with the creator’s own game, not a showcase. See the [workflow comparisons](https://github.com/brianzilla/orbit/issues/71), [Stellar exercises](https://github.com/brianzilla/orbit/issues/113) and [qualification audit](https://github.com/brianzilla/orbit/issues/135).
- **Contest only:** [Bagle Game Kit — Verify the private Full Orbit entry](https://github.com/brianzilla/orbit/issues/1). Platform results do not automatically qualify for submission.
- **Shipyard:** the selected map’s Destination and Notes are the tracker instructions and Wayfinding operations. Check live issues, comments, owners, native parents and blockers across all pages. [Project 5](https://github.com/users/brianzilla/projects/5) is a view, not a queue. Planning, examples and old approvals grant no new implementation, external operation, spending or publication rights.

## Find the contract

- [README](README.md) separates product goals from shipped behavior and the historical Ship runbook. [Glossary](GLOSSARY.md) defines roles and authority. [Harness decision](docs/adr/0001-public-harness-interface.md) applies to first-party integrations too.
- [Kit manual](kit/README.md) and [installed coding skill](kit/skills/bagle-game-kit/SKILL.md) describe the supported author path. Check [client](kit/client.d.ts) and [server](kit/server.d.ts) types before proposing an integration. [Night Council](kit/examples/council/) is a starter; [Detention](examples/detention/) is the Orbit snapshot, not permission to change upstream.
- [Native code](src/) and [tests](tests/) cover the .NET contracts. For sponsorship and verification, follow [rooms](tools/rooms/), [metering](tools/sponsor/), [Stellar evidence](tools/stellar/) and [contracts](contracts/). Separate local fixtures, confirmed game effects and independently corroborated settlement.

## Find research without switching branches

[`.agents/context/`](.agents/context/) holds dated background, not current instructions. Numbering gaps are intentional. Read only the relevant topic:

- **Briefs and precedents:** 01, 03–04, 06–07, 14. **Metering and Stellar:** 12–13, 15–16.
- **Game and agent design:** 17–21. **Agent packaging:** 22–23. **Superseded sequencing:** [24](.agents/context/24-bagle-direction.md).
- **Early Mintern proposals, .NET feasibility, YC and SCF research:** [archived context 00, 02, 05, 08–11](https://github.com/brianzilla/orbit/tree/59b0034d7a54f073f53dafb7e89f4fea2ce51234/.agents/context). `00-start-here.md` is historical, not the entry point.
- **Browser candidates and kit boundaries:** [restricted context 25–26](https://github.com/brianzilla/orbit/tree/90254dddc2cc0ce8826b0bc1e1afd3ddea484b39/.agents/context). Keep private; do not export.

For other studies, follow the owning issue’s evidence links first. Local refs can be incomplete. Discover remote checkpoints with `git ls-remote origin 'refs/heads/research/*' 'refs/heads/prototype/*' 'refs/tags/archive/*'`. Read a fetched file with `git show <ref>:<path>` or use the pinned GitHub link.

## Preserve evidence

- Keep durable, reviewed context on `main`. For exploratory work use `research/<topic>` or `prototype/<topic>`. Before retiring a branch, review sensitive material and rights, preserve an authorized private checkpoint with an annotated `archive/<kind>/<topic>-<date>` tag, verify its remote commit, and link that commit and findings from the owning issue. Never merge a study just to keep it searchable.
- `artifacts/` is ignored local output, not an archive. Keep irreplaceable evidence in approved private storage with revision, digest and retrieval link. Keep credentials, unredacted participant data and signing material out of Git and issues.
- If files are missing, check `git status --short --ignored=matching` and `git check-ignore -v -- <path>`. Never hide project notes in `.git/info/exclude` or global ignores to get a clean status.
- [Release tooling](tools/release/) selects files by profile. Keep this index, private context and tracker links out of exports. Test boundary changes with `node --test tools/release/source.test.mjs`.
