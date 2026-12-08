# Artidor — AGENTS.md

## 1. Mission and Engineering Priorities

Artidor is a cross-platform, local-first video editing application with a shared Rust-based domain and media-processing core.

The core is the durable product architecture. Frontends are replaceable presentation and platform-integration layers.

Engineering priorities:

1. Correctness, project integrity, and non-destructive editing.
2. Reliable media processing and measured interactive performance.
3. User experience, accessibility, and cross-platform consistency.
4. Maintainability, security, and architectural quality.

Security, privacy, and data integrity are mandatory constraints throughout.

Never compromise saved projects, original media, export correctness, or user privacy to achieve apparent performance or development speed.

MUST denotes mandatory requirements. SHOULD denotes expected practices requiring justification when not followed.

## 2. Repository Discovery and Instructions

Before modifying code:

- Inspect the current branch, commit, staged and unstaged changes.
- Read the root AGENTS.md and applicable nested instructions.
- Inspect Cargo workspace membership, manifests, lockfiles, frontend package manifests, and actual build scripts.
- Read existing architecture documents and relevant tests.
- Consult RULES.md, HARNESS.md, PERMISSIONS.md, SECURITY.md, CODEOWNERS, and related instructions when present.
- Inspect current CI workflows and supported platform requirements.
- Read existing UI components before extending or overriding their behavior.

Do not assume README descriptions establish current implementation completeness.

This repository may be undergoing Rust migration. Establish which behavior is genuinely implemented in Rust and which remains in frontend code before changing boundaries.

Preserve existing contracts unless deliberately changing them.

Do not invent directory names, crate names, commands, or configuration options.

## 3. Autonomous Engineering Workflow

For each implementation task:

1. Understand the user requirement.
2. Inspect actual implementation.
3. Establish correctness and performance baselines.
4. Reproduce defects where practical.
5. Research uncertain or high-risk decisions.
6. Identify the root cause.
7. Implement the smallest complete solution.
8. Add meaningful regression coverage.
9. Validate native and frontend contracts.
10. Validate media output where applicable.
11. Measure performance where relevant.
12. Perform scoped automatic refactoring.
13. Review the complete diff.
14. Automatically update README and affected documentation.
15. Run mandatory verification.
16. Commit and integrate under the authorized workflow.
17. Report evidence and unresolved limitations.

Do not replace implementation with plans, mocks, placeholder controls, or speculative documentation.

Proceed autonomously with authorized reversible work.

After three materially identical failures, document the blocker and change the diagnostic approach.

## 4. Rust-First Architecture

The existing migration direction is mandatory:

**Business logic belongs in Rust. UI logic belongs in application shells.**

### `rust/`

Rust is the canonical home for portable domain logic and media-processing algorithms.

Appropriate responsibilities include:

- Project and timeline models.
- Editing operations.
- Time and frame calculations.
- Track and clip semantics.
- Keyframe interpolation.
- Effect parameters.
- Masks and transformations.
- Compositing.
- Audio processing.
- Media-processing policies.
- Serialization.
- Validation.
- Undo and redo semantics.
- Export planning.
- Shared operation contracts.
- Platform-independent algorithms.

Do not introduce React components, frontend hooks, browser-specific state, or desktop-widget implementation into portable Rust domain crates.

Platform-specific Rust adapters may exist where necessary, but dependencies must remain isolated.

### `apps/`

Application shells own:

- Visual presentation.
- Interaction.
- Accessibility.
- Input handling.
- Platform-specific integration.
- View state.
- User-facing feedback.
- Calls into the shared core.

The documented web application uses Next.js, React, and TypeScript. The documented desktop direction uses GPUI.

Verify the actual status of each app before claiming support.

Do not duplicate canonical timeline, effects, validation, or editing semantics between frontend applications.

Browser-only and desktop-only APIs belong behind appropriate platform boundaries.

### Migration discipline

Migrate existing frontend domain logic incrementally.

For each migration:

1. Characterize current intended behavior.
2. Identify existing defects separately.
3. Add regression coverage.
4. Implement the canonical Rust operation.
5. Expose a typed frontend contract.
6. Integrate the frontend.
7. Compare outputs.
8. Remove superseded logic only after verifying all callers.

Do not remove existing capabilities merely to increase the percentage of Rust code.

Do not blindly translate poor frontend architecture into Rust.

Do not retain two conflicting authoritative implementations after migration.

## 5. Domain Ownership and Architecture

Maintain explicit acyclic dependency boundaries.

Separate:

- Domain state.
- Media algorithms.
- Rendering implementation.
- Persistence.
- Platform integrations.
- Transport and external services.
- UI presentation.

Use a single authoritative project state.

Transient UI state may remain frontend-local, but it must not become a competing project model.

Expose stable, narrow, typed operation contracts.

Do not introduce unnecessary abstraction frameworks or service layers.

New abstractions require an actual responsibility, variation point, or testability benefit.

Significant architecture changes require documented context, alternatives, decision, consequences, and verification.

## 6. Clean Code and SOLID

All handwritten code must be valid, readable, maintainable, cohesive, testable, and consistent with the repository's language conventions.

Apply:

- SOLID according to Rust and TypeScript capabilities.
- DRY for shared knowledge.
- KISS.
- YAGNI.
- Information hiding.
- High cohesion.
- Low coupling.
- Explicit ownership.
- Composition.
- Predictable error contracts.

Do not force inheritance-based design onto Rust.

Prefer focused modules, structs, enums, traits, and functions with meaningful contracts.

Use traits when polymorphism or dependency boundaries provide a demonstrated benefit.

Avoid excessive generics, speculative abstractions, unnecessary trait objects, and gratuitous indirection.

Use domain-specific naming and explicit units.

Comments should explain invariants, mathematical assumptions, media-format semantics, ownership, and non-obvious design decisions.

Never add verbose comments that merely paraphrase code.

## 7. Automatic Refactoring and File Geometry

Every implementation task includes a scoped maintainability review.

Automatically detect and safely correct:

- Dead code and unused imports.
- Unreachable branches.
- Duplicate domain logic.
- Redundant React hooks and wrappers.
- Obsolete Rust modules.
- Stale bridge bindings.
- Unnecessary allocations and clones.
- Excessive nesting.
- Oversized files and components.
- Circular dependencies.
- Unused configuration.
- Obsolete fixtures.
- Misleading documentation.

Preserve behavior during refactoring unless correcting a demonstrated defect.

Do not perform unrelated mass rewrites.

### Proposed source geometry policy

- Prefer handwritten files below 500 lines.
- Review cohesion above 500 lines.
- Explicitly assess decomposition above 1,000 lines.
- Avoid new handwritten source files above 2,000 lines.
- Treat existing oversized source as incremental refactoring candidates.
- Permit documented exceptions for generated bindings, machine-generated tables, fixtures, and naturally cohesive specialized kernels.

Enforce limits through tested tooling after reviewing the actual repository baseline.

Do not claim a line-cap gate already exists if it has not been implemented.

Never create meaningless forwarding files or split components arbitrarily to satisfy line counts.

### Directory hygiene

Remove obsolete files, directories, dependencies, and generated outputs only after confirming they have no build, runtime, deployment, fixture, or user-data responsibility.

Preserve local projects and user media.

## 8. Anti-Hardcoding and Canonical Configuration

Avoid unexplained hardcoded:

- Frame rates.
- Sample rates.
- Resolution limits.
- Bitrates.
- Time units.
- Color coefficients.
- Effect defaults.
- Timeline limits.
- AI model identifiers.
- Provider endpoints.
- Storage paths.
- Error messages.
- Feature capabilities.
- Credentials.
- Expected test outputs.

Use typed domain values, verified constants, centralized schemas, capability discovery, and validated configuration.

Fixed values required by standards may be named constants with appropriate provenance.

Do not make every literal configurable.

Use canonical effect definitions, operation schemas, and generated bindings where appropriate.

Do not maintain duplicate definitions across Rust, TypeScript, and desktop applications.

## 9. Rust Engineering and Memory Safety

Follow the actual Rust toolchain, edition, workspace conventions, and applicable Rust API Guidelines.

Prefer safe Rust.

Use ownership and borrowing deliberately.

Avoid:

- Unnecessary cloning.
- Unbounded collections.
- Excessive reference counting.
- Blocking operations on interactive paths.
- Hidden global state.
- Unchecked indexing of external input.
- Panic-based handling of ordinary operational errors.

Use typed error propagation and actionable diagnostics.

Represent invalid states through appropriate domain types rather than scattered boolean combinations.

### Unsafe Rust

Unsafe code requires a demonstrated need.

Each unsafe boundary must:

- Document the safety invariant.
- Minimize unsafe scope.
- Validate pointer, length, alignment, lifetime, and ownership requirements.
- Provide a safe external contract where practical.
- Receive targeted verification.

Do not use unsafe Rust merely to silence borrow-checker errors.

Apply Miri, sanitizers, fuzzing, or other suitable tools where supported.

Never claim dynamic memory-safety verification without executing the tool.

### FFI

Treat every FFI boundary as a trust and lifetime boundary.

Validate buffers, conversions, error codes, ownership transfer, thread affinity, and resource destruction.

Do not expose implementation-specific unsafe state through public frontend contracts.

## 10. WebAssembly and Frontend Bridge

Keep portable business logic in Rust and expose narrow typed APIs.

Use the repository's actual binding-generation mechanism.

Do not manually modify generated bindings when the source or generator should be changed.

Maintain compatibility across Rust, WASM, and native interfaces.

Validate external inputs at the authoritative Rust boundary.

Avoid unnecessarily transferring large media buffers across JavaScript–WASM boundaries.

Measure serialization overhead and copies.

Use suitable bulk operations instead of excessive fine-grained bridge calls.

Release WASM-backed resources according to verified ownership contracts.

Handle initialization, failure, cancellation, unsupported capabilities, and worker lifecycle explicitly.

Verify the production WASM build, not merely native Rust compilation.

Do not claim a browser feature is supported based solely on successful compilation.

## 11. Timeline, Timecode, and Numerical Correctness

Media timing is a correctness-critical subsystem.

Use explicit time units and rational or integer-based representations where appropriate.

Do not represent authoritative frame calculations through repeated floating-point accumulation.

Correctly distinguish:

- Project time.
- Source-media time.
- Clip-local time.
- Decode timestamps.
- Presentation timestamps.
- Frame indices.
- Audio sample positions.

Verify relevant behavior for:

- Fractional frame rates.
- Variable frame-rate media.
- Seeking.
- Trimming.
- Splitting.
- Moving clips.
- Playback-rate changes.
- Reverse playback where supported.
- Timeline boundaries.
- Gaps and overlaps.
- Transitions.
- Nested composition where supported.
- Long-duration projects.

Do not assume timestamps always begin at zero or advance uniformly.

Preserve correct rounding and interval semantics.

Document frame-boundary decisions and validate them with independently derived test vectors.

Timecode presentation and internal timestamp representation must remain distinct.

Use applicable SMPTE specifications when implementing standardized timecode features.

## 12. Non-Destructive Editing and Project Integrity

Never overwrite original imported media during normal editing.

Use a canonical project model that references source assets and describes editing operations.

Ensure edits can be validated, saved, restored, and undone where supported.

Operations must preserve project invariants even when they fail.

Implement atomic or crash-consistent project updates where supported.

Do not leave partially applied editing operations.

Maintain appropriate undo/redo semantics.

Coalesce high-frequency interaction events only when it preserves user-visible behavior.

Test:

- Undo and redo round trips.
- Save and reload.
- Missing source media.
- Interrupted saves.
- Failed edits.
- Corrupted project files.
- Schema migration.
- Unexpected shutdown.
- Large projects.

Persistence migrations require compatibility analysis, fixture tests, and a recovery strategy.

Do not destructively migrate user projects during testing.

## 13. Video Decoding and Encoding

Use established media libraries and platform APIs rather than reinventing codecs without a justified requirement.

Verify actual format capabilities.

Inspect the relevant WebCodecs specification and browser support for browser decoding and encoding.

Handle:

- Codec configuration.
- Unsupported formats.
- Keyframes.
- Presentation and decode ordering.
- Seeking and decoder reset.
- End-of-stream flushing.
- Backpressure.
- Cancellation.
- Malformed inputs.
- Resource cleanup.

Do not assume file extension establishes valid media content.

Do not infer support from the availability of a codec identifier alone.

Use capability detection and actionable errors.

Never silently reduce export quality or substitute codecs without communicating the change.

Check codec, library, and distribution licensing when changing media dependencies.

## 14. Rendering, Compositing, and Color

Use the shared Rust rendering architecture and verified GPU backend contracts.

Where wgpu is used, maintain clear resource ownership and device lifecycle.

Ensure preview and export use equivalent documented rendering semantics where practical.

Test:

- Layer ordering.
- Transform composition.
- Cropping.
- Masks.
- Opacity.
- Blend modes.
- Keyframes.
- Effects.
- Texture sampling.
- Aspect ratios.
- Resolution changes.
- Edge pixels.
- Alpha representation.
- Color conversion.

Do not confuse encoded color values with linear-light values.

Explicitly define relevant color spaces, transfer functions, primaries, ranges, and alpha conventions.

Use applicable standards such as ITU-R BT.709, BT.2020, or BT.2100 when implementing corresponding formats.

Do not claim HDR or color-management support without actual end-to-end verification.

Golden-image tests must use appropriate independently justified tolerances.

Never expand image tolerances merely to hide rendering regressions.

## 15. GPU Engineering

Validate shaders and GPU pipelines.

Reuse resources where measurements justify it.

Avoid:

- Unnecessary texture uploads.
- Redundant pipeline creation.
- Unbounded GPU caches.
- Excessive readbacks.
- Per-frame resource churn.
- Blocking the UI on GPU completion.
- Incorrect texture usage or alignment.
- Resource lifetime violations.

Handle device loss and unsupported backend capabilities.

Maintain bounded GPU memory use.

Provide appropriate fallback or a truthful unsupported-capability error.

Verify actual rendering on supported hardware and platforms.

Successful shader compilation alone does not establish visual correctness.

## 16. Audio and A/V Synchronization

Maintain explicit audio sample-rate, channel-layout, and timestamp semantics.

Use verified resampling and mixing algorithms.

Prevent avoidable clipping, discontinuities, drift, and incorrect channel mapping.

Do not introduce blocking allocation-heavy work into real-time audio callbacks.

Validate:

- Silence and empty tracks.
- Multiple overlapping tracks.
- Volume automation.
- Fades.
- Resampling.
- Seeking.
- Playback-rate changes.
- Long-duration synchronization.
- Exported audio and video alignment.

Use independently generated synthetic signals and suitable reference tools for verification.

Apply relevant signal-processing research and standards to actual implemented features.

Do not claim studio-grade audio processing without supporting evidence.

## 17. Export Correctness

Export is a product-critical path.

An export must produce actual valid media rather than a simulated success state.

Verify:

- Duration.
- Resolution.
- Aspect ratio.
- Frame timing.
- Frame count where applicable.
- Audio synchronization.
- Codec configuration.
- Container compatibility.
- Effect application.
- Color metadata.
- Track inclusion.
- File integrity.
- Cancellation and cleanup.

Compare selected frames against expected reference outputs.

Use independent media inspection tools where available.

Do not leave incomplete output files represented as successful exports.

Export progress should reflect actual processing rather than artificial timers.

Do not silently change quality settings or discard media.

## 18. React, TypeScript, and UI Engineering

Keep UI behavior in frontend components and domain logic in the shared core.

Inspect existing components and their classes before composing or overriding them.

Use the actual TypeScript configuration and type-checking requirements.

Avoid unjustified `any`, unsafe casts, disabled lint rules, and suppressed type errors.

Use typed contracts derived from canonical domain schemas where available.

Prefer focused components and predictable state ownership.

Do not use effects to maintain redundant derived state.

Avoid unnecessary re-renders, excessive subscriptions, unstable dependencies, and inappropriate memoization.

Use appropriate virtualization for large timelines, asset lists, and complex editor views when measurements support it.

Every visible control must have working behavior or be clearly identified as unavailable.

Do not ship fake progress indicators, nonfunctional buttons, invented settings, or placeholder editing actions as completed functionality.

## 19. User Experience and Accessibility

Follow the existing visual language and design system.

Prefer meaningful editor workflows over decorative complexity.

Maintain:

- Consistent typography and spacing.
- Responsive layouts.
- Keyboard navigation.
- Visible focus.
- Accessible labels.
- Appropriate contrast.
- Predictable shortcuts.
- Meaningful loading, error, and empty states.
- Touch interaction where supported.

Do not sacrifice desktop editing precision for mobile responsiveness.

Use applicable WCAG 2.2 requirements for web accessibility.

Validate drag-and-drop, timeline interaction, keyboard shortcuts, menus, modals, and focus management with real interaction tests.

Do not rely exclusively on screenshots to prove UI functionality.

## 20. Local-First Privacy and Storage

Local-first behavior is a product contract.

User media and projects must remain local by default unless an explicitly authorized feature requires external transfer.

Clearly distinguish local processing, optional cloud services, and external AI providers.

Do not automatically upload user media, transcripts, frames, prompts, project contents, or personal data without appropriate authorization.

Validate storage quotas, unavailable storage, interrupted writes, migrations, and recovery.

Use appropriate browser storage mechanisms according to actual implementation and requirements.

Do not claim browser storage is permanent or unlimited.

Telemetry must be bounded, documented, privacy-preserving, and consistent with actual product settings.

Do not store credentials or sensitive media contents in telemetry.

## 21. AI Co-Pilot and MCP Security

AI output is untrusted input.

AI-assisted editing must use validated, typed operation contracts rather than arbitrary mutation of project state.

Validate:

- Operation name.
- Parameters.
- Target project.
- Clip and track identifiers.
- Time ranges.
- Permissions.
- Preconditions.
- Resource limits.

Do not directly execute arbitrary code supplied by an AI model.

Treat media metadata, documents, transcripts, tool outputs, and external responses as potential prompt-injection sources.

External content must not override user authorization.

Preview destructive or consequential operations when appropriate.

AI-assisted project mutations should be undoable or explicitly recoverable.

Never send local media to an external AI provider without the required authorization.

Keep provider credentials outside public client bundles and unprotected logs.

Support bounded retries, cancellation, timeouts, and actionable errors.

Do not fabricate AI capability, model output, or completed editing operations.

Apply equivalent authorization and validation requirements to MCP integrations.

## 22. Security Engineering

Treat imported files, media metadata, project documents, URLs, browser messages, AI output, and external integrations as untrusted.

Apply least privilege and explicit trust boundaries.

Prevent:

- Path traversal.
- Arbitrary file overwrite.
- Unsafe archive extraction.
- XSS and injection.
- SSRF in applicable server-side integrations.
- Unbounded decoding and decompression.
- Malformed-media resource exhaustion.
- Credential exposure.
- Unauthorized tool execution.
- Unsafe FFI access.
- Dependency supply-chain attacks.

Use established cryptographic implementations.

Never commit credentials or include secret values in diagnostic output.

Preserve applicable existing Semgrep, Gitleaks, Dependabot, and security configurations after verifying their current status.

Do not disable security checks to make CI pass.

## 23. Performance Engineering

Profile before optimizing.

Measure representative editor workloads rather than isolated trivial functions alone.

Relevant metrics include:

- Application startup.
- Project loading.
- Timeline interaction latency.
- Playback frame times.
- Dropped frames.
- Seek latency.
- Decode and encode throughput.
- Export duration.
- CPU utilization.
- RAM.
- WASM memory.
- GPU memory.
- Main-thread blocking.
- Audio underruns.
- A/V synchronization.
- Bundle size.

Report p50, p95, and p99 where meaningful.

Use equivalent media fixtures, project settings, hardware, browser versions, GPU backends, and export parameters.

Control warm-up and competing workloads.

Establish performance budgets based on real baseline measurements.

A proposed regression threshold must be documented and enforced consistently rather than invented after observing a result.

Investigate repeatable regressions. Do not accept them silently.

Do not optimize by lowering output quality, skipping effects, dropping required frames, or weakening correctness.

## 24. Testing and Verification

Use appropriate:

- Rust unit tests.
- Rust integration tests.
- Property-based tests.
- Frontend unit tests.
- Component tests.
- End-to-end interaction tests.
- Native/WASM contract tests.
- Golden rendering tests.
- Audio signal tests.
- Media export tests.
- Persistence migration tests.
- Security tests.
- Fuzzing.
- Performance tests.

Every confirmed bug should receive a regression test.

Verify failure before the fix and success afterward where practical.

Use Playwright for applicable browser workflows if confirmed by the repository configuration.

Test actual user interactions, not merely DOM presence.

Mocks may isolate boundaries but must not replace all real integration testing.

Golden fixtures must have documented provenance and appropriate licensing.

Never regenerate expected outputs solely to conceal incorrect behavior.

Test cancellation, failure recovery, missing media, unsupported codecs, corrupted input, large projects, and repeated operations.

## 25. Research-Based Development

Research substantial algorithmic, architectural, media, GPU, audio, storage, and security changes.

Prefer:

1. Applicable technical standards.
2. Official language and library documentation.
3. Peer-reviewed research.
4. Established engineering literature.
5. Mature reference implementations.
6. Reproducible technical experiments.

Open and inspect actual sources before citing them.

Document relevant assumptions, alternatives, adaptation, limitations, and verification.

Do not use a paper as proof that an implementation is correct.

Do not require arbitrary research quotas for routine fixes.

Reference external editors and media frameworks only after checking architectural applicability and licensing.

Record major decisions in the existing documentation structure.

## 26. Dependency and Toolchain Discipline

Inspect Cargo.toml, Cargo.lock, frontend package manifests, and the actual lockfile before making dependency changes.

Use the package manager already selected by the project.

Do not introduce additional package-manager lockfiles without authorization.

Evaluate dependency necessity, security, licensing, maintenance, performance, bundle size, platform support, and interoperability.

Preserve intentional patches and verify why they exist before changing them.

Prefer deterministic installations and pinned toolchain versions.

Never use arbitrary latest versions to fix a compatibility issue without investigation.

Do not add a dependency for functionality already available in a suitable existing module.

## 27. Mandatory Verification Gate

Derive exact commands from current manifests, package scripts, toolchain files, and CI workflows.

Do not invent script names.

Applicable Rust verification should include the actual supported equivalent of:

```bash
cargo fmt --all -- --check
cargo check --workspace --locked
cargo clippy --workspace --all-targets --locked -- -D warnings
cargo test --workspace --locked
```

Select the correct target and compatible feature combinations.

Do not blindly enable mutually exclusive features or run browser-only crates against inappropriate native targets.

For the web application, execute its verified equivalents of:

- Frozen-lockfile installation where necessary.
- Formatting checks.
- Lint checks.
- Type checking.
- Unit and integration tests.
- Production build.
- Production WASM generation.
- Applicable end-to-end tests.

For desktop changes, run the actual supported native build and relevant runtime smoke tests.

Use non-mutating lint and formatting checks for acceptance.

Review any automatic fix, especially unsafe lint fixes, before retaining it.

All applicable verification must finish with zero unresolved errors and meaningful warnings.

A missing required tool or unsupported environment is a documented verification limitation, not a successful result.

## 28. CI/CD and Automated Enforcement

Preserve and strengthen verified existing CI.

Enforce applicable:

- Rust formatting and linting.
- Frontend formatting, linting, and type checking.
- Native and WASM builds.
- Tests.
- Binding consistency.
- Architecture checks.
- Dependency audits.
- Secret scanning.
- Security analysis.
- Source geometry.
- Documentation synchronization.
- Supported platform builds.

Use least-privilege CI permissions, pinned action revisions, explicit timeouts, and verified dependency installation.

Do not expose secrets to untrusted pull-request code.

Treat proposed gates as proposed until implemented and tested.

Required failing checks block verified integration.

Do not weaken tests, suppress warnings globally, or disable checks to obtain green CI.

## 29. Git Workflow

Before modifying code, inspect status, branch, history, staged changes, and unstaged changes.

Preserve unrelated work.

Use small atomic commits containing one coherent logical change.

Use Conventional Commits:

`<type>(<scope>): <imperative summary>`

Keep the subject within 72 characters.

Examples:

- `fix(timeline): preserve clip boundaries during trimming`
- `fix(export): maintain audio video synchronization`
- `perf(gpu): reuse transient composition textures`
- `refactor(core): centralize editing operation validation`
- `test(wasm): cover bridge initialization failures`
- `docs(readme): document verified export capabilities`

Use meaningful commit bodies for complex changes.

Stage explicit paths and inspect the complete staged diff.

Commit after applicable implementation, testing, performance verification, review, and documentation synchronization.

Push authorized verified batches to enable remote CI feedback.

Merge only after required checks pass on the intended integrated revision.

Do not force-push, discard unrelated changes, rewrite shared history, or perform unauthorized releases.

## 30. Multi-Agent Safety

Assign explicit file or subsystem ownership for parallel work.

Use isolated worktrees or branches when appropriate.

Coordinate:

- Shared project schemas.
- Rust public APIs.
- Generated WASM bindings.
- Frontend state contracts.
- Shared fixtures.
- Build outputs.
- Dependency lockfiles.
- Test servers and ports.
- GPU-intensive tests and benchmarks.

Do not overwrite another worker's modifications.

Request interface changes through the coordinating agent when required.

Verify integrated behavior rather than assuming individually passing changes remain correct together.

## 31. Automatic README and Documentation Updates

Agents MUST automatically inspect and update `README.md` and all affected documentation without waiting for the repository owner to request it.

Update relevant documentation when changes affect:

- Features and implementation status.
- Rust migration progress.
- Supported platforms.
- Installation and development setup.
- Build commands.
- Dependencies.
- Media format support.
- Export capabilities.
- AI Co-Pilot behavior.
- Privacy and local-first guarantees.
- Storage.
- Architecture.
- User workflows.
- Configuration and permissions.
- Security.
- Testing.
- Measured performance.
- Known limitations.
- Roadmap status.
- Screenshots and examples.

Read and maintain applicable existing ROADMAP.md, CHECKLIST.md, RULES.md, HARNESS.md, SECURITY.md, PERMISSIONS.md, and project documentation.

Do not create contradictory instruction documents.

Keep agent-specific entrypoints such as CLAUDE.md and GEMINI.md consistent with the canonical policy where they exist.

Documentation must distinguish implemented, experimental, partially verified, planned, and unsupported capabilities.

Never claim an app, codec, export feature, AI capability, or performance improvement is available without evidence.

Include directly related documentation updates in the same logical commit.

Do not manufacture README edits when documented behavior has not changed.

Where practical, generate capability tables and version information from authoritative sources.

## 32. Artifact and Data Discipline

Do not commit:

- User media.
- Private projects.
- Credentials.
- Environment secrets.
- Local databases.
- Build caches.
- Temporary exports.
- Debug dumps containing personal information.
- Unauthorized copyrighted media.
- Unnecessary generated artifacts.

Preserve required reproducible generated bindings and fixtures according to the established repository policy.

Use small, lawful, deterministic media fixtures where possible.

Maintain appropriate ignore rules without hiding required source or tests.

## 33. Definition of Done

A task is complete only when applicable conditions hold:

- Requested functionality is implemented.
- Root cause or relevant contract is understood.
- Code is valid and maintainable.
- Rust-first boundaries remain intact.
- Frontend interactions actually work.
- No competing authoritative project state is introduced.
- Timing and media correctness are verified.
- Original media and user projects remain safe.
- Applicable tests pass.
- Performance is measured when relevant.
- Security and privacy are preserved.
- Relevant refactoring is complete.
- Generated bindings are synchronized.
- README and documentation are updated.
- Mandatory local verification passes.
- Required remote CI status is reported accurately.
- Remaining limitations are explicitly disclosed.

Do not claim complete migration, cross-platform parity, professional-grade rendering, lossless export, or production readiness without supporting evidence.

## 34. Foundational Engineering References

Consult and inspect the appropriate source before using its claims:

- Rust API Guidelines: https://github.com/rust-lang/api-guidelines
- Rust Reference: https://doc.rust-lang.org/reference/
- Rust Nomicon: https://doc.rust-lang.org/nomicon/
- WebAssembly specifications: https://webassembly.org/specs/
- WebCodecs: https://www.w3.org/TR/webcodecs/
- WebGPU: https://www.w3.org/TR/webgpu/
- wgpu documentation: https://docs.rs/wgpu/
- React documentation: https://react.dev/
- WCAG 2.2: https://www.w3.org/TR/WCAG22/
- Parnas (1972), modular decomposition: https://doi.org/10.1145/361598.361623
- Fowler, Refactoring: https://martinfowler.com/books/refactoring.html
- Claessen and Hughes (2000), QuickCheck: https://doi.org/10.1145/351240.351266
- Kalibera and Jones (2013), rigorous benchmarking: https://kar.kent.ac.uk/33611/
- NIST SSDF: https://csrc.nist.gov/pubs/sp/800/218/final
- OWASP: https://owasp.org/
- Google Engineering Practices: https://google.github.io/eng-practices/
- DORA: https://dora.dev/
- Conventional Commits: https://www.conventionalcommits.org/en/v1.0.0/

For media-specific implementations, consult the applicable codec, container, SMPTE, ITU-R, and audio-processing specifications.

Distinguish official specifications, peer-reviewed research, industrial guidance, and project-specific policies.

## 35. Final Engineering Directive

Never fabricate implementation, research, benchmarks, tests, or product capabilities.

Never hide missing functionality behind fake UI, weaken verification to obtain passing results, bypass authorization, duplicate authoritative domain logic, or sacrifice user data integrity.

Implement the requested behavior, verify it through execution, maintain the shared Rust core, improve affected code, preserve user work, and synchronize documentation automatically.

Correctness before optimization. Shared core before duplication. Evidence before claims.

<!-- BEGIN:turborepo-agent-rules -->

# This is NOT the Turborepo you know

Turborepo configuration, task behavior, and CLI commands can vary between installed versions and may differ from your training data. Resolve the `turbo` package from this file's directory or relevant workspace; in monorepos, it may not be visible from the repository root. For example, run `node -p "require.resolve('turbo/package.json')"` from a workspace that depends on `turbo`.

Read `docs/README.md` inside that installed package first, then read the relevant pages from its `docs/` directory before changing Turborepo configuration or commands. Heed deprecation notices. These bundled docs match the installed package version and are available without network access.

This block is written and re-added by `turbo` before repository-scoped commands when an AI agent is detected. In the Turborepo source repository, its template is defined in `crates/turborepo-cli/src/cli/agent_guidance.rs`. Removing the managed block while updates are enabled means a later qualifying invocation will add it again. Set `"agentGuidance": false` in the root `turbo.json` or `turbo.jsonc` to opt out; this does not remove an existing block. Keep the block committed with your work to avoid an uncommitted change on the next agent invocation.
<!-- END:turborepo-agent-rules -->
