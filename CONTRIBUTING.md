# Contributing to AI-First Notebook

This repository is a research prototype exploring a Jupyter-native global
supervisor and localized cell companions. Contributions should preserve
ordinary Jupyter execution, editing, output, and provenance semantics.

## GitHub collaboration workflow

`Red-Hat-x-UCSD-CSE/jupyter-llm` is the private upstream repository. Contributors
do not push directly to it. Use the fork-and-pull workflow:

1. Fork the upstream repository to your personal GitHub account.
2. Clone your fork and add the upstream repository as `upstream`:

   ```bash
   git clone https://github.com/<your-github-user>/jupyter-llm.git
   cd jupyter-llm
   git remote add upstream https://github.com/Red-Hat-x-UCSD-CSE/jupyter-llm.git
   ```

3. Start each change from an up-to-date `upstream/main`:

   ```bash
   git fetch upstream
   git switch main
   git merge --ff-only upstream/main
   git switch -c <type>/<short-description>
   ```

   Use a descriptive branch name such as `feature/cell-companion-refinement`,
   `fix/provider-json-error`, or `docs/local-contributor-workflow`.
4. Make and test the change locally.
5. Push the feature branch to your fork, never to the upstream repository:

   ```bash
   git push -u origin <type>/<short-description>
   ```

6. Open a pull request from your fork's branch into
   `Red-Hat-x-UCSD-CSE/jupyter-llm:main`. Complete the pull-request template,
   describe the research or implementation impact, and include verification
   results or screenshots when the UI changes.
7. Address review feedback with additional commits on the same branch. A
   maintainer merges the approved pull request into `main`.

Keep your fork current after a merge:

```bash
git fetch upstream
git switch main
git merge --ff-only upstream/main
git push origin main
```

The upstream repository is configured so collaborators retain issue and
pull-request participation without upstream push access. Do not request or
share cluster credentials to bypass this workflow.

## Development loop

1. Read `RESEARCH_PROTOCOL.md`, `docs/KAGGLE_NOTEBOOK_CADENCE.md`, and
   `docs/LOCAL_DEVELOPMENT.md`.
2. Make the smallest change that supports the current research condition.
3. Run `make local-setup` once, then `make test` from the repository root.
4. Use `make local` for the deterministic notebook condition. Use
   `make local-live` only when an approved OpenAI-compatible endpoint is
   configured in the environment.
5. For labextension changes, run `make local-build` and verify the local
   notebook before changing the container image.
6. Record meaningful interaction or evaluation changes in `RESEARCH_JOURNAL.md`.

Do not commit model credentials, OpenShift tokens, `.env` files, cluster
Secrets, or generated dependency directories. Runtime credentials are
provided through OpenShift Secrets. The RHOAI deployment is described in
`deploy/rhoai/`.

The global supervisor owns sequence and approval. A localized cell agent owns
the executable content for its cell. New behavior must not create fabricated
cells or canned responses when the live provider is unavailable.
