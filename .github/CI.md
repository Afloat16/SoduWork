# GitHub workflows and checks

[Documentation](../docs/README.md)

Workflow documentation, release procedures, issue forms and the pull request template are maintained in English. Security reports follow the [security policy](../SECURITY.md); do not disclose exploitable details in a public issue.

`workflows/ci.yml` checks source boundaries, documentation, frontend builds, client contracts, backend offline checks, and isolated startup on Windows, macOS, and Linux. The Windows startup job requires a non-system-drive `RUNNER_TEMP`, runs the native Electron desktop with a fresh instance there, and verifies npm, pip and Electron cache files inside that instance. macOS and Linux run HTTP startup acceptance. These checks do not prove native desktop acceptance on other platforms, native Keychain behavior, Docker deployment, provider OAuth, or real-model execution; those need separate environments and evidence.

The Runner compatibility matrix runs strict TLS and execution-host cleanup regressions on Windows, macOS, and Linux. It also freezes the production network modules and checks real loopback HTTPS with synthetic certificates. This covers packaged native trust verifiers, exclusive CA overrides and certificate rejection, without changing machine trust stores or contacting real model services. It does not replace full native desktop package acceptance.

The same three-platform matrix checks Agent discovery, npm installation identity, the final Node command and child environment, and DeepSeek native dependency layouts. It includes synthetic filesystem cases and real Node subprocesses where Node is available. Rosetta and differing libc identities are also simulated.

`workflows/security.yml` runs the [pinned local secret scanner](../tools/security/README.md) on the current source inventory, including tests. It does not scan private development history. Before publication, use a verified source export or squash the reviewed source into the public branch without private history.

Ordinary checks use read-only permissions, do not persist checkout credentials, and pin actions to reviewed commit SHAs. Branch pushes and pull requests run without release or production credentials. Push checks run on maintenance branches matching `release/**` or `release[0-9]*`. Tags are excluded. PRs touching only the contributor guide allowlist run documentation and inventory checks plus the secret and dependency scan. Unknown paths and mixed changes take the full route. Three backend shards share the release test inventory. Windows and Linux each run two unit-test shards and two Electron jobs. The Electron jobs split the runtime catalog by index. The group containing Pi also tests legacy history. macOS runs the full Electron scenario without a shard argument. When an installer uses an older commit, each operating system runs the entire catalog once because older scripts may ignore shard arguments. The full source verdict requires every matrix member to pass. The npm cache stores downloads keyed by the component lockfile. Every job still installs its dependencies with `npm ci`.

Run `python3 tools/github/check_plan.py --local origin/release/1.15.x` (Python 3.12) before pushing. New PRs report overlapping paths among recent open PRs against the same base. Refresh a stale PR against its base and verify the resulting merge tree. Repositories migrating required checks can select **Source checks verdict** and require branches to be up to date after the first successful PR run. Review existing required check names before switching. See [GitHub's secure-use guidance](https://docs.github.com/en/actions/reference/security/secure-use).

`workflows/release.yml` builds Client and Hub together (or a diagnostic component subset) with shared quality checks and immutable candidates. Its rolling draft check and final draft upload job have release write access. The default branch's `workflows/schedule-drafts.yml` checks protected maintenance branches every two hours and requests a combined build when a rolling draft needs refreshing. Both workflows keep releases in draft. Client and Hub builds require the distribution scope, third-party release evidence and Client upgrade baselines to pass preflight. See [release setup and boundaries](RELEASE.md).

Dependabot proposes updates for GitHub Actions, the application and JavaScript lint lockfiles, and backend pip requirements. Review dependency changes, license evidence and secret exceptions together. Ordinary PRs use Git's file inventory and do not maintain a source manifest. Source exports generate their own manifests from committed archive bytes; archive integrity tests remain part of CI.

These workflows must run in the target GitHub repository before their platform results can be claimed. Local Windows checks do not constitute a successful GitHub Actions run.

Runner dialogue regression checks follow the shared public model-error guidance.
