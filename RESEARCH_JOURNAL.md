# AI-first Notebook research journal

## 2026-10-14 — From rendered alternatives to a RHOAI implementation path

### Research objective

Explore how an LLM can become a native part of a Jupyter notebook while keeping
the notebook’s inspectability, reproducibility, user control, and familiar
execution model. The design target is not a chat panel placed beside a
notebook. It is a notebook in which a natural-language request can become
inspectable cells, alternative implementations, and traceable results.

### Work completed

- Established the **AI-first notebook** as a collection of renderings and
  prototypes in which the user does not need to inspect implementation code.
- Defined a plan-first interaction: the user states intent, the AI explains
  what it will do, the user reviews or revises the plan, and execution is
  explicitly approved.
- Explored four primary UI families in Figma: inline companion, sidecar
  copilot, intent command bar, and evidence/decision trace.
- Recovered and consolidated the Figma study into the `AI-first / Experiment`
  page, including the Peapod-informed set, Jupyter + LLM set, AI-harness set,
  and minimalist global-prompt storyboard.
- Added a minimalist workflow in which one global prompt moves through
  thinking, real-time cell instantiation, visible implementation branches,
  and result selection.
- Identified the central differentiator: multiple implementation renderings
  can coexist as branches inside one notebook, each retaining its own cells,
  outputs, assumptions, provenance, and execution state.
- Recorded the RHOAI strategic constraint: target the core
  **Jupyter | CPU | Python 3.12 — Workbench + Runtime** image and avoid making
  the notebook UI dependent on deprecated accelerator-specific images.

### Current design hypothesis

Use a hybrid architecture:

```text
CPU RHOAI Jupyter workbench
  global prompt → plan stream → cell graph → approval → kernel execution
                                      ↘ branch A / branch B / fork

GPU-capable RHOAI model-serving endpoint
  planning, code generation, reasoning, and streaming responses
```

The notebook workbench owns the user experience, session state, cell graph,
approvals, and branch history. Model-serving owns expensive inference. A
branch may later request an accelerator-specific runtime when its actual data
or model workload requires one; the UI should not assume that every branch
needs a GPU.

### Open research questions

1. Which placement best supports the global prompt: cell magic, notebook
   widget, cell companion, or JupyterLab/server extension?
2. When cells are generated in real time, what status and partial-result cues
   preserve user understanding without implying that unapproved code ran?
3. How should branches share data while preventing accidental mutation across
   alternatives?
4. Which evidence is required to compare branches and select one responsibly?
5. What latency is acceptable from prompt submission to first generated cell?
6. What is the smallest custom RHOAI image and disconnected-install story that
   can support the experiment?

### Next implementation slice

Implement a notebook-native branch model before committing to a specific
JupyterLab surface. The first executable slice will represent a prompt as an
experiment with generated cells and independent branches, preserve the full
decision trace, and leave the model endpoint configurable. Then measure
prompt-to-plan, prompt-to-first-cell, branch materialization, and branch
execution latency on the CPU workbench path.

### Evidence and artifacts

- [Strategic direction](RESEARCH_STRATEGIC_DIRECTION.md)
- [Notebook assistant](jupyter_ai_first/assistant.py)
- [Branch experiment model](jupyter_ai_first/branches.py)
- [Figma renderer](figma-plugin/recovery.js)
- [Notebook walkthrough](notebooks/ai_first_walkthrough.ipynb)

## 2026-10-21 — Production image verification

The supplied production cluster was inspected read-only using a temporary
kubeconfig. It reports OpenShift 4.21.8, `rhods-operator.3.5.0`, and a Ready
DataScienceCluster. The recommended ImageStream is
`redhat-ods-applications/s2i-minimal-notebook:3.5`, labeled **Jupyter | Minimal
| CPU | Python 3.12**, with Python 3.12 and JupyterLab 4.6.

The canonical registry source manifest is recorded in
`docs/RHOAI_IMPLEMENTATION.md` and `Containerfile.rhoai-cpu`. The cluster’s
imported amd64 digest is recorded separately so a manifest-list digest is not
confused with the platform-specific imported artifact. RHOAI 3.6 remains an
upgrade target rather than the current production base for this cluster.

## 2026-10-21 — First reproducible cluster deployment

### Intervention

The first live deployment uses an isolated OpenShift project named
`ai-first-notebook`. Existing projects and notebooks are intentionally outside
the intervention boundary. The build is `ai-first-notebook-1`, using the
verified RHOAI 3.5 CPU base and producing the project-local
`ai-first-notebook:3.5` image.

### Research significance

This deployment is the first transition from storyboard evidence to a runnable
research artifact. The tested interaction is the minimalist global-prompt
condition:

```text
global prompt → proposed cells → implementation branches → approval → select/fork
```

The workbench remains CPU-only. Model inference is an external, configurable
boundary, which lets the study distinguish interaction cost from model-serving
hardware cost.

### Measures to capture

- time from prompt submission to first proposed cell;
- time from prompt submission to complete branch materialization;
- approval-to-execution latency;
- branch selection and fork completion time;
- number of accidental or unapproved executions;
- user comprehension of branch differences and provenance;
- CPU workbench resource use and model-serving latency separately.

The deployment should be treated as a versioned research condition, not as an
uncontrolled product demo. Every evaluation run should record the image digest,
package version, model endpoint/model name, prompt, branch graph, approval
events, execution results, and timestamps.

### Deployment result

The build completed successfully at 18:38 UTC and published the internal
OpenShift image at:

```text
image-registry.openshift-image-registry.svc:5000/ai-first-notebook/ai-first-notebook@sha256:8cfc8a9f2592964d8d5f18026c7b65d7fba7abac1c0bcc7c21c869c5a9bc2289
```

The notebook reached Ready at 18:46 UTC on a CPU worker. The first scheduling
attempt exposed a stale volume selection on a GPU node; the empty experimental
PVC was recreated and the manifest was amended with required non-GPU node
affinity. The second attempt provisioned and attached storage successfully.

The first internal-only stage used the project-local OpenShift registry. At
that point the authenticated Quay namespace exposed only the unrelated
`llamastack-starter` repository, so no existing repository was reused.

### Quay publication and immutable deployment

The project now has its own image name in the user-owned Quay namespace:

```text
quay.io/rh-ee-gtrotman/ai-first-notebook:3.5
```

The dedicated repository was created by the successful image push from the
`ai-first-notebook-quay-1` OpenShift build. The published artifact is pinned
by digest:

```text
quay.io/rh-ee-gtrotman/ai-first-notebook@sha256:15e402eecfc5d066dc124578f06ac4bb7f2ceb012b3ff63bda8d1a1a2e122bfc
```

The live Notebook was switched from the internal registry to this immutable
Quay digest and verified Ready on a CPU worker. A container-level smoke test
confirmed that the branch experiment produces `branch-a` and `branch-b`, that
the generated walkthrough notebook is present at
`/opt/app-root/share/ai-first-notebook/notebooks/ai_first_walkthrough.ipynb`,
and that the shared specification is present at
`/opt/app-root/share/ai-first-notebook/shared/ai_first_spec.json`.

This establishes the intended ownership boundary: the repository name is
specific to this research project, while Quay is the image registry hosting
it. The internal OpenShift image and build remain available as a fallback;
the deployed condition is the immutable Quay artifact above.

### Operating decision

The `jupyter-llm` folder is the canonical project workspace. The deployed
OpenShift AI workbench is the implementation and testing surface for the
prototype; local execution is used for authoring and static validation only.
The selected UI condition is the minimalist global-prompt storyboard with
real-time cell materialization, multiple implementation branches, explicit
approval, branch selection, and forking. GitHub publication will be performed
manually at investigator-selected milestones rather than automatically.

## 2026-10-21 — MVC implementation milestone

The notebook interaction was separated into an explicit Model–View–Controller
implementation in `jupyter_ai_first/mvc.py`:

- `BranchNotebookModel` owns experiment state, branch transitions, and the
  timestamped event trace.
- `BranchNotebookView` renders the global prompt, branch cards, cell status,
  approval state, provenance, and recorded outputs.
- `BranchNotebookController` binds notebook controls for generate, approve,
  select, fork, and run-selected-branch actions.

The model is testable without IPython. The controller is the notebook-facing
surface used by `assistant.branch_widget()`, preserving the selected RHOAI
storyboard condition. The initial run action is deliberately a safe execution
record: it marks selected cells complete and records `executed: false`. Actual
kernel execution will be added as a separately approved adapter so the research
condition never silently evaluates generated code.

Three unit tests cover the complete lifecycle, approval gating, and fork
independence.

### MVC image publication

Build `ai-first-notebook-quay-2` completed successfully from the canonical
`jupyter-llm` workspace and published the MVC revision to:

```text
quay.io/rh-ee-gtrotman/ai-first-notebook@sha256:cdd7bfafec2293e43ef1c1df6a2ba029a99ba8fe5f317c6e85443b18b9899a64
```

### RHOAI end-user access milestone

The namespace was marked with `opendatahub.io/dashboard=true` and the
dashboard user `JayDi11a` was granted project-level `edit` access. The
Workbench is now reachable through the standard RHOAI Projects → Workbenches
flow and through the authenticated data-science gateway path:

```text
https://rh-ai.apps.ocp-gb.ibm.redhataicatalyst.com/notebook/ai-first-notebook/ai-first-notebook/lab
```

The live Workbench is Ready on the CPU worker, and an init container seeds the
walkthrough notebook and shared specification into persistent storage so they
appear in the normal JupyterLab file browser.

## 2026-10-21 — Figma View and LLM Model/Controller boundary

The saved Figma artifact `shared/ai_first_spec.json` is now treated as the
View source of truth: the implementation includes its sidebar, exploration
header, global prompt, plan-review panel, branch cards, artifact preview, and
decision trace. The View consumes a read-only projection and does not call an
LLM or mutate experiment state.

The Model/Controller boundary was then extended for LLM integration:

- `BranchNotebookModel` owns plan, branch graph, cell state, approval,
  provenance events, provider metadata, latency, and fallback state.
- `BranchNotebookController` exposes provider-independent commands for prompt
  submission, approval, revision, branch selection, fork, and execution.
- `LLMProvider` supplies structured proposals through deterministic and
  OpenAI-compatible adapters in `jupyter_ai_first/providers.py`.

The deterministic provider remains the reproducible baseline. If a configured
provider fails to return a structured proposal, the Model records
`provider_error` and an explicit fallback condition rather than hiding the
failure. Each run can therefore be reported as a distinct treatment condition
with provider, model, latency, response identifier, prompt, branch graph, and
approval trace.

### Unified-stack deployment

The provider-aware revision was published by build
`ai-first-notebook-quay-4` and deployed to the live RHOAI Workbench as:

```text
quay.io/rh-ee-gtrotman/ai-first-notebook@sha256:6d29e14385838dc799a5e2d3437a808dc904cc6ee4ab2c41cf47b4a20aa3f36e
```

The in-container smoke test verified the complete path: structured proposal →
Figma-derived View projection → approval → branch selection → recorded branch
outcome. The baseline provider is `deterministic-mock`; the OpenAI-compatible
provider is available through `AI_FIRST_MODEL_ENDPOINT`,
`AI_FIRST_MODEL_NAME`, and `AI_FIRST_MODEL_API_KEY` without changing the View.

The research objective is therefore recorded as a unified stack condition:
JupyterLab supplies the notebook and kernel context, the LLM supplies
structured implementation proposals, the Model preserves branches and
provenance, the Controller governs transitions, and the Figma-derived View
communicates parallel experiments and their outcomes to the end user.

## 2026-10-21 — CPU workbench and existing inference service boundary

The deployment decision was confirmed: the custom workbench stays based on the
RHOAI-supported CPU Jupyter image to avoid importing accelerator-specific
dependencies into the notebook environment. The LLM does not need to live in
that image. The first end-to-end live condition will call the cluster's Ready
MaaS `LLMInferenceService` for `aramco-demo/granite-31-8b-lab-v1` through its
OpenAI-compatible route.

This creates a clean experimental separation:

- CPU workbench: JupyterLab, notebook kernel, MVC Controller, branch Model,
  Figma-derived View, and provenance capture.
- Existing inference stack: structured plan and branch proposal generation.
- Explicit approval boundary: generated code remains proposed until the user
  approves and selects a branch.

The live provider will be enabled only through runtime-injected credentials.
The deterministic provider remains the control condition for UI studies and
reproducibility. The planned comparison is therefore not “GPU notebook versus
CPU notebook”; it is deterministic planning versus live RHOAI-backed planning
under the same CPU notebook UI and branch interaction model.

## 2026-10-22 — Dedicated inference stack deployed

To avoid coupling the research prototype to another team’s inference server,
we deployed a separate RHOAI `LLMInferenceService` in the
`ai-first-notebook` project:

```text
Model:   ai-first-granite-31-8b-lab-v1
Route:   https://maas.apps.ocp-gb.ibm.redhataicatalyst.com/ai-first-notebook/ai-first-granite-31-8b-lab-v1/v1
Runtime: one GPU, 4 CPU, 16 GiB memory, one replica
Status:  Ready; model pod, scheduler, inference pool, and HTTPRoute healthy
```

The deployment reuses the approved Granite model artifact but not the
`aramco-demo` inference server. This is the preferred research arrangement:
the CPU workbench remains the low-dependency notebook environment, while the
dedicated GPU-backed server provides an isolated live-provider treatment with
its own route, model identity, lifecycle, and operational measurements.

The dedicated endpoint is now injected into the notebook through the
namespace-scoped `ai-first-model-access` Secret. The deterministic provider
remains available as the explicit control condition, while the deployed
Workbench can now run the live treatment.

The MaaS gateway initially returned `403 no matching subscription found for
user` for the dedicated model. We therefore added a separate subscription for
the project user `JayDi11a`, scoped only to `ai-first-granite-31-8b-lab-v1`
with a 100,000-token hourly limit. The existing `catalyst-team` subscription
was not changed. The corresponding `MaaSModelRef` is valid and the
subscription is Active. The model-specific MaaS authorization policy is also
Active and scoped only to this model and user.

## 2026-10-22 — Live provider compatibility and Workbench wiring

The project API key was created for the `ai-first-notebook` subscription and
stored directly in the namespace Secret `ai-first-model-access`; its plaintext
value was never displayed or committed. The Workbench now receives the
dedicated endpoint, model name, and Secret reference at runtime.

Granite responded successfully, but its first proposal used a valid JSON shape
different from the strict fixture contract. The provider now requests JSON
mode and normalizes compatible plan, branch, and cell shapes while preserving
the same Model/Controller approval boundary. The fix was published as:

```text
quay.io/rh-ee-gtrotman/ai-first-notebook@sha256:d57431e79c4ed79265904f6789ae7bbd1a58432b85e0428f47b5ab10271e8d66
```

The live end-to-end smoke test then completed successfully:

```text
live prompt → Granite proposal → Figma-derived View → approval
→ branch fork → selected execution trace
provider fallback: false
provider latency: approximately 7.6 seconds
```

The next Quay image also includes the explicit kernel adapters and parallel
branch control surface:

```text
quay.io/rh-ee-gtrotman/ai-first-notebook@sha256:1978bce73740935b40f299502874afa05c258d54ee00ee195fd36254ca84427b
```

The current execution step now has two explicit paths. The default control
condition records the approved branch trace without running generated code.
The notebook-native treatment can opt into the current Jupyter kernel after
the user has inspected and approved a selected branch. This adapter is not a
security sandbox, so the UI and documentation make the opt-in boundary
explicit.

## 2026-10-22 — Parallel branch execution boundary

The branching-cell requirement changes the execution architecture: two
threads must not share one Jupyter kernel because mutable variables and output
history would become confounded. The MVC Model now supports a branch executor
that starts one isolated Jupyter kernel per branch, runs cells in dependency
order within that branch, and records branch-specific output summaries and
failures. The notebook control surface exposes this as an explicit
`Run branches in parallel` action through:

```python
assistant.branch_widget(
    execute_generated=True,
    parallel_branches=True,
)
```

This preserves the research distinction between (1) a safe deterministic
control that records intent, (2) selected execution in the current notebook
kernel, and (3) parallel execution in isolated kernels. The event trace now
records `parallel_execution_started`, `execution_failed` when applicable, and
`parallel_execution_completed`, enabling later comparison of latency, output,
and branch-specific state. The next evaluation question is whether the
additional kernel startup cost is acceptable for the parallel experimentation
benefit.

## 2026-10-24 — Live parallel-kernel validation

After re-authentication, the RHOAI Notebook resource and running pod were
verified on the Quay digest published for the kernel-execution milestone:

```text
quay.io/rh-ee-gtrotman/ai-first-notebook@sha256:1978bce73740935b40f299502874afa05c258d54ee00ee195fd36254ca84427b
```

An in-pod smoke test created two branches with independent state, started two
Jupyter kernels, and executed the branches concurrently. The branches
returned `4` and `6`, respectively, with the event trace:

```text
parallel_execution_started → parallel_execution_completed
```

This confirms that parallel branch execution is functioning in the deployed
RHOAI Workbench rather than only in unit tests. The kernels intentionally
start with isolated state; automatic transfer of notebook variables such as
`data` is the next integration step. The smoke test also surfaced Jupyter's
local TCP transport warning, so transport hardening and an explicit branch
bootstrap/context contract should be completed before treating this as a
production deployment.

The follow-on implementation now provides that context contract: callers can
pass selected variable names, such as `context_names=["data"]`, and the
prototype serializes only those values into each branch kernel. Branches do
not receive the entire notebook namespace. We tested local IPC transport, but
the restricted OpenShift container policy prevents child `ipykernel` processes
from creating their IPC sockets. The deployed adapter therefore uses
pod-local loopback TCP, with no service or route exposing the child-kernel
ports. This preserves the working parallel treatment while identifying IPC as
a platform-hardening follow-up.

The corrected implementation was published and deployed as:

```text
quay.io/rh-ee-gtrotman/ai-first-notebook@sha256:fbf1f3be42b02d90f06832eb5f3a4b7507eca6e97bd7abca415c26a1a0c863b6
```

The final in-pod validation copied a selected `seed` value into both branch
kernels. The branches independently returned `12` and `17`, confirming that
context transfer and branch isolation work together in the deployed
Workbench. The event trace remained:

```text
parallel_execution_started → parallel_execution_completed
```

IPC was tested but rejected by the restricted container policy; the deployed
fallback is loopback TCP within the pod. This remains a hardening item for a
future kernel-management service or an image/runtime policy that permits IPC.

## 2026-10-25 — Live Granite context-aware proposal

The deployed Granite provider was tested with the selected context contract.
It returned two branches with `fallback: false` and the expected model
identity. The first attempt in this condition returned only one branch, so the
provider's single structured retry was exercised; the successful proposal
contained two branches and multiple cells.

The proposal used the existing `data` variable and did not invent a file
load. However, its generated code still made a semantic type mistake by
calling dictionary-style operations on a list of records. No generated code
was executed. This is a useful research result: structural validity and
context grounding are necessary but not sufficient for executable notebook
cells. The next Controller milestone is a preflight/repair state that checks
syntax and context compatibility before enabling branch execution, while
preserving the user's ability to approve or revise the proposal.

An explicit follow-up prompt describing `data` as a list of records improved
the generated transformations but still caused Granite to invent an
attribute (`data.context_schema`). This reinforces the need for a
preflight/repair layer rather than relying on prompting alone before enabling
execution.

## 2026-10-25 — Arbitrary branch fan-out

The branching condition was clarified: two branches are only the deterministic
baseline fixture, not a product limit or the definition of branching. A single
approved input context may fan out into N implementation branches when the
research question calls for several parallel experiments. The provider contract
now requires at least two branches while preserving an explicitly requested
count; the Model and Controller already execute all requested branches or a
selected subset concurrently in isolated kernels.

This changes the evaluation unit from a binary comparison to a fan-out study.
The next measures should include branch count, kernel startup cost, throughput,
comparison burden, context-copy size, and whether additional alternatives
improve the user's decision without overwhelming the notebook. Shared inputs
remain selected and copied into each branch; branch-local state and outputs
remain isolated.

## 2026-10-25 — Visual parity correction for the live notebook

The first live notebook screenshot exposed a presentation failure: the opened
walkthrough showed the legacy documentation and code sequence rather than the
selected Figma minimalist condition. The Figma-derived HTML existed, but it was
buried in a later optional widget cell and did not define the notebook's entry
experience.

The notebook now opens with the chosen minimalist condition: a Jupyter-style
top bar, one global prompt, one SEND action, and a progressive canvas where
generated cells and N implementation branches appear after submission. The
previous plan/approval examples are retained below as a research appendix.
This is a visual-parity correction, not a change to the underlying Model or
Controller contract.

## 2026-10-25 — Entry-condition correction: global prompt before cells

The preceding cell-based implementation still violated the experiment's
central UX premise: a user had to open a notebook containing a launcher cell
before reaching the Figma-directed interaction. That made the notebook
implementation, rather than the global AI surface, the first interaction.

The selected Figma storyboard therefore now maps to a JupyterLab prebuilt
extension. On notebook open, the extension presents the global prompt over an
empty notebook area. Submission enters an observable thinking state; only
after that state does the controller materialize prompt-derived cells and the
parallel branch cards. The earlier walkthrough remains preserved as an
appendix and is not the primary experimental condition.

This distinction is methodologically important. It isolates the treatment
being evaluated—global prompt → thinking animation → generated cell(s) →
parallel implementation branches—from the mechanics of launching a helper
cell. The next live validation must measure the time and event trace across
that sequence and verify that a fresh user sees no preloaded experiment cells.

## 2026-10-25 — Authenticated route and frontend integration verification

The external notebook URL was tested from outside the cluster and correctly
returned the OpenShift OAuth login surface because that test client does not
possess the user's browser session. The same route was then tested from inside
the running Workbench, where the authenticated Jupyter service returned HTTP
200 for both the Lab root and `notebooks/ai_first_blank.ipynb`.

The running pod contains the seeded notebook, serves the custom Lab page with
the federated-extension configuration, and reports
`jupyter-ai-first-labextension v0.2.0` enabled. This separates an OAuth/browser
session limitation from the deployed notebook implementation; the remaining
manual check is a fresh browser load after the updated Lab bundle is served.

## 2026-10-25 — Figma-directed interaction surface deployed

The browser evidence still showed stock JupyterLab with an empty code cell,
which meant the extension had not become the entry condition in practice. The
frontend was corrected so the designated experiment notebook,
`ai_first_blank.ipynb`, mounts the minimalist surface unconditionally rather
than treating JupyterLab's automatically created empty cell as meaningful
content. The surface is layered over the notebook canvas and follows the
selected Figma storyboard geometry: global prompt, agent-thinking state,
generated `/ai/plan` cell, and parallel branch cards.

The updated prebuilt Lab extension compiled successfully, the Python test suite
remained green (11 tests), and the new image was pushed to the Quay repository
as digest
`sha256:f8a24973eba41e261a45ca46e03e52e07fa774da13ff50143a1c199b476cfbe3`.
The OpenShift rollout completed successfully. A fresh authenticated browser
load is still required for visual confirmation because the local CLI session
expired during the final readback; this is explicitly recorded as a validation
boundary rather than claimed as a completed visual test.

## 2026-10-25 — Deployment audit: frontend mount fix deployed

The next browser screenshot still showed stock JupyterLab, confirming that the
Figma-directed surface was not mounted in the live workbench. The extension was
corrected locally in version 0.2.1 to observe the active JupyterLab shell and
mount the experiment surface when the designated notebook widget opens, rather
than relying only on notebook-tracker timing.

The correction compiles successfully and was subsequently deployed after a
fresh OpenShift authentication. The live pod is pinned to Quay image digest
`sha256:d5a43f218ca3692b140ee3fbc443989d8b9a8cf9381ef93cdadbec0f42757698`.
JupyterLab reports `jupyter-ai-first-labextension v0.2.1 enabled OK`, and both
the Lab root and the exact blank-notebook route return HTTP 200 from inside the
workbench. The remaining validation boundary is visual confirmation in the
user's authenticated browser; the server-side deployment and extension
registration are now verified.

## 2026-10-25 — Final mount predicate correction

The browser still showed a normal empty notebook after v0.2.1 deployment. The
cause was isolated in the shell adapter: JupyterLab exposes the notebook widget
node itself as `.jp-Notebook`, while the adapter only searched descendants for
that class and consequently rejected every notebook panel.

The predicate now accepts either the widget node itself or a descendant
notebook node. The corrected image was pushed to Quay as
`sha256:61987d6c388e7de828b451d314c16e2ecd398ba86cdb209b053d9fd5df14b89b`
and rolled out successfully. The running pod reports
`jupyter-ai-first-labextension v0.2.1 enabled OK`.

## 2026-10-25 — Direct DOM mount fallback deployed

The browser continued to show stock JupyterLab despite the corrected notebook
predicate. To remove dependency on JupyterLab panel and shell event ordering,
the extension now observes the rendered DOM for the active `.jp-Notebook`
element and mounts the Figma-directed surface directly when the experiment
notebook is present. The extension version was bumped to 0.2.2.

The image was pushed to Quay as
`sha256:16f933861ddbc9d02b1130a5badfd697212ab95e65842aa898a6210088b6b350`,
rolled out to OpenShift, and verified in the running pod as
`jupyter-ai-first-labextension v0.2.2 enabled OK`. The deployed bundle contains
the `MutationObserver` fallback. Visual confirmation in the authenticated
browser remains the final user-facing check.

## 2026-10-26 — Browser-runtime root cause: extension path mismatch

An automated Chromium session against the live workbench reproduced the
reported stock JupyterLab screen. The browser console showed a 404 and MIME
type rejection for
`/lab/extensions/jupyter-ai-first-labextension/static/remoteEntry...js`.
JupyterLab derives this URL from the package name, while the image had mounted
the extension directory as `jupyter-ai-first`. Consequently the package could
appear enabled in server-side extension listings while none of its frontend
code executed.

The container mount path was corrected to `jupyter-ai-first-labextension`,
matching the package name. Build 24 was started, but the OpenShift session
expired before its final digest could be read and deployed. The current live
pod must therefore be treated as the old stock-UI image until a fresh
authenticated deployment completes.

## 2026-10-27 — Live Figma condition verified end to end

The frontend path correction was completed and then tested against the live
RHOAI workbench rather than inferred from server-side extension metadata. The
final image is pinned in the deployment to Quay digest
`sha256:e00f8567cec59857f7d1714a6d86abcd8aee1376b7b35cd19ba269727f29f12d`.
The pod reports `jupyter-ai-first-labextension v0.2.7 enabled OK`.

An automated Chromium session loaded the same notebook route used by the
workbench user. The initial state contained one Figma-directed global prompt;
thinking and generated-cell states were hidden, and no stock Jupyter cells
were visible. Submitting a prompt produced the thinking state, materialized
eight cells in the Jupyter shared notebook model, and rendered two parallel
implementation branches in the Figma-derived surface. The final browser
state was `branches`, with no page errors. The underlying cells remain in the
model for notebook persistence and execution, while the visual condition hides
their duplicate stock rendering.

This closes the earlier validation boundary: the Figma-inspired interaction
is now visually confirmed in the live RHOAI deployment. The next research
iteration can evaluate branch selection, forking, provider-backed proposals,
and the comparison of alternative UI conditions using this deployment as the
implementation baseline.

## 2026-10-27 — Notebook-native supervisory workflow condition

The implementation was refined to preserve ordinary Jupyter notebook
semantics while making the Figma direction the visual skin of the notebook.
The global prompt is now represented as a top-level supervisory agent. It
generates a sequential machine-learning workflow rather than arbitrary cells:
data inspection, feature/target definition, train/test splitting, and reusable
preprocessing. Each cell identifies its domain specialist, declared inputs and
outputs, and `global-supervisor` as its reporting destination.

Branching is no longer an automatic side effect of prompting. It is an
explicit decision point after shared preparation. Selecting `COMPARE
EXPERIMENTS` materializes independent Logistic Regression and Random Forest
implementations that reuse the shared `X_train`, `y_train`, `X_test`,
`y_test`, and `preprocessor` variables. This establishes the intended
experimental unit: a normal notebook pipeline first, parallel alternatives
only when the user chooses to compare model implementations.

The surface was expanded to use the notebook canvas rather than a small
floating card. The underlying cells are written into the Jupyter shared
notebook model for persistence and execution; the custom surface renders their
Figma-directed representation and suppresses only the duplicate stock cell
paint.

The updated image was built from the verified source, pushed to Quay, and
deployed to the RHOAI project as
`sha256:160020bc7ddf71e949473140121f421c7198131d0e29edc9df4474ecd6a34e5a`.
The live browser test observed: initial `prompt` state with zero visible
stock cells; `thinking` after submission; `workflow` with four sequential
workflow cards, one decision point, and eleven cells in the shared model; and
`branches` with two visible model alternatives and seventeen cells in the
shared model. No browser page errors occurred.

This milestone defines the current MVC boundary for the research record:
Jupyter remains the executable and persistent model, the supervisory/sub-agent
framework is the controller, and the Figma-derived full-canvas surface is the
view. Future evaluation can compare this condition against conventional
Jupyter, inline-companion, sidecar, command-bar, and other storyboard
conditions while measuring workflow comprehension, branch discoverability,
and preservation of user control.

## 2026-10-28 — Visual refinement: notebook flow and explicit fan-out

The Figma-derived view was refined in response to visual review. The
intermediate blue generated-cell strip was removed. Generated workflow cells
now render as a vertical, sequential notebook stack. The decision point is
suppressed for ordinary prompts and appears only when the user explicitly asks
for comparison, branching, parallel alternatives, or multiple experiments.

The branch surface no longer assumes two alternatives. The deterministic
condition now demonstrates three valid model implementations—Logistic
Regression, Random Forest, and Decision Tree—and the view renders all branches
returned by a provider. The branch code reuses the shared upstream variables
and preprocessing contract.

Cell materialization now uses staggered entrance animation following the
thinking state, and the content region scrolls rather than allowing helper
copy to cover generated cells. This preserves the Codex-like progression of
prompt, thinking, response, and inspectable notebook structure while keeping
the surface usable at the available viewport size.

The final v0.3.2 image was pushed to Quay and deployed to RHOAI as
`sha256:bba0603917233992c61d82e833f60838faefc5b6a21fa4133915bebb3fd4e9b7`.
Live browser verification observed no page errors: a normal prompt produced
four sequential cells with no decision point or plan strip; an explicit
three-model comparison produced the decision point and three branch cards,
with the helper annotation hidden and the content region scrollable.

## 2026-10-29 — Set 04 cell companion geometry

Visual review identified that the first live cell companion implementation
was structurally wrong: it was injected as a separate block above the code
editor, which displaced the native Jupyter cell and made the cell appear
askew. Set 04, “Cell companion / context action,” establishes the intended
condition: the notebook cell remains the primary surface and the LLM action is
anchored in its upper-right context area.

The implementation now preserves the native Jupyter input gutter, editor,
output region, selection, and execution controls. Each code cell receives a
compact `ASK LLM ABOUT CELL` pill positioned inside the existing input wrapper.
The cell-agent contract, question field, and response remain available in an
anchored popover opened from that pill; they no longer add vertical notebook
layout. For the minimal one-step condition, the generated markdown wrapper was
removed so the resulting notebook contains one ordinary code cell with the
companion attached directly to it.

The supervisory interaction remains unchanged: greetings do not create cells,
concrete requests stop at plan review, and approval materializes only the
smallest relevant cell. The RHOAI deployment was rebuilt from the Red Hat CPU
Jupyter base and verified in-browser at image digest
`sha256:f80561e505a58dfa0e61ecc5e65a7f7eb916da192c4e63392bd70c42a906443b`.
The live geometry check measured the action eight pixels inside the cell's
upper-right edge, unchanged editor height, one code cell before and after the
popover opens, no browser errors, and persistence after reload.

## 2026-10-29 — Supervisory continuity and workflow execution contract

The next interaction requirement is that the global supervisor can continue
driving the notebook after the first materialization. Approved turns now append
to the existing notebook shared model instead of replacing user-authored cells,
so a normal Jupyter editing and execution history remains intact. The global
prompt remains available as persistent notebook chrome for subsequent turns.

Cell companions now resolve their specialist contract from per-cell metadata;
older or manually authored cells receive a generic context companion rather
than being mislabeled with a later generated specialist. Companion controls and
their popovers size against the available cell width, while the branch view
uses full-canvas horizontal lanes with explicit branch kernel identities and
cell-level actions.

The controller now introduces a provider-independent workflow contract before
execution. Proposed sequences are checked for valid Python syntax, unique cell
identities, backward-only dependencies, available declared inputs, and
declared outputs that are assigned by their cells. Selected and parallel branch
execution is refused when this contract fails. This is the first
domain-independent standardization boundary for evaluating coherent notebook
workflows across machine-learning, analytics, and other data-science tasks;
domain-specific correctness remains an evaluation concern rather than an
unsupported claim of static analysis.

The local regression suite passes 18 tests. The updated Quay image was rolled
out and verified live at digest
`sha256:75f5df94a5a94da87cb965d3aa2dd68bb4075f4178c5e7445f788d3dc53d4f2f`.
The browser check preserved existing cells while appending a new approved
step, and an explicit comparison request rendered three horizontal branch
lanes, three branch kernel identities, and three in-branch cell actions with
no page errors. The research question for this slice is whether persistent
supervisory dialogue plus explicit workflow contracts reduces incoherent cell
generation while preserving ordinary notebook control and inspectability.

## 2026-10-30 — Decision-tree branch surface and cell-companion integration

The prior branch implementation still presented parallel experiments as a
linear sequence of notebook cells, which obscured the decision structure and
made the result visually inconsistent with the Figma direction. The branch
condition now renders as a shared-input root followed by one horizontal lane
per experiment. Each lane contains connected, horizontally ordered cell nodes;
each node has its own kernel marker on the left and its cell companion action
anchored inside the node in the same compact supervisory visual language used
by ordinary notebook cells.

The notebook model remains authoritative for execution and persistence. Branch
headers, specialist metadata, and executable code cells are written with
branch metadata; when the decision-tree view is active, those native cells are
temporarily suppressed as duplicate visual paint rather than deleted. Reopening
a notebook with persisted branch cells restores the tree surface automatically.
This keeps Jupyter editing, outputs, and kernel execution semantics intact while
making parallel experimentation legible as a decision tree instead of a card
dashboard or linear dump.

The local TypeScript build and 18-test Python regression suite pass. The
corrected compiled labextension was published to Quay and pinned in the RHOAI
Notebook manifest at digest
`sha256:b8b1a667b906d999ae2b01148bccd18094d0edb2c30093cb0a35fec93f949841`.
The next evaluation compares branch comprehension, cell-agent discoverability,
and execution fidelity against the prior linear condition.

## 2026-10-30 — Explicit decision-tree invocation

Visual review rejected the previous automatic restoration of the branch surface:
opening a notebook with persisted alternatives must not force the user into a
comparison view. The notebook now returns to its ordinary sequential Jupyter
cell surface on reopen. The decision tree is gated behind an explicit global
comparison action or a `CREATE EXPERIMENT BRANCHES` action exposed by the
companion inside a sequential cell.

The branch renderer now uses a true shared-root structure: the shared input is
the root, parallel experiment lanes are arranged beneath it, and each lane can
expand horizontally into connected cell nodes. The cell companion remains
inside the owning cell rather than becoming an independent workflow panel.
Local TypeScript compilation, labextension bundling, and the 18-test Python
regression suite pass. The source correction is ready for the next RHOAI image
rollout once the current OpenShift session is refreshed.

The companion geometry was also corrected at the DOM boundary. The agent bar is
now appended to the native code-cell root and positioned within that cell’s
bounds; it is no longer anchored to the editor/input wrapper, whose changing
height caused controls to appear between cells or outside the intended cell.
The companion popover remains absolutely positioned and therefore does not
insert vertical layout into the notebook.

The corrected labextension was published to Quay and the RHOAI manifest is
pinned to digest
`sha256:e65b36143339596d51716e22a2ca7a5fd9f520e9c654b83169b8daa730388ecd`
for live verification. The final sizing correction keeps the popover anchored
to the cell while allowing it to use a readable width independent of the
compact trigger button.

Live browser verification measured the companion trigger inside the native cell
at 14 px from the right edge and 8 px from the top edge. Opening the companion
produced a 292 px popover without changing the cell count or editor geometry;
the cell agent returned a response, reload returned to the sequential prompt
surface, and no browser errors were observed.

## 2026-11-01 — Remove fabricated supervisory behavior

The deployed notebook no longer falls back to canned conversational replies,
synthetic workflow cells, or invented experiment branches. A global prompt is
now handled by the live model provider only. If the provider is unavailable,
returns malformed output, or times out, the notebook reports that condition
and makes no notebook mutation. The same transparent failure boundary applies
to cell companions and branch execution.

Deterministic provider fixtures remain available for automated regression tests
and research-layer development, but the deployed RHOAI runtime disables them
with `AI_FIRST_DISABLE_DETERMINISTIC=true`. A live smoke test confirmed that a
greeting with the provider unavailable resulted in “No notebook changes were
made” and created zero generated cells. The local TypeScript build and all 18
Python tests pass. The updated image is deployed and pinned to Quay digest
`sha256:e65b36143339596d51716e22a2ca7a5fd9f520e9c654b83169b8daa730388ecd`.

## 2026-11-01 — MaaS authorization correction

The first live test after disabling deterministic fallback correctly stopped
without creating cells, but the MaaS call returned `403 PermissionDeniedError`.
The notebook image, route, model name, and Secret reference were correct; the
stored API-style credential was not accepted by the gateway. A read-only route
check confirmed that the current authenticated OpenShift user token was
accepted with HTTP 200. The namespace Secret `ai-first-model-access` was
updated from the rejected API-style value to that current cluster credential,
and the notebook StatefulSet was restarted.

The post-restart pod authenticated successfully to the model route, and the
browser smoke test returned a live conversational greeting with zero generated
cells. Deterministic fallback remains disabled, so future credential failure
will remain visible as an unavailable-model state rather than producing
fabricated notebook content. The cluster credential is runtime-only and is
not stored in the repository.

## 2026-11-02 — Notebook cadence and localized cell authorship

The global prompt now clears immediately after submission so the notebook can
receive the next conversational turn without overwriting the prior request.
The View exposes the orchestration cadence: the global supervisor acknowledges
receipt, the notebook controller routes the request, and proposed cell agents
are shown as queued or responded.

The global supervisor remains responsible for sequence, dependencies, and the
approval boundary. After approval, the localized specialist for the next cell
authors that cell's executable code using the current notebook context and
prior-cell identifiers. If localized generation fails, no cell is created.
This preserves ordinary Jupyter stepwise construction while making the
supervisor/cell-agent relationship explicit.

The evaluation substrate is documented in
`docs/KAGGLE_NOTEBOOK_CADENCE.md`: Kaggle handles and pinned versions can
provide reproducible datasets and reference tasks, while the notebook rubric
remains the semantic source of truth. The rubric is provenance, inspection,
task contract, split/preparation, baseline, explicit decision point,
evaluation, and conclusion. The local build and 18-test suite pass. The
updated image is pinned to Quay digest
`sha256:e9e04c863fbe9351960c5bef033af0267bed488d1f9b6675f46aaed6594c32b3`.

The live supervisor and localized cell-agent calls now allow model cold-start
latency rather than failing after the former two-second UI timeout. Thinking
animation remains active while the kernel request is pending, and the no-
fallback rule is unchanged. The timeout-adjusted image is pinned to Quay
digest
`sha256:4377381ab0318705782af365dd72dc46486b216bc8f931139edaeba7302aa6d6`.

The live supervisory contract was tightened so concrete requests to build,
create, train, or implement a pipeline/workflow must return a reviewable
one-cell plan rather than a general explanatory response. Greetings and vague
requests remain conversational. This preserves the user's approval boundary
without embedding a canned workflow. The updated image is pinned to Quay
digest
`sha256:1d7e4c8d7b1898feba873dcb64fa29be3cc2e0dad91b8df4eb51d5c47e5c791c`.

Because the live model still occasionally returned a long explanation for a
concrete pipeline request, the controller now recognizes concrete build/train/
pipeline/workflow intent and routes it into the reviewable one-cell plan state.
The plan context remains the model's live response; the controller does not
invent a pipeline or code. Approval invokes the live planner and then the
localized cell agent. The updated image is pinned to Quay digest
`sha256:1d4dbd6897eabed51dc03616fe02d0a0ef1e1a416827e7522b29cb6f8ef45b77`.

The live blank notebook had accumulated cells from earlier prototype runs,
which made a greeting appear to open into a stale workflow and obscured the
actual source-of-truth interaction. The stale file was backed up in the
persistent workspace and `ai_first_blank.ipynb` was reset to the zero-cell
seed. Generated markdown and code cells now share explicit `aif` metadata so
future cleanup removes the complete generated surface, not only executable
cells. Unused frontend fallback workflow definitions were removed; the
deployed runtime continues to require the live provider and reports failures
without fabricating content. The rebuilt Quay image is
`sha256:bb27e70a51b008b0fcc37a622adcf7a76044322369e1ed7c877d4e3b61f9f5e4`.

## 2026-11-02 — Private research repository established

The reviewed prototype was published to the private GitHub repository
`JayDi11a/jupyter-llm` at the initial milestone commit
`324d188c968c47c7ce05e6c7811d15041b8362e3`. The repository contains the
Jupyter package, labextension, Figma plugin assets, RHOAI deployment manifests,
notebooks, research protocol, cadence rubric, and journal. Runtime credentials,
OpenShift Secrets, `.env` files, dependency directories, caches, and test
artifacts were excluded. Professor and student collaborators can now be
invited through GitHub without exposing cluster credentials or the Quay
runtime secret.

## 2026-11-03 — Kernel-response boundary hardening

The live notebook surfaced a raw `Unexpected end of JSON input` message when
the kernel returned no complete provider payload. The controller now waits for
the notebook session to be ready, captures kernel errors before parsing, and
reports explicit no-response or incomplete-response states. This preserves
the no-mutation safety boundary while making provider and kernel failures
diagnosable. The local TypeScript build and 18-test suite pass. The corrected
Quay image is pinned to
`sha256:5873e5ef0bf18698b0b0354a1b01c209cab911a628c6ec70b1e22a8146885e46`.

## 2026-11-03 — Reviewable localized cell refinement

The cell companion now has a distinct refinement path. A localized cell agent
receives the current native cell source, its declared purpose, inputs, outputs,
and prior-cell context, then returns a proposed revision and short summary.
The proposal is rendered inside that cell for review; the native Jupyter source
is unchanged until the user explicitly selects **APPLY REVISION**. **DISCARD**
leaves the cell unchanged. The global supervisor remains responsible for
workflow order, dependencies, and approval, while the localized agent is
confined to its own cell.

The companion controls were resized and made wrapping/width-bounded so the
agent remains inside the cell rather than hanging between cells or outside the
notebook canvas. The provider validates proposed Python syntax and the cell's
declared contract before a revision can reach the review surface. Local build
and tests pass with 19 tests. The live workbench image is pinned to Quay
digest
`sha256:7e3629020106053f8a4b751310e9eeefc4060914b93c407c99124ffcb804550a`.

## 2026-11-04 — Local contributor condition

The project now supports a contributor test path that does not require
OpenShift, Quay, Figma credentials, or access to the live model route. A
`Makefile` creates a gitignored virtual environment, installs JupyterLab and
the notebook package, builds/registers the labextension, and launches the
blank notebook locally. The deterministic provider is explicitly documented as
the reproducible control condition: it exercises the global conversation,
one-cell-at-a-time materialization, localized companion surface, review/apply
boundary, and branch rendering without pretending to be model inference.

An opt-in `local-live` path accepts the same OpenAI-compatible endpoint
contract used by RHOAI or a local model server. Provider failure remains a
visible no-mutation state. This separates contribution and interaction
evaluation from cluster access while preserving the same code path for the
deployed condition. The local workflow is documented in
`docs/LOCAL_DEVELOPMENT.md`.

## 2026-11-04 — Model portability boundary

Granite is now explicitly treated as one deployment condition rather than a
notebook dependency. The View, Controller, workflow contracts, cell
refinement, validation, and branch model remain provider-independent. The
runtime model is selected through `AI_FIRST_MODEL_ENDPOINT`,
`AI_FIRST_MODEL_NAME`, and the injected credential.

The OpenAI-compatible adapter now supports endpoints that reject the optional
`response_format={"type": "json_object"}` hint: in `auto` mode it retries the
same prompt without that hint and still requires the provider parser and
workflow/cell validators to accept the response. `AI_FIRST_JSON_MODE=off` is
available for endpoints known not to support the parameter. The research
evaluation should hold the prompt suite and notebook context constant while
comparing conversational compliance, one-cell planning, contract validity,
refinement safety, latency, and branch quality across models. The local and
RHOAI provider paths now share this boundary; the live image update is pinned
to Quay digest
`sha256:85a284b64f6aac5082745735111bebf6b63f2697d515546ed55ff4ba5e351f7a`.

## 2026-11-04 — Runtime boundary removed from design tooling

Figma is now historical design input only. The active repository no longer
contains the Figma plugin, REST client, recovery scripts, design binary, shared
design specifications, Figma credentials, or Figma package discovery. The
notebook renderer is named and documented as the deployed JupyterLab View, and
the RHOAI image build copies only the notebook package, notebooks, and compiled
labextension. The deployment init container no longer seeds design artifacts.

The first cleanup image was built for the wrong local architecture and was not
rolled out. It was replaced by an explicit `linux/amd64` build, verified in
Quay, and deployed successfully. The running workbench is pinned to
`sha256:bed54a530ba1abac1abb89c31fc0028f72d7b9f0c897a139dc75d4244c9f0f10`.
Inside the running container, `jupyter_ai_first` is present, `figma_api` is
absent, and the bundled shared-design directory is absent. The local test
suite passes 20 tests. Historical Figma references remain in this journal only
to preserve the research provenance of the visual decision.

## 2026-11-04 — MaaS credential refresh

The deployed global prompt reported HTTP 401 from the dedicated MaaS route.
Read-only checks confirmed that the model service, route, subscription, and
auth policy were healthy; the namespace credential had expired or been
revoked. After authenticating as the authorized `JayDi11a` identity, the
runtime-only notebook Secret was rotated without recording its value. The
notebook pod was restarted and verified from inside the workbench: both the
model listing and chat-completions endpoints returned HTTP 200. The
credential-bearing Kubernetes apply annotation was removed after rotation.

## 2026-11-11 — Cell agent asks before guessing

### Intervention
REFINE CELL previously always returned code, so an ambiguous request such as
"handle the missing values" silently resolved a result-changing choice (drop
versus fill). The localized cell agent may now return one clarifying question
with 2–4 short options instead of a revision. The native cell is unchanged
until the user picks an option; the second request carries the original
instruction plus the chosen answer and must return a reviewable revision
(APPLY / DISCARD as before). A second question is rejected as a provider
error rather than shown.

### Boundaries
- Malformed questions (wrong option count, empty, duplicate, or over-long
  options) are rejected, not repaired.
- The deterministic control provider never asks; a canned question would be
  a fabricated response.
- Out of scope: free-text answers, multiple rounds, planner-level questions,
  storing Q&A history.

### Prompt evidence
Tested only on `qwen2.5-coder:7b` via local Ollama (OpenAI-compatible API,
JSON mode accepted) at temperature 0, with a small prompt set; three runs per
request, which at temperature 0 are near-identical. This is indicative, not a
measured rate.

- A prose-only contract ("normally return code; only when ambiguous, return a
  question") never asked: 0/9 ambiguous runs. The model picked a method itself
  (e.g. `df.dropna()`), which is the behavior this change targets.
- A contract that shows both JSON shapes and asks the model to decide whether
  the request leaves open a result-changing method choice asked on 9/9
  ambiguous runs and on 0/9 clear runs ("fill missing values with the column
  median", "rename df to data", "add a comment explaining this cell").
- Held-out requests with the adopted contract: 3/3 ambiguous requests asked
  ("clean up the data", "remove the bad rows", "normalize the columns");
  4/5 clear requests went straight to code ("add a comment explaining this",
  "sort by column a", "drop column b", "show only the first 5 rows"). "convert
  b to int" asked how to handle missing values first. That is arguably a real
  result-changing choice (`astype(int)` fails on NaN), but the request was
  intended as clear.
- Browser testing found over-asking once the current code already differed
  from the request (e.g. "fill missing values with the column median" on a
  cell containing `df = df.dropna()`). Adding "judge only the requested
  refinement; a request that replaces what the current code does is a clear
  instruction" raised clear-request accuracy on planner cells from 9/12 to
  11/12, with ambiguous requests unchanged at 11/12 (6 clear + 6 ambiguous
  requests × 2 current-code contexts).

### Browser test status (`make local` planner + Ollama for refine)
- Criteria 1–3 pass: question and options shown with the cell unchanged;
  choosing "Drop rows with missing values" produced a normal APPLY / DISCARD
  revision that applied and ran.
- Criterion 5: ASK AGENT, APPLY, and CREATE EXPERIMENT BRANCHES behave as
  before. DISCARD still to be re-checked in the browser.
- Typing a new instruction while a question is shown clears the question and
  sends a fresh request (the hint-line path).
- **Criterion 4 fails on user-authored cells (known issue, not fixed here).**
  Cells without planner metadata get `genericCellAgentSpec`, whose purpose
  reads "Ask about this cell in its current notebook context before changing
  or running it." The 7B model treats that as an instruction: 0/12 clear
  requests went straight to code. Replacing only the purpose with a neutral
  description gave 4/4; the prompt sentence above did not help (still 0/12).
  The same text also skews ASK AGENT: asked "what does this cell do?" about
  `df = df.dropna()`, it answered that the cell "is designed to ask the user
  about the current cell's context." The default purpose is shared code used
  by ASK AGENT, so changing it is left for a team decision.

### Limitations observed
- An answer can still leave a choice open: after "Drop outliers" the model
  chose the z-score rule itself. Option quality depends on the model.
- Revised code used `np` and `stats` without importing them; the existing
  workflow validator did not catch the missing imports.
- Answers can still produce code that fails the cell's declared contract. On
  a planner cell (inputs `data` → outputs `df`), every "Fill …" answer came
  back as `df.fillna(..., inplace=True)`, which does not assign `df` and was
  rejected by the existing validator; "Drop rows" returned `df = df.dropna()`,
  which passes but drops the declared input `data` (it fails with NameError
  after a kernel restart).
- Choosing an option hides the question. If the answered request then fails,
  the user must refine again to see the question; re-showing it on failure is
  a possible follow-up.

### Local testing notes (outside this change)
- With qwen2.5-coder:7b the live planner proposal took about 81 s, beyond the
  30 s limit in the View, so `make local-live` could not create cells. Cells
  were created with `make local`, then refine was pointed at Ollama by setting
  `AI_FIRST_MODEL_*` in the notebook kernel.
- pandas is not a project dependency, and building the lab extension on
  macOS Python 3.13 needed `SSL_CERT_FILE="$(python -m certifi)"`.

### Open questions
- Should the generic cell purpose be a neutral description, given that it
  affects both REFINE CELL and ASK AGENT?
- Does the over/under-asking balance hold on larger hosted models and at
  non-zero temperature?
- Should options be required to name a concrete method, and should
  validation check for undefined names in revised code?
- Should the Q&A be kept with the cell, alongside future version history?

## 2026-11-23 — Branching centralized in the high-level planner

### Decision
Review feedback found cell-level branching too complex for this stage. The
cell agent no longer creates branches. It generates a candidate revision; if
that candidate can change what later cells compute, the planner presents
"keep current" and "apply revision" as branches and finalizes the user's
choice back to the cell (candidate generation → planner review).

### Implementation notes
- Impact detection is static and conservative. Unparseable cells count as
  affected, and in-place edits such as `inplace=True` count as writes.
- Side-by-side runs use isolated kernels seeded with copies of notebook values.
  An output is labeled "same" only when value digests match.
- A revision is dropped if its cell changed during review.
- This builds on merged `main` and does not depend on the unmerged option
  preview branch.

### Verification
- Browser test with a local fake model covered apply, keep, and a cell edited
  during review.
- Browser test with `qwen2.5-coder:7b` via local Ollama: a revision changing
  `df` opened planner review, the comparison showed `df`, `score`, and `final`
  as different with notebook variables unchanged, and applying it updated the
  cell. A comment-only revision skipped the planner.
- Those Ollama runs used controlled downstream cells. With the unmodified
  planner cells, comparison reported `ModuleNotFoundError: pandas` because
  pandas is not a project dependency. A revision reached through a clarifying
  question, and hosted models, have not been tested.

### Limitations and open questions
- Static analysis can miss side effects hidden inside helpers or libraries.
- The planner compares the current cell with one candidate; it does not yet
  ask the model for additional alternatives.
- Functions and classes defined in the notebook cannot be copied to a branch
  kernel, so comparisons that need them report an error.
- How should this merge with the option preview work, which also runs
  candidates in isolated kernels?

## 2026-11-23 — Live plan review before cell creation

### Decision
The original question now produces a reviewable plan before any notebook cell
exists, following the planner mockup: supervisor chat, dependency graph,
editable step inspector, and a Next step / Full plan mode. The planner writes
step contracts only; each cell agent writes code after approval. A failed live
plan is reported and is never replaced with a scripted plan. Planner comparison
now docks at the right because content above Jupyter's windowed cell scroller
could not scroll.

### Verification
- With `qwen2.5-coder:7b` via Ollama, an 8-step plan took about 82 s, a chat
  revision about 50 s, and approval created the first cell in about 5 s.
- A local fake model verified Full plan cell creation and docked panel scrolling.

### Limitations observed
- The model can make unrequested edits during chat revision. In testing it
  reverted a user-edited title and replaced a step to stay within the 8-step
  limit. Both appeared in the preview before APPLY.
- Plans cannot yet be revised after their cells have been created.
- Starting a new plan still removes earlier generated cells (existing behavior).
  The version tree below now keeps a recoverable copy.

## 2026-11-23 — Version tree for plans and generated cells

### Decision
The planner owns a branching history stored in notebook metadata. Plan changes,
created cells, cell revisions, and edits detected at run or switch time become
versions. A planner review keeps the unchosen outcome as a branch. Editing from
an older version starts a new branch, and restoring adds a new version rather
than rewriting history.

### Scope
Versions store the plan, generated cell code, short output summaries, and saved
comparison results. They do not store kernel variables, so cells must be rerun
after switching. Hand-written cells without planner metadata are not versioned
and are left in place by checkout.

### Verification
- Unit tests cover commits, branches, reviews, restore, checkout, and stored data.
- A browser test with a local fake model covered review branching, switching,
  automatic branch creation, comparison, restore, and reload.
- A browser test with `qwen2.5-coder:7b` covered a live plan, first-cell version,
  and reload.
- Browser testing found that overlapping saves caused Jupyter's "File Changed"
  dialog; version saves now wait and collapse into one write.

### Limitations and open questions
- History is limited to 200 versions and 4 MB per notebook.
- Should hand-written cells join the tree once the team settles identity rules?
- Should a saved history be stripped before notebooks are shared or committed?

## 2026-11-23 — Downstream impact review in the planner

### Decision
A cell revision that can affect later cells now opens a planner page showing
the changed variables and dependency path. The user can continue on the current
branch, make a new branch with reviewed suggestions for later cells, or keep the
current code and save the revision as an alternative. ASK AGENT never edits
code; its answer can be turned into a revision that follows the same path.

### Verification
- Unit tests cover dependency paths, suggestion validation, and branch history.
- A browser test with a local fake model covered back, keep, continue, new
  branch, and the ASK AGENT path.
- With `qwen2.5-coder:7b`, changing `df` from a list to a dict produced working
  updates for two later cells, and the comparison ran on both branches.

### Limitations observed
- The model can make unrequested edits. In testing it changed a downstream
  label from `count: {score}` to `count: {score + 1}`, so suggestions must be
  reviewed and can be excluded individually.
- Hand-written downstream cells are flagged but not rewritten.
- Only cell revisions trigger this page. Direct typing in a cell does not.

## 2026-11-23 — Shared planner navigation and step status

### Decision
An audit against the 14 planner user stories found that users could not return
to a plan after approving it. A persistent Plan, Notebook, and Versions bar now
connects those views and shows the current branch and version. An approved plan
opens as a read-only overview with each step marked not created, needs run, or
up to date. A single action runs the generated cells that need it.

Suggested downstream updates and their checkbox choices now survive leaving the
impact page, unless the code they were generated from changes. Placeholder UI
was removed: the hardcoded notebook and kernel names, the view chip, and the
inactive VIEW and FORK buttons.

### Verification
- `make test` passed with 98 tests and 19 subtests.
- A browser test with a local fake model covered draft close and reopen, cell
  creation from the overview, status changes, go to cell, kept suggestions,
  continue on branch, running stale cells, versions, and kernel restart.

### Limitations observed
- Step status follows the plan's declared dependencies, so a wrong dependency
  can produce a wrong status.
- Run records are per page session. After a reload, cells show as needing a run.
- The run action covers generated cells only, not hand-written cells.
- Approved steps still cannot be revised from the plan page.

## 2026-12-02 — Decision checkpoints, step alternatives, and a plan panel

### Decision
Feedback from the 2026-11-24 meeting: the version tree behaved like a stack,
saving after every cell creation, run, and "save before" moment. A checkpoint
is now saved only when something is decided: a plan approved or revised, a
revision applied, a review outcome chosen, or a step alternative added or
picked. Creating and running cells update the current checkpoint instead.
Switching moves the "you are here" marker; unsaved hand edits become one
"Edits before switching" checkpoint, and "restore as new" was removed.

Each step now keeps up to 5 alternatives (A–E). The planner's first cell is
A; the plan panel's **+** adds one from the cell agent ("Ask AI for another
approach") or a copy to edit ("Write my own"); a review that keeps both
outcomes adds one. A hand edit changes the alternative in use rather than
creating one. A step warns ("Built on ① A, now using ① B") when an upstream
step's alternative differs from the one its code was written against; it is
not rewritten.

A docked plan panel beside the notebook lists the approved steps with status,
alternatives, and GO TO CELL. Each generated cell has a header naming its
step (`① Load Data · — → scores`); hovering a cell highlights its step and
hovering a step highlights and scrolls to its cell.

### Verification
- `make test` passed with 129 tests and 19 subtests (15 new history tests).
- Browser test with the scripted planner: approving a plan, creating 3 cells
  one at a time, and running cells twice left 1 checkpoint (previously one per
  cell plus one per run). Adding and choosing an alternative each added one.
  A hand edit followed by a switch added one "Edits before switching"
  checkpoint. History and alternatives survived a reload.
- With `qwen2.5-coder:7b` via Ollama: a 3-step live plan; "Ask AI for another
  approach" on Compute Average returned a different implementation (B), and
  the downstream print step showed the warning. With Ollama stopped, the panel
  reported the connection error and added no alternative or checkpoint.

### Limitations and open questions
- Histories saved in the previous format are cleared with a notice, not
  converted.
- At the 5-alternative limit, a review's revision updates the current
  alternative instead of adding one. Alternatives cannot be deleted.
- An alternative's code is not checked against its neighbors; qwen's B for
  Compute Average used `np` without importing it.
- Fiona's option cards and step alternatives are independent. Should her
  unchosen options become alternatives?

### Follow-up (same day): switching fixes from user testing
- Switching to a version rebuilt its missing cells in reverse order (① ③ ②):
  cells inserted in one notebook transaction were not yet visible when the
  next position was computed. Positions are now counted once, and reordering
  runs in a second transaction. Verified by repeating the user's steps.
- A user left hand edits on a branch, switched away and back, and thought
  the work was lost: it was in the "Edits before switching" child. Those
  entries are now named "v15 + your edits", and switching to a version that
  has one says where the edits are.
- Toggling A ↔ B to compare made one version per click (seven in one test
  session). A switch right after another switch, with nothing else changed,
  now updates that version instead. Adding an alternative still always adds one.
- Alternatives can be removed (× on hover). Removing changes only the list,
  not the notebook or history; versions that used it keep their own code.
  The one in use and the last one cannot be removed, and letters are not
  reused (after removing B, the next is C).
- The ⚠ warning was information with no next step. It now offers RERUN FROM
  HERE (run the changed step and everything after it) and CHECK DOWNSTREAM
  (the existing downstream impact review, with the code the step was written
  for as "before" and the code in use as "after").
- A Save checkpoint button saves current edits as a version ("Saved by you")
  when something changed.
- The global prompt could not be typed into once cells existed: the
  notebook's keydown handler moved focus to the active cell on every key.
  Present on main as well; the prompt now keeps its key and mouse events.
- qwen 7B's "another approach" for Compute Average used `np.mean` with no
  import, so alternative B failed with NameError. The refine instructions now
  ask for imports, and as a safety net the kernel adds imports for a short list
  of conventional aliases (np, pd, plt, sns, math, statistics, random) when the
  code uses one that neither the cell nor the notebook defines. The summary
  says what was added. Applies to REFINE CELL as well (same function).
- Wording pass for new users. Two words instead of five: "version" (a saved
  point; Save checkpoint is now Save version) and "approach" (A/B/C for one
  step). The full-page plan is the "High-level planner"; the side panel is the
  "Sequence". Opening the planner page or Versions hides the Sequence panel,
  which comes back on return, so the steps are never shown twice.
  Chips say where an approach came from; the warning says cause and next step
  (RERUN TO CHECK / ASK AI TO ADAPT IT); cell headers read "uses … · makes …";
  status chips explain why a run is needed; a one-time hint explains the panel;
  "Global supervisor:" prefixes are gone from status messages (the agent is
  called the High-level planner in handoff messages). Caps buttons unchanged:
  that is app-wide style, to raise with the team.

## 2026-12-03/04 — Stories and variants replace the version tree

### Decision
Prof. Coblenz saw the 12/3 demo: versioning and branching ("Branch 3 · v6")
were too confusing. He drew the model as a DAG: steps, each with variants, and
a run is one path through them (V1 = A, B, D; V2 = A, C, E). He also asked for
a clear notional machine, for variants to come from the AI inside a cell
(Fiona's option cards), for variants with different code never to share a
letter, and for the planner to offer several workflows up front.

The new model, worked out with a clickable mockup
(https://claude.ai/artifact/LTfbeU9DpH4Afu5mBqhziY):
- **Steps** are the plan. **Variants** are named ways to do one step ("Drop
  missing rows"), and their code never changes once written: any change makes
  a new variant, so different code never shares a name. A **story** picks one
  variant per step and has only its own steps.
- The story you are on changes when you change it (adding step 4 while on V1
  edits V1; no V3 appears). "Save as new story" is the only way to branch.
- No history beyond Undo (20 steps). Trade-off accepted: going back to "V1 as
  it was yesterday" needs a saved copy.
- Notebooks with the old version tree are converted: the current version
  becomes V1, letters become named variants, branch history is dropped.

This entry covers piece 1 of 4 (stories store + Sequence panel). Still to do:
planner + Sequence on one page without tabs, 2–3 workflows up front, variants
from the cell AI. Spec: docs/superpowers/specs/2026-12-03-stories-and-variants-design.md.

### Verification
- `make test`: 165 passed (61 new stories tests; 46 version-tree tests removed
  with version_tree.py).
- Browser, scripted planner, scratch copy (checklist:
  ~/Downloads/ersp/test-script-stories.md): approve plan → "V1 · Scripted plan";
  edit + run twice → one "Inspect the current data (edited)"; pick original →
  code restored; Save as new story → V2, pick edit in V2, switch to V1 →
  original; Undo; reload keeps story and picks; the demo notebook (old tree,
  "Branch 5 · v11") opened as "V1 · Student Scores Workflow" with its old
  "My copy" approaches as variants and a conversion notice.

### Limitations and open questions
- Undo is global, not per story: after switching to V1, Undo reverts V2's last
  change and switches back to V2. Should switching be undoable, or Undo be per
  story?
- Long variant names: only the picked chip fits; other variants scroll out of
  view to the right.
- A planner review's "new branch" now saves variants in the current story; to
  keep the old setup the user must Save as new story first.
- Final review (fresh reviewer) found two ways to lose work, now fixed: Undo
  after switching stories reverted the other story's change (switching is now
  its own Undo step), and typing a new prompt replaced all stories before the
  plan was approved (now only on approval; cancelling keeps everything). Also
  fixed: Undo keeps an unsaved edit first, re-picked edits no longer change in
  place, plan revisions keep copied cells, and review buttons say "story"
  instead of "branch" ("Try in a new story" now really saves a copy first).
  172 tests pass.

## 2026-12-04 — Workflows, a permanent Steps panel, variant list

- Renamed "story" to **workflow** (W1, W2…) in everything the user sees: it is
  Coblenz's word ("2–3 complete workflows") and "version" implied the old
  time-travel model. Internal names (aif_stories, stories.py) are unchanged.
- The Sequence panel is now **Steps**, always beside the notebook (no Hide, no
  Sequence tab), matching the planner's word for its parts.
- Variants: the sideways-scrolling chip line hid alternatives. Now the variant
  in use shows with its description; "▾ N other ways" lists every alternative
  one per line with a code preview, "Use this", "Remove", and which other
  workflows use it ("also in W1"). Long names wrap.
- Later (Coblenz): per-variant edit history so edits between "(edited)"
  variants aren't lost. Noted in the spec; not started.
- 174 tests pass; checked in the browser on a scratch copy.
- Later 12/4: the prompt box above the notebook is gone. Questions are asked
  in the High-level planner tab's chat: a notebook with no plan opens there,
  and NEW PLAN starts over. The two tabs (High-level planner, Notebook) now
  look like the Undo/Save buttons; the Notebook tab shows the cells with the
  Steps panel beside them. Old notebooks with V1/V2 open as W1/W2.

## 2026-12-04 — Workflows up front (piece 3)

- The planner now offers 1–2 whole **workflows** (a third only if it can say
  why) instead of asking decision questions. Each step lists its variants
  ("Random 80/20 split" / "Stratified split"); each workflow picks one per step
  and has a pitch that states the trade-off. Decision questions are gone: the
  question a step's variants answer is shown as a "Choice:" line on the card.
- Planner page: one card per workflow (first is "✓ recommended"); the graph
  lists each step's variants with the selected workflow's in bold, and dims
  steps that workflow skips. Approve reads "BUILD W1 · CREATE 4 CELLS".
- Approving builds only the chosen workflow. The others appear in the Steps
  panel picker as "(not built)" with a BUILD button that writes only the
  missing cells; steps shared with a built workflow are reused, not rewritten.
  The picker shows each workflow's last result.
- Ask-back for beginners: when the goal or data is unclear the planner asks
  one question that states a default, at most twice, then plans with the
  defaults. Answers are folded into the request the planner drafts from.
  Not checked in the browser (needs a live model); covered by unit tests.
- Bug found in the browser: inserting a new cell at the end and moving it into
  place blanked or duplicated cells in JupyterLab's shared model. New cells are
  now inserted directly at their final position.
- 199 tests pass; checked in the browser on a scratch copy (scripted model).
- Later 12/4: a fresh notebook opens on the original global prompt box again;
  once the first plan arrives the planner page takes over and the box is gone
  for good. Clicking a step in the Steps panel shows one line (first sentence,
  ≤120 chars) of what it does; hover for the full purpose.
- Later 12/4 (demo prep, live qwen2.5-coder:7b): the old demo request listed fixed steps, so
  the planner had no choice to offer (one workflow, by design). A request with a real method
  question ("mean or median, since Eli's 20 is an outlier") gives two workflows every time.
  Three fixes from live runs: (1) a request that already describes the workflow is planned,
  not questioned — the 7B model asked "mean or median?" instead of offering both; ask-back
  stays for vague requests. (2) The 7B model attached the wrong name/pitch to workflows
  ("Drop outliers" on the mean workflow), so card names and pitches are now built from the
  variants each workflow picks. (3) The ask-back prompt makes questions start with the
  default ("I'll…"). Demo script: ~/Downloads/ersp/demo-script.md (top section).
- Later 12/4: "Save as new workflow" no longer piles up identical copies. The first copy is
  allowed (that is how an experiment starts), but saving again from a workflow that matches
  another one exactly is refused: "W3 is the same as W1. Change a step first, or switch to
  W1." Redo was considered and held off (Undo only, per spec).
- Later 12/4: "+ Try another way" in the Steps panel now opens that step's cell AI ("Ask LLM
  about cell", Fiona's flow) with a hint to describe the other way; an applied revision is
  saved as a new way of the step. The panel's own add form (Ask AI to write it / Start from
  the current code) is gone: it duplicated the cell AI and hid behind two clicks.
  Coordination with Fiona on the cell AI's option cards is next.
- Later 12/4: edits fork only when needed. Editing your own "(edited)" variant changes it in
  place, even after moving on, as long as no other workflow uses it. Editing planner/AI code,
  or a variant another workflow uses, still makes a new variant. This stops "(edited) 2, 3, …"
  piling up; the cost is that earlier states of your own edit are kept only through Undo
  (Coblenz's per-variant history would cover that later).
- Cell AI revisions are always saved as a new variant, named after the request ("Use the
  median"), whether applied directly or from the planner review. Checked live with
  qwen2.5-coder:7b: both paths add a variant and keep the planner's variants. The review's
  RUN SIDE BY SIDE still compares downstream results in temporary kernels (73.0 vs 70.0).
  UI says "variant" instead of "way" ("+ New variant", "▾ 2 other variants").
