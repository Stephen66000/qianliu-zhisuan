# Component retention decision

## Control API

The Git comparison from `ededb51c2a944cd939b7d9cbc402e3cfb2bfd9d6` (declared production overlay base) to main `fd7cd7053dcdc53d5c49e76c6060994f48ab6492` changes only five Worker source/test files. The Control Dockerfile copies root workspace manifests, the lockfile, tsconfig, VERSION, package manifests, packages, and apps/control-api; none of those tracked inputs changed between these commits. It does not copy Worker implementation files. The candidate adds the exact deployed parser bytes, one inert regression test file and release documentation. No entrypoint, runtime dependency, lockfile, migration, or Control route changes are introduced.

This establishes source-input equivalence of the Control runtime code with the declared base-plus-parser overlay, conditional on the base image having been built from its declared source without unrecorded modifications. It is not a binary reproducibility claim: mutable base image tags, installed package artifacts and effective deployment configuration have not been re-created or compared. The overlay receipt binds the old and new local image IDs; the recovered Dockerfile contains only FROM and COPY, no RUN.

Decision: retain the running Control image; no downgrade to plain main and no rebuild merely to change the label. An eventual rebuild can use this candidate after pinning its actual base/dependency artifacts, but is not necessary to deliver the same parser behavior now.

## Gateway

`2968765582278d6b386bd2d0b0f7fcc6667a29fd` to main changes 18 database-package files: two tests, a barrel export and dashboard/usage/operating-bill read-model implementations. Examples include splitting dashboard home read APIs, batched API cost aggregation for bill drafts, and an optional actionable-cost-gap count. `buildOperatingBillDraft` changes its internal return shape, with the operating-bill reader updated together; Gateway does not import that reader/draft. No database migration, schema model, gateway source, workspace lockfile, contracts, domain or config change occurs in that comparison.

`gateway-impact.json` records a TypeScript compiler symbol-resolution check starting at non-test, non-CLI Gateway modules. The 12 runtime database symbols resolve to unchanged code: connection construction, request ledger/settlement, resource pool, dispatch, Key/Grant quota, employee quota, runtime assurance, bill write barrier, quiescence gate and billing-rule matching. Following non-type named imports visits 127 files; none of the 18 changed database files is in that implementation closure. The barrel adds three dashboard exports; it does not change the Gateway-selected symbols. This is a targeted static dependency judgment, not a proof about every module-initialization side effect, dynamic import or production configuration.

Gateway type checking passed. Synthetic billing-evidence, attempt-usage-settlement and request-model-identity tests passed (21 tests across three files), without a database or Provider. Combined with the 51 discovery/parser tests, 72 targeted tests passed under Node 22.23.4. No test is claimed to validate the live business database or full production behavior.

Decision: retain the existing Gateway image. The observed shared-package delta does not require a Gateway rebuild for this parser-source consolidation. A release may legitimately compose these retained images; it must not claim all four contain the identical full source tree.

## Completion path

1. Commit this source candidate locally and record its revision outside its own tree. Keep all four production containers running.
2. Complete a server-local source/image receipt: verify the running parser hash and the existence of current/rollback image IDs; record each component's source, immutable local image identity, effective Compose references and the candidate mapping. Read allowlisted fields or hashes only, not Env or private configuration bodies.
3. Once those identity checks and existing health/UI acceptance are bound to the release record, register the retained-image composition as the unified release. This does not require container replacement or database migration. If identity evidence reveals an unrecorded difference, review only that difference before selecting any build/replacement.

The current work delivers source consolidation and targeted verification. Final production release registration and rollback-artifact availability checks remain distinct. Public registry pullability and full-stack same-source reproduction are not claimed.
