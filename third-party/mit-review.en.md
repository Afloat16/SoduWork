# Source licensing and review boundaries

[简体中文](mit-review.md) · **English** · [Third-party materials](README.md)

The root [MITNC-1.0 license](../LICENSE) uses [the upstream template](https://github.com/the-shop/mitnc/blob/c60939f0d38bcd3368c16680de33d2cf96adb87a/LICENSE) with MDiRi as the copyright holder. It covers only material MDiRi can license under these terms. See [NOTICE.md](../NOTICE.md) for existing MIT grants and exceptions. This review does not provide legal clearance.

## Project and third-party material

- Preserve original third-party copyright and license notices, including any separate terms for bundled assets.
- Retained MIT, BSD-3-Clause, Apache-2.0 and CC0 material remains subject to its original terms. DOMPurify retains its dual-license header and original Apache-2.0 text; the inventory records that licensing option.
- Copyright permission for an icon collection does not grant trademark rights. API compatibility names, model names and service names do not imply affiliation or endorsement.
- Bundled skill scope is documented in `skills/THIRD-PARTY.md`. Do not copy commercial skills, account configuration or model weights from a developer machine.

## Reproducible checks

`source-files.json` records vendored source, artwork, provenance and license files. Checks cover original notices, exact file hashes, new files in protected directories and symbolic links. CRLF/LF conversion alone does not change text hashes.

```sh
node tools/check-third-party.cjs
node --test tools/check-source-provenance.test.cjs client/tests/third-party-notices.test.cjs
```

Review origin, original terms, local changes and applicable obligations before changing hashes. A matching hash verifies consistency with the record. It cannot establish ownership or grant permission to relicense the material. Package-manager dependencies, project-owned images and final installers need separate review. This inventory is not a complete SBOM.

Both npm lockfiles use only HTTPS downloads from the official `registry.npmjs.org` with integrity hashes and exact resolved versions. Private registries, credential-bearing URLs, local links and missing integrity records are rejected. Declared license identifiers do not substitute for original permission.

The `dnspython 2.9.2` wheel includes the original ISC notice. Its text matches the notice at the release provenance commit and the recorded hash. Runner builds include the reviewed text and verify the installed version and notice hash. Review the upstream notice again when upgrading this dependency. Final runtime dependencies still require artifact-level checks.

## Source launches and local validation builds

Ordinary source launches remain available. Reading or switching model configuration does not automatically submit inference requests. Model calls start when a user sends a message or runs a task.

`public-release.json` retains unresolved binary-distribution items: original dependency permission, Windows shell corresponding-source archives and final platform artifact inventories. While `tools/distribution/PUBLIC-SOURCE.json` sets `sourceOnly: true` or any item is unresolved, an ordinary installer build stops.

To validate an installer locally before those items are resolved, build explicitly as follows. This does not grant public distribution rights:

```powershell
$env:SODUWORK_INTERNAL_BUILD = '1'
cd client
npm run build
```

```sh
cd client
SODUWORK_INTERNAL_BUILD=1 npm run build:linux
```

Validation builds retain every blocker and write `internalOnly: true` and `publicDistributionAllowed: false` to `third-party/inventory/distribution-review.json`. No pending item becomes resolved as a result.
