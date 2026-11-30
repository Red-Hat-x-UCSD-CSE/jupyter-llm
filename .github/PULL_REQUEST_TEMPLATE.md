## Summary

<!-- What changed, and why is it needed? Keep this concise. -->

## Research or product impact

- [ ] No change to the evaluated interaction condition
- [ ] Changes the global supervisor behavior
- [ ] Changes the cell companion behavior
- [ ] Changes notebook execution, provenance, or branching semantics
- [ ] Changes the RHOAI deployment or provider boundary
- [ ] Changes the research instrumentation or evaluation condition

Describe the relevant impact:

## Verification

- [ ] `make test`
- [ ] `make local` verified when the notebook UI or interaction changed
- [ ] `make local-build` verified when the labextension changed
- [ ] RHOAI validation performed, if applicable

Verification details, screenshots, or notebook traces:

## Safety and scope

- [ ] No credentials, tokens, cluster Secrets, `.env` files, or generated dependency directories are committed
- [ ] The change does not fabricate cells or canned responses when the live provider is unavailable
- [ ] Documentation or `RESEARCH_JOURNAL.md` was updated when the research condition changed
- [ ] This pull request targets `Red-Hat-x-UCSD-CSE/jupyter-llm:main` from a contributor fork

## Reviewer notes

<!-- Call out tradeoffs, known limitations, or follow-up work. -->
