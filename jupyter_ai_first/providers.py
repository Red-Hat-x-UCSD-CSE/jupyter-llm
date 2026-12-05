"""LLM provider boundary for the AI-first notebook Model.

Providers return structured proposals. They do not render widgets, mutate
notebook state, or execute generated code. That keeps the notebook View stable
while model providers and controller orchestration evolve.
"""

from __future__ import annotations

import json
import os
import time
import ast
from dataclasses import dataclass, field, replace
from typing import Any, Mapping, Protocol, Sequence

from .branches import BranchExperiment, GeneratedCell, ImplementationBranch
from .missing_imports import add_missing_imports


class ProviderError(RuntimeError):
    """Raised when an LLM response cannot be converted into a proposal."""


@dataclass
class LLMProposal:
    plan: dict[str, Any]
    experiment: BranchExperiment
    provider: str
    model: str
    latency_ms: int
    response_id: str | None = None
    fallback: bool = False
    workflow: list[GeneratedCell] = field(default_factory=list)
    decision_point: dict[str, Any] = field(default_factory=dict)

    def metadata(self) -> dict[str, Any]:
        return {
            "provider": self.provider,
            "model": self.model,
            "latency_ms": self.latency_ms,
            "response_id": self.response_id,
            "fallback": self.fallback,
        }


@dataclass
class ConversationResponse:
    """A supervisory turn before any notebook mutation is authorized."""

    kind: str
    message: str
    question: str = ""
    requires_confirmation: bool = False
    plan: dict[str, Any] = field(default_factory=dict)
    provider: str = ""
    model: str = ""
    latency_ms: int = 0


@dataclass(frozen=True)
class CellRevision:
    """A localized cell-agent proposal awaiting user approval."""

    code: str
    summary: str


@dataclass(frozen=True)
class CellClarification:
    """A localized cell-agent question asked instead of guessing.

    Returned by ``refine_cell`` when a refinement request is ambiguous in a way
    that would change the cell's results. The cell is not modified; the user
    picks one option and the View sends a second, answered refine request.
    """

    question: str
    options: tuple[str, ...]


CLARIFICATION_MIN_OPTIONS = 2
CLARIFICATION_MAX_OPTIONS = 4
CLARIFICATION_MAX_OPTION_LENGTH = 80


def refinement_payload(result: CellRevision | CellClarification, available: Any = None) -> dict[str, Any]:
    """Serialize a refine result for the notebook View with an explicit kind.

    ``available`` is the notebook's namespace (names earlier cells defined).
    When given, conventional aliases the code uses but nothing defines, such
    as ``np``, are imported at the top and the summary says so.
    """

    if isinstance(result, CellClarification):
        return {"kind": "clarification", "question": result.question, "options": list(result.options)}
    code, summary = result.code, result.summary
    if available is not None:
        code, added = add_missing_imports(code, available=available)
        if added:
            summary = f"{summary.rstrip()} Added {', '.join(added)}.".strip()
    return {"kind": "revision", "code": code, "summary": summary}


@dataclass(frozen=True)
class WorkflowValidation:
    """Static notebook checks applied before cells reach a kernel."""

    valid: bool
    errors: tuple[str, ...] = ()
    warnings: tuple[str, ...] = ()


def validate_workflow(
    cells: list[GeneratedCell],
    *,
    context_names: tuple[str, ...] = (),
) -> WorkflowValidation:
    """Check that a proposed sequence is coherent Jupyter code.

    This is intentionally provider- and domain-independent. It does not try to
    prove that every data operation is statistically correct; it verifies the
    portable notebook invariants we can standardize: valid Python, unique cell
    identities, backward-only dependencies, declared inputs produced by the
    current notebook context or an earlier cell, and declared outputs that are
    actually assigned by the cell.
    """

    errors: list[str] = []
    warnings: list[str] = []
    ids: set[str] = set()
    known: set[str] = set(context_names) | {"data", "display"}

    for index, cell in enumerate(cells):
        label = f"cell {index + 1} ({cell.id or cell.title})"
        if not cell.id:
            errors.append(f"{label} has no id")
        elif cell.id in ids:
            errors.append(f"{label} duplicates cell id {cell.id!r}")
        ids.add(cell.id)

        try:
            tree = ast.parse(cell.code or "", mode="exec")
        except SyntaxError as error:
            errors.append(f"{label} has invalid Python: {error.msg}")
            continue

        dependencies = set(cell.depends_on)
        prior_ids = {prior.id for prior in cells[:index]}
        missing = sorted(dependencies - prior_ids)
        if missing:
            errors.append(f"{label} depends on a later or unknown cell: {', '.join(missing)}")

        loaded = {
            node.id
            for node in ast.walk(tree)
            if isinstance(node, ast.Name) and isinstance(node.ctx, ast.Load)
        }
        assigned = {
            node.id
            for node in ast.walk(tree)
            if isinstance(node, ast.Name) and isinstance(node.ctx, (ast.Store, ast.Param))
        }
        declared_inputs = {value for value in cell.inputs if value.isidentifier()}
        undeclared_inputs = sorted((declared_inputs | (loaded & known)) - known)
        # Only declared inputs are enforceable without executing the notebook;
        # arbitrary names inside a library call may be imported or resolved by
        # the kernel. The declared contract, however, must be satisfiable.
        if declared_inputs - known:
            errors.append(
                f"{label} requires inputs not available from this sequence: "
                f"{', '.join(sorted(declared_inputs - known))}"
            )

        declared_outputs = {value for value in cell.outputs if value.isidentifier()}
        missing_outputs = sorted(declared_outputs - assigned)
        if missing_outputs:
            errors.append(
                f"{label} declares outputs not assigned by its code: "
                f"{', '.join(missing_outputs)}"
            )

        known.update(assigned)
        known.update(declared_outputs)
        imported = {
            alias.asname or alias.name.split(".")[0]
            for node in ast.walk(tree)
            if isinstance(node, ast.Import)
            for alias in node.names
        }
        imported.update(
            alias.asname or alias.name
            for node in ast.walk(tree)
            if isinstance(node, ast.ImportFrom)
            for alias in node.names
        )
        known.update(imported)
        if index < len(cells) - 1 and not declared_outputs:
            warnings.append(f"{label} has no declared outputs for downstream review")

    return WorkflowValidation(valid=not errors, errors=tuple(errors), warnings=tuple(warnings))


class LLMProvider(Protocol):
    """Provider contract consumed by the Model."""

    def converse(
        self,
        request: str,
        history: Sequence[Mapping[str, str]] = (),
        context: Sequence[str] = (),
        may_ask: bool = True,
    ) -> ConversationResponse:
        ...

    def propose(self, request: str) -> LLMProposal:
        ...

    def generate_cell(
        self,
        *,
        request: str,
        cell: GeneratedCell,
        prior_cell_ids: list[str],
    ) -> GeneratedCell:
        ...

    def refine_cell(
        self,
        *,
        request: str,
        cell: GeneratedCell,
        current_code: str,
        prior_cell_ids: list[str],
        clarification_question: str | None = None,
        clarification_answer: str | None = None,
    ) -> CellRevision | CellClarification:
        ...

    def respond_to_cell(
        self,
        *,
        role: str,
        title: str,
        purpose: str,
        inputs: list[str],
        outputs: list[str],
        question: str,
    ) -> str:
        ...


def default_plan() -> dict[str, Any]:
    return {
        "status": "PLAN READY FOR REVIEW",
        "title": "I will build a sequential, inspectable ML workflow",
        "steps": [
            "Inspect the data already available in the notebook kernel.",
            "Define the target, features, and train/test split.",
            "Prepare preprocessing that can be reused by candidate models.",
            "Pause at a decision point before creating experiment branches.",
        ],
    }


def default_workflow() -> list[GeneratedCell]:
    """A realistic sequential ML path shared by all later experiments."""

    return [
        GeneratedCell(
            id="inspect-data",
            title="Inspect the current data",
            purpose="Use the data object already present in the notebook; do not reload it from disk.",
            code=(
                "import pandas as pd\n\n"
                "df = data.copy() if hasattr(data, 'copy') else pd.DataFrame(data)\n"
                "display(df.head())\n"
                "display(df.dtypes)\n"
                "display(df.isna().sum())"
            ),
            agent_role="Data audit specialist",
            inputs=["data"],
            outputs=["df", "data quality summary"],
        ),
        GeneratedCell(
            id="define-features",
            title="Define target and features",
            purpose="Make the modeling contract explicit before any model is selected.",
            code=(
                "target_candidates = [c for c in df.columns if c.lower() in "
                "{'target', 'label', 'retention', 'retained'}]\n"
                "target_column = target_candidates[0] if target_candidates else df.columns[-1]\n"
                "X = df.drop(columns=[target_column])\n"
                "y = df[target_column]"
            ),
            depends_on=["inspect-data"],
            agent_role="Feature definition specialist",
            inputs=["df"],
            outputs=["X", "y", "target_column"],
        ),
        GeneratedCell(
            id="split-data",
            title="Split train and test data",
            purpose="Create a reproducible holdout before comparing implementations.",
            code=(
                "from sklearn.model_selection import train_test_split\n\n"
                "X_train, X_test, y_train, y_test = train_test_split(\n"
                "    X, y, test_size=0.2, random_state=42\n"
                ")"
            ),
            depends_on=["define-features"],
            agent_role="Experiment design specialist",
            inputs=["X", "y"],
            outputs=["X_train", "X_test", "y_train", "y_test"],
        ),
        GeneratedCell(
            id="prepare-features",
            title="Prepare reusable preprocessing",
            purpose="Keep preprocessing identical across candidate models so the comparison is meaningful.",
            code=(
                "from sklearn.compose import ColumnTransformer\n"
                "from sklearn.impute import SimpleImputer\n"
                "from sklearn.pipeline import Pipeline\n"
                "from sklearn.preprocessing import OneHotEncoder, StandardScaler\n\n"
                "numeric_features = X_train.select_dtypes(include='number').columns\n"
                "categorical_features = X_train.select_dtypes(exclude='number').columns\n"
                "preprocessor = ColumnTransformer([\n"
                "    ('numeric', Pipeline([('impute', SimpleImputer(strategy='median')), "
                "('scale', StandardScaler())]), numeric_features),\n"
                "    ('categorical', Pipeline([('impute', SimpleImputer(strategy='most_frequent')), "
                "('encode', OneHotEncoder(handle_unknown='ignore'))]), categorical_features),\n"
                "])"
            ),
            depends_on=["split-data"],
            agent_role="Preprocessing specialist",
            inputs=["X_train", "X_test"],
            outputs=["preprocessor", "numeric_features", "categorical_features"],
        ),
    ]


def default_decision_point() -> dict[str, Any]:
    return {
        "title": "Choose a model implementation",
        "description": "The shared preparation is complete. Branch only now to compare independent model choices.",
        "action": "Compare experiments",
    }


def workflow_for_request(request: str) -> list[GeneratedCell]:
    """Return the smallest safe proposal for an approved request."""

    normalized = request.lower()
    pipeline_terms = ("workflow", "pipeline", "train a model", "build a model", "modeling workflow")
    if any(term in normalized for term in pipeline_terms) or ("build" in normalized and "model" in normalized):
        return default_workflow()
    if any(term in normalized for term in ("inspect", "profile", "show", "summarize", "summarise")):
        return [
            GeneratedCell(
                id="inspect-current-context",
                title="Inspect the current notebook context",
                purpose=(
                    "Use the existing object in the notebook. Adapt the object name "
                    "with the cell companion if the current cell uses a different name."
                ),
                code=(
                    "# Notebook-native inspection; no files, imports, or new dependencies.\n"
                    "if 'data' not in globals():\n"
                    "    raise NameError(\"Choose the existing notebook object to inspect.\")\n"
                    "display(data.head() if hasattr(data, 'head') else data)"
                ),
                agent_role="Data context companion",
                inputs=["existing notebook object"],
                outputs=["inspection result"],
            )
        ]
    return [
        GeneratedCell(
            id="notebook-next-step",
            title="Continue from the active notebook cell",
            purpose="Propose one inspectable next step using the current notebook context.",
            code=(
                "# Proposed next step; review the cell context before running.\n"
                "# Ask the cell companion to adapt this cell to the existing variables."
            ),
            agent_role="Notebook context companion",
            inputs=["active cell context"],
            outputs=["reviewed next step"],
        )
    ]


class DeterministicProvider:
    """Reproducible provider for UI and evaluation runs without an LLM."""

    name = "deterministic-mock"
    model = "branch-fixture-v1"

    def converse(
        self,
        request: str,
        history: Sequence[Mapping[str, str]] = (),
        context: Sequence[str] = (),
        may_ask: bool = True,
    ) -> ConversationResponse:
        """Hold the notebook at conversation until the user authorizes a plan.

        This deliberately does not infer a workflow from greetings or vague
        prompts. It is the deterministic stand-in for the supervisory agent
        used by the deployed prototype when no model endpoint is configured.
        """

        started = time.perf_counter()
        text = request.strip()
        normalized = text.lower().strip(" .,!?;:")
        greeting = normalized in {
            "hi", "hello", "hey", "hello there", "good morning", "good afternoon",
            "good evening", "thanks", "thank you",
        }
        if greeting or len(text.split()) <= 1:
            return ConversationResponse(
                kind="conversation",
                message=(
                    "Hello — I’m the global supervisor for this notebook. "
                    "I will not create cells until we agree on the next step."
                ),
                question="What would you like to understand or build?",
                provider=self.name,
                model=self.model,
                latency_ms=round((time.perf_counter() - started) * 1000),
            )

        task_words = {
            "analyze", "analyse", "inspect", "explain", "compare", "clean", "transform",
            "plot", "visualize", "visualise", "model", "train", "predict", "classify",
            "regress", "prepare", "profile", "summarize", "summarise", "calculate",
            "build", "create", "evaluate", "find", "show",
        }
        has_task = any(word in task_words for word in normalized.replace("/", " ").split())
        if not has_task:
            return ConversationResponse(
                kind="clarification",
                message=(
                    "I understand the request, but I do not yet have an actionable "
                    "notebook task. I need a goal before I ask a cell to do work."
                ),
                question=(
                    "What should the notebook do, and which existing notebook object "
                    "or cell should it use?"
                ),
                provider=self.name,
                model=self.model,
                latency_ms=round((time.perf_counter() - started) * 1000),
            )

        return ConversationResponse(
            kind="plan",
            message=(
                f"I can help with {text}. I’ll start with one cell only, using the "
                "existing notebook context, and wait for your review before creating "
                "another cell."
            ),
            question="Should I prepare the next cell?",
            requires_confirmation=True,
            plan={
                "title": "Review the next notebook-native step",
                "steps": [
                    "Use the current notebook state and active cell context.",
                    "Propose one small, inspectable cell before adding code.",
                    "Wait for review before creating the next cell.",
                ],
            },
            provider=self.name,
            model=self.model,
            latency_ms=round((time.perf_counter() - started) * 1000),
        )

    def propose(self, request: str) -> LLMProposal:
        started = time.perf_counter()
        workflow = workflow_for_request(request)
        validation = validate_workflow(workflow)
        if not validation.valid:
            workflow = workflow_for_request("Inspect the current notebook context")
        return LLMProposal(
            plan=default_plan(),
            experiment=BranchExperiment.mock(request),
            provider=self.name,
            model=self.model,
            latency_ms=round((time.perf_counter() - started) * 1000),
            fallback=False,
            workflow=workflow,
            decision_point=default_decision_point(),
        )

    def respond_to_cell(
        self,
        *,
        role: str,
        title: str,
        purpose: str,
        inputs: list[str],
        outputs: list[str],
        question: str,
    ) -> str:
        input_text = ", ".join(inputs) or "the current notebook state"
        output_text = ", ".join(outputs) or "a cell result"
        return (
            f"{role} is reviewing '{title}'. I will use {input_text} for this step "
            f"and report {output_text} to the global supervisor. "
            f"Question received: {question}"
        )

    def generate_cell(
        self,
        *,
        request: str,
        cell: GeneratedCell,
        prior_cell_ids: list[str],
    ) -> GeneratedCell:
        """Keep the deterministic control condition structurally local."""

        if cell.code:
            return cell
        # A step restored from a saved workflow has no code: use the scripted code,
        # and the one scripted alternative (a stratified split) when it is the approach.
        if cell.id == "split-data" and "Approach: Stratified split" in cell.purpose:
            return replace(cell, code=(
                "from sklearn.model_selection import train_test_split\n\n"
                "X_train, X_test, y_train, y_test = train_test_split(\n"
                "    X, y, test_size=0.2, random_state=42, stratify=y\n"
                ")"
            ))
        scripted = next((item for item in default_workflow() if item.id == cell.id), None)
        return replace(cell, code=scripted.code) if scripted else cell

    def refine_cell(
        self,
        *,
        request: str,
        cell: GeneratedCell,
        current_code: str,
        prior_cell_ids: list[str],
        clarification_question: str | None = None,
        clarification_answer: str | None = None,
    ) -> CellRevision:
        """Keep the deterministic control condition unchanged.

        The control provider never asks clarifying questions: a canned
        question would be a fabricated response (see CONTRIBUTING.md).
        """

        return CellRevision(
            code=current_code,
            summary="The control provider does not propose a code revision.",
        )


class OpenAICompatibleProvider:
    """Structured proposal adapter for an OpenAI-compatible endpoint."""

    name = "openai-compatible"

    def __init__(self, *, model: str, api_key: str | None, base_url: str | None):
        try:
            from openai import OpenAI
        except ImportError as error:
            raise ProviderError("Install the openai extra to use a live provider") from error
        options: dict[str, str] = {"api_key": api_key or "not-needed"}
        if base_url:
            options["base_url"] = base_url
        self.client = OpenAI(**options)
        self.model = model
        self.json_mode = os.getenv("AI_FIRST_JSON_MODE", "auto").lower()

    def complete_json(self, *, system: str, user: str) -> dict[str, Any]:
        """Ask for one JSON object, normalizing transport failures."""

        try:
            response = self._chat_completion(
                messages=[{"role": "system", "content": system}, {"role": "user", "content": user}],
                structured=True,
            )
        except Exception as error:
            raise ProviderError(f"Live provider request failed ({type(error).__name__}): {error}") from error
        return _parse_json_payload(response.choices[0].message.content or "{}")

    def _chat_completion(self, *, messages: list[dict[str, str]], structured: bool = False) -> Any:
        """Call a compatible chat endpoint while tolerating limited JSON support.

        ``auto`` asks for JSON mode first, then retries without the optional
        ``response_format`` parameter when an endpoint explicitly rejects it.
        The prompts still require JSON and the parser remains the final
        contract check, so this does not weaken provider validation.
        Set ``AI_FIRST_JSON_MODE=off`` for endpoints known not to implement
        structured-output hints.
        """

        options: dict[str, Any] = {
            "model": self.model,
            "messages": messages,
            "temperature": 0,
        }
        requested_json = structured and self.json_mode != "off"
        if requested_json:
            options["response_format"] = {"type": "json_object"}
        try:
            return self.client.chat.completions.create(**options)
        except Exception as error:
            message = str(error).lower()
            json_capability_error = any(
                marker in message
                for marker in (
                    "response_format",
                    "json_object",
                    "structured output",
                    "unsupported parameter",
                )
            )
            if not requested_json or self.json_mode != "auto" or not json_capability_error:
                raise
            options.pop("response_format", None)
            return self.client.chat.completions.create(**options)

    def converse(
        self,
        request: str,
        history: Sequence[Mapping[str, str]] = (),
        context: Sequence[str] = (),
        may_ask: bool = True,
    ) -> ConversationResponse:
        """Ask the supervisory model for a non-mutating conversational turn."""

        started = time.perf_counter()
        response = self._chat_completion(
            messages=[
                {
                    "role": "system",
                    "content": (
                        "You are the global supervisor inside a Jupyter notebook. "
                        "Have a real conversation before changing notebook state. "
                        "Greetings and vague requests must receive a helpful reply "
                        "without proposing cells. For a concrete task, explain one "
                        "small notebook-native next step and ask for confirmation. "
                        "When the user asks to build, create, train, or implement a "
                        "pipeline, workflow, model, or data-training step, you MUST "
                        "return kind='plan', requires_confirmation=true, and a plan "
                        "request, unless a clarifying question below is needed first. Do not answer that request as a "
                        "general explanation or a completed multi-step workflow. "
                        "After confirmation, create only that cell and wait for the "
                        "user before proposing the next one. "
                        "Never invent a complete workflow, libraries, files, or data. "
                        "Return only JSON with kind (conversation, clarification, or plan), "
                        "message, question, requires_confirmation, and plan. "
                        f"Notebook variables: {', '.join(context) or 'none'}. "
                        "Before a plan, if the goal or a key data fact (for example which column "
                        "is the outcome, or which dataset) cannot be inferred from the conversation "
                        "or the notebook variables and would change the plan, return "
                        "kind='clarification' with one question that states the default you will "
                        "use if the user does not say (for example: I'll treat survived as the "
                        "outcome; say if you meant another column). The question starts with "
                        "'I'll' and names the default. Ask one question at a time. Never ask the "
                        "user to choose a method (mean or median, drop or fill missing values, keep "
                        "or remove outliers, which model): the plan offers those as alternative "
                        "workflows, so for a method choice return kind='plan' with "
                        "requires_confirmation true. If the user describes the data in the request "
                        "(for example a hardcoded list), do not ask about it."
                        + ("" if may_ask else " Do not ask any more questions; use your stated defaults and return kind='plan'.")
                    ),
                },
                *[{"role": "assistant" if item.get("role") == "assistant" else "user", "content": str(item.get("content") or "")} for item in history],
                {"role": "user", "content": request},
            ],
            structured=True,
        )
        payload = _parse_json_payload(response.choices[0].message.content or "{}")
        kind = str(payload.get("kind") or "clarification")
        if kind not in {"conversation", "clarification", "plan"}:
            kind = "clarification"
        if kind == "clarification" and not may_ask:
            # Out of questions: plan with the defaults already stated.
            kind, payload["requires_confirmation"] = "plan", True
        raw_plan = payload.get("plan")
        plan = raw_plan if isinstance(raw_plan, dict) else {}
        return ConversationResponse(
            kind=kind,
            message=str(payload.get("message") or "What would you like to do in this notebook?"),
            question=str(payload.get("question") or ""),
            requires_confirmation=bool(payload.get("requires_confirmation")) and kind == "plan",
            plan=plan,
            provider=self.name,
            model=self.model,
            latency_ms=round((time.perf_counter() - started) * 1000),
        )

    def propose(self, request: str) -> LLMProposal:
        started = time.perf_counter()
        prompt = f"""
You are the planning layer of an AI-first Jupyter notebook.
Return only valid JSON. Do not execute code.
The user request is: {request!r}

Use this shape:
{{
  "plan": {{"status": "PLAN READY FOR REVIEW", "title": "...", "steps": ["..."]}},
  "workflow": [
    {{"id": "inspect-data", "title": "Inspect the current data", "purpose": "...", "code": "...", "depends_on": [], "agent_role": "Data audit specialist", "inputs": ["data"], "outputs": ["df"], "reports_to": "global-supervisor"}}
  ],
  "decision_point": {{"title": "Choose a model implementation", "description": "...", "action": "Compare experiments"}},
  "branches": [
    {{"id": "branch-a", "label": "...", "hypothesis": "...", "cells": [
      {{"id": "context", "title": "...", "purpose": "...", "code": "...", "depends_on": [], "agent_role": "...", "inputs": [], "outputs": [], "reports_to": "global-supervisor"}}
    ]}}
  ]
}}
Only propose cells after the user has explicitly confirmed a concrete plan.
For inspection, explanation, or profiling requests, return one small next
cell. Do not expand those requests into a generic machine-learning pipeline.
Only return a multi-cell sequential workflow when the request explicitly asks
for a workflow, pipeline, or model-building sequence. The workflow must use
normal Jupyter semantics: each cell consumes variables produced by earlier
cells, and the shared preparation must finish before a decision point. Return
candidate branches as alternatives anchored at that decision point; the
controller will materialize them only when the user chooses to compare
experiments. Return as many branches as the request calls for, but never
create branches merely because a prompt was submitted. Generated code is
proposed only.
It must use variables already available in the notebook; never invent a
filename, call `read_csv`, download data, or read from the filesystem or
network. If the request refers to `data`, use the existing `data` variable
directly. Use only fields present in the supplied context schema; if the
schema is insufficient, make the first cell inspect it rather than guessing.
Prefer multiple small cells with explicit dependencies over one opaque cell.
""".strip()
        for attempt in range(2):
            try:
                response = self._chat_completion(
                    messages=[
                        {
                            "role": "system",
                            "content": "You are a planning layer. Return only valid JSON; never include markdown fences.",
                        },
                        {"role": "user", "content": prompt},
                    ],
                    structured=True,
                )
                output_text = response.choices[0].message.content or ""
                payload = _parse_json_payload(output_text)
                experiment = _experiment_from_payload(request, payload)
                plan = _normalize_plan(payload.get("plan"))
                workflow = _workflow_from_payload(payload, request)
                return LLMProposal(
                    plan=plan,
                    experiment=experiment,
                    provider=self.name,
                    model=self.model,
                    latency_ms=round((time.perf_counter() - started) * 1000),
                    response_id=getattr(response, "id", None),
                    workflow=workflow,
                    decision_point=_decision_from_payload(payload),
                )
            except (AttributeError, KeyError, TypeError, ValueError, json.JSONDecodeError, ProviderError) as error:
                if attempt == 0:
                    prompt += (
                        "\n\nCorrection: the previous proposal was invalid. "
                        "Return at least two complete branches in the required JSON shape, "
                        "preserving any branch count requested by the user."
                    )
                    continue
                raise ProviderError(f"Could not parse structured provider output: {error}") from error
            except Exception as error:
                if attempt == 0:
                    prompt += (
                        "\n\nCorrection: retry the structured proposal once; "
                        "return at least two complete branches and preserve any "
                        "branch count requested by the user."
                    )
                    continue
                # Normalize SDK/network/authentication failures at the provider
                # boundary so the Model can preserve the deterministic control
                # condition instead of breaking the widget.
                raise ProviderError(
                    f"Live provider request failed ({type(error).__name__}): {error}"
                ) from error

    def respond_to_cell(
        self,
        *,
        role: str,
        title: str,
        purpose: str,
        inputs: list[str],
        outputs: list[str],
        question: str,
    ) -> str:
        response = self._chat_completion(
            messages=[
                {
                    "role": "system",
                    "content": (
                        f"You are the {role} inside a Jupyter notebook cell named '{title}'. "
                        "Answer briefly and concretely. Respect the cell's purpose and never "
                        "pretend to have executed code. Report implications to the global supervisor."
                    ),
                },
                {
                    "role": "user",
                    "content": (
                        f"Cell purpose: {purpose}\n"
                        f"Inputs: {', '.join(inputs) or 'not specified'}\n"
                        f"Outputs: {', '.join(outputs) or 'not specified'}\n"
                        f"Question: {question}"
                    ),
                },
            ],
        )
        return (response.choices[0].message.content or "The cell agent returned no text.").strip()

    def generate_cell(
        self,
        *,
        request: str,
        cell: GeneratedCell,
        prior_cell_ids: list[str],
    ) -> GeneratedCell:
        """Have the localized cell agent author only its own executable cell."""

        response = self._chat_completion(
            messages=[
                {
                    "role": "system",
                    "content": (
                        f"You are the localized {cell.agent_role} inside one Jupyter cell. "
                        "The global supervisor owns the notebook plan; you own this cell's "
                        "executable content. Return only valid JSON with a code string. "
                        "Use only variables from the current notebook context or prior cells. "
                        "Do not download data, read files, install packages, or pretend to "
                        "have executed the code. Keep the cell focused on its stated purpose."
                    ),
                },
                {
                    "role": "user",
                    "content": (
                        f"Global request: {request}\n"
                        f"Cell id: {cell.id}\n"
                        f"Cell title: {cell.title}\n"
                        f"Cell purpose: {cell.purpose}\n"
                        f"Inputs: {', '.join(cell.inputs) or 'current notebook context'}\n"
                        f"Outputs: {', '.join(cell.outputs) or 'cell result'}\n"
                        f"Prior cells: {', '.join(prior_cell_ids) or 'none'}"
                    ),
                },
            ],
            structured=True,
        )
        payload = _parse_json_payload(response.choices[0].message.content or "{}")
        code = payload.get("code")
        if not isinstance(code, str) or not code.strip():
            raise ProviderError("The localized cell agent returned no executable code")
        return GeneratedCell(
            id=cell.id,
            title=cell.title,
            purpose=cell.purpose,
            code=code.strip(),
            depends_on=list(cell.depends_on),
            agent_role=cell.agent_role,
            inputs=list(cell.inputs),
            outputs=list(cell.outputs),
            reports_to=cell.reports_to,
        )

    def refine_cell(
        self,
        *,
        request: str,
        cell: GeneratedCell,
        current_code: str,
        prior_cell_ids: list[str],
        clarification_question: str | None = None,
        clarification_answer: str | None = None,
    ) -> CellRevision | CellClarification:
        """Ask the localized agent for a reviewable revision to one cell.

        On a first request the agent may instead return a ``CellClarification``
        when the request is ambiguous in a result-changing way. Once the user
        has answered (``clarification_answer`` is set), only code is accepted.
        """

        answered = bool(clarification_answer and clarification_answer.strip())
        if answered:
            response_contract = (
                "The user has already answered your clarifying question. Return only "
                "valid JSON with exactly a code string and a short summary. Do not ask "
                "another question."
            )
        else:
            # Showing both reply shapes and an explicit decision step matters for
            # small local models: with prose-only guidance, qwen2.5-coder:7b
            # always picked a method itself (e.g. dropna) instead of asking.
            response_contract = (
                "Return only valid JSON in one of two shapes. "
                'Shape 1, a revision: {"code": "...", "summary": "..."}. '
                'Shape 2, a clarifying question: {"question": "...", "options": ["...", "..."]} '
                f"with {CLARIFICATION_MIN_OPTIONS} to {CLARIFICATION_MAX_OPTIONS} short, "
                "distinct options and no code. "
                "Before writing code, decide: does the request leave open a choice "
                "between methods that would give different results (for example, "
                "dropping versus filling missing values, or which outlier rule to use)? "
                "If yes, you must use shape 2 and let the user choose; do not pick for "
                "them. If the request already states the method, or the choice cannot "
                "change results (naming, style, formatting), use shape 1. Judge only "
                "the requested refinement: the cell title, purpose, inputs, and outputs "
                "describe the cell and are not instructions to ask, and a request that "
                "replaces what the current code does is a clear instruction, not an "
                "ambiguity."
            )
        clarification_context = (
            f"Your clarifying question: {clarification_question or ''}\n"
            f"User's answer: {clarification_answer}\n"
            if answered
            else ""
        )
        response = self._chat_completion(
            messages=[
                {
                    "role": "system",
                    "content": (
                        f"You are the localized {cell.agent_role} inside one Jupyter cell. "
                        "The global supervisor owns workflow order, dependencies, and approval. "
                        f"You may revise only this cell. {response_contract} Preserve the cell's purpose, "
                        "declared inputs, declared outputs, and prior-cell dependencies. "
                        "Use only current notebook variables or prior cells. Import every module "
                        "the code uses at the top of the cell (for example, import numpy as np). Do not download "
                        "data, read files, install packages, or pretend to execute code."
                    ),
                },
                {
                    "role": "user",
                    "content": (
                        f"Global request: {request}\n"
                        f"Cell id: {cell.id}\n"
                        f"Cell title: {cell.title}\n"
                        f"Cell purpose: {cell.purpose}\n"
                        f"Inputs: {', '.join(cell.inputs) or 'current notebook context'}\n"
                        f"Outputs: {', '.join(cell.outputs) or 'cell result'}\n"
                        f"Prior cells: {', '.join(prior_cell_ids) or 'none'}\n"
                        f"Current code:\n{current_code}\n\n"
                        f"Requested refinement: {request}\n"
                        f"{clarification_context}"
                    ),
                },
            ],
            structured=True,
        )
        payload = _parse_json_payload(response.choices[0].message.content or "{}")
        if payload.get("question") not in (None, ""):
            if answered:
                raise ProviderError(
                    "The localized cell agent asked another question instead of returning code"
                )
            return _clarification_from_payload(payload)
        code = payload.get("code")
        if not isinstance(code, str) or not code.strip():
            raise ProviderError("The localized cell agent returned no revised code")
        try:
            ast.parse(code, mode="exec")
        except SyntaxError as error:
            raise ProviderError(f"The localized cell agent returned invalid Python: {error.msg}") from error
        revised_cell = GeneratedCell(
            id=cell.id,
            title=cell.title,
            purpose=cell.purpose,
            code=code.strip(),
            depends_on=list(cell.depends_on),
            agent_role=cell.agent_role,
            inputs=list(cell.inputs),
            outputs=list(cell.outputs),
            reports_to=cell.reports_to,
        )
        validation = validate_workflow(
            [revised_cell],
            context_names=tuple(value for value in cell.inputs if value.isidentifier()),
        )
        if not validation.valid:
            raise ProviderError(
                "The localized cell revision failed its contract: "
                + "; ".join(validation.errors)
            )
        return CellRevision(
            code=revised_cell.code,
            summary=str(payload.get("summary") or "The localized agent proposed a revision for review."),
        )


def build_provider() -> LLMProvider:
    endpoint = os.getenv("AI_FIRST_MODEL_ENDPOINT")
    api_key = os.getenv("AI_FIRST_MODEL_API_KEY") or os.getenv("OPENAI_API_KEY")
    model = os.getenv("AI_FIRST_MODEL_NAME") or os.getenv("OPENAI_MODEL", "gpt-5")
    if endpoint or api_key:
        return OpenAICompatibleProvider(model=model, api_key=api_key, base_url=endpoint)
    if os.getenv("AI_FIRST_DISABLE_DETERMINISTIC", "").lower() in {"1", "true", "yes"}:
        raise ProviderError("No live model provider is configured")
    return DeterministicProvider()


def _experiment_from_payload(request: str, payload: dict[str, Any]) -> BranchExperiment:
    raw_branches = payload.get("branches")
    if not isinstance(raw_branches, list) or len(raw_branches) < 2:
        raise ProviderError("The provider must return at least two branches")
    branches: list[ImplementationBranch] = []
    for branch_index, raw_branch in enumerate(raw_branches):
        if not isinstance(raw_branch, dict):
            raise ProviderError("A branch proposal is not an object")
        raw_cells = raw_branch.get("cells")
        if not isinstance(raw_cells, list) or not raw_cells:
            raise ProviderError("Each branch must contain at least one cell")
        cells = [_normalize_cell(cell, index) for index, cell in enumerate(raw_cells)]
        if not cells:
            raise ProviderError("A branch contains no valid cells")
        branches.append(
            ImplementationBranch(
                id=str(raw_branch.get("id", f"branch-{branch_index + 1}")),
                label=str(
                    raw_branch.get("label")
                    or raw_branch.get("branch")
                    or f"Implementation {branch_index + 1}"
                ),
                hypothesis=str(
                    raw_branch.get("hypothesis")
                    or raw_branch.get("description")
                    or "Alternative implementation"
                ),
                cells=cells,
            )
        )
    return BranchExperiment(request=request, branches=branches)


def _parse_json_payload(raw: str) -> dict[str, Any]:
    """Parse JSON even when a model wraps it in a markdown code fence."""

    text = raw.strip()
    if text.startswith("```"):
        text = text.removeprefix("```").removeprefix("json").removesuffix("```").strip()
    start, end = text.find("{"), text.rfind("}")
    if start >= 0 and end > start:
        text = text[start : end + 1]
    payload = json.loads(text)
    if not isinstance(payload, dict):
        raise ProviderError("The provider returned a non-object JSON proposal")
    return payload


def _clarification_from_payload(payload: dict[str, Any]) -> CellClarification:
    """Validate a model-proposed clarifying question; never invent one."""

    question = payload.get("question")
    if not isinstance(question, str) or not question.strip():
        raise ProviderError("The localized cell agent returned an empty clarifying question")
    raw_options = payload.get("options")
    if not isinstance(raw_options, list):
        raise ProviderError("The localized cell agent's question had no options list")
    options: list[str] = []
    for raw in raw_options:
        if not isinstance(raw, str) or not raw.strip():
            raise ProviderError("The localized cell agent returned an empty answer option")
        option = " ".join(raw.split())
        if len(option) > CLARIFICATION_MAX_OPTION_LENGTH:
            raise ProviderError("The localized cell agent returned an answer option that is too long")
        if option.casefold() in (existing.casefold() for existing in options):
            raise ProviderError("The localized cell agent returned duplicate answer options")
        options.append(option)
    if not CLARIFICATION_MIN_OPTIONS <= len(options) <= CLARIFICATION_MAX_OPTIONS:
        raise ProviderError(
            f"The localized cell agent must offer {CLARIFICATION_MIN_OPTIONS} to "
            f"{CLARIFICATION_MAX_OPTIONS} answer options, not {len(options)}"
        )
    return CellClarification(question=question.strip(), options=tuple(options))


def _normalize_plan(raw_plan: Any) -> dict[str, Any]:
    """Keep the View contract stable across model-specific plan shapes."""

    plan = default_plan()
    if isinstance(raw_plan, dict):
        plan["status"] = str(raw_plan.get("status") or plan["status"])
        plan["title"] = str(raw_plan.get("title") or raw_plan.get("goal") or plan["title"])
        steps = raw_plan.get("steps")
        if isinstance(steps, list) and steps:
            plan["steps"] = [str(step) for step in steps]
    elif raw_plan:
        plan["title"] = str(raw_plan)
    return plan


def _workflow_from_payload(payload: dict[str, Any], request: str = "") -> list[GeneratedCell]:
    raw_workflow = payload.get("workflow")
    if not isinstance(raw_workflow, list) or not raw_workflow:
        return workflow_for_request(request)
    cells = [_normalize_cell(cell, index) for index, cell in enumerate(raw_workflow)]
    if not cells:
        return workflow_for_request(request)
    validation = validate_workflow(cells)
    return cells if validation.valid else workflow_for_request(request)


def _decision_from_payload(payload: dict[str, Any]) -> dict[str, Any]:
    decision = default_decision_point()
    raw_decision = payload.get("decision_point")
    if isinstance(raw_decision, dict):
        decision["title"] = str(raw_decision.get("title") or decision["title"])
        decision["description"] = str(raw_decision.get("description") or decision["description"])
        decision["action"] = str(raw_decision.get("action") or decision["action"])
    return decision


def _normalize_cell(raw_cell: Any, index: int) -> GeneratedCell:
    if not isinstance(raw_cell, dict):
        return GeneratedCell(
            id=f"cell-{index + 1}",
            title=f"Step {index + 1}",
            purpose="Proposed implementation step",
            code="# Proposed code",
        )
    title = str(raw_cell.get("title") or raw_cell.get("name") or f"Step {index + 1}")
    value = raw_cell.get("value")
    code = raw_cell.get("code")
    if not code and value is not None:
        code = f"result = {value!r}"
    return GeneratedCell(
        id=str(raw_cell.get("id") or f"cell-{index + 1}"),
        title=title,
        purpose=str(raw_cell.get("purpose") or "Proposed implementation step"),
        code=str(code or "# Proposed code"),
        depends_on=[str(value) for value in raw_cell.get("depends_on", [])],
        agent_role=str(raw_cell.get("agent_role") or "Notebook specialist"),
        inputs=[str(value) for value in raw_cell.get("inputs", [])],
        outputs=[str(value) for value in raw_cell.get("outputs", [])],
        reports_to=str(raw_cell.get("reports_to") or "global-supervisor"),
    )
