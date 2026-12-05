PYTHON ?= python3
JUPYTER ?= jupyter
NPM ?= npm
VENV ?= .venv
VENV_BIN := $(VENV)/bin

.PHONY: local-setup local-build test local local-live clean-local

local-setup:
	$(PYTHON) -m venv $(VENV)
	"$(VENV_BIN)/python" -m pip install --upgrade pip
	"$(VENV_BIN)/python" -m pip install -e ".[notebook,local]"
	$(NPM) --prefix labextension ci
	PATH="$(CURDIR)/$(VENV_BIN):$$PATH" SSL_CERT_FILE="$${SSL_CERT_FILE:-$$($(VENV_BIN)/python -m certifi)}" $(NPM) --prefix labextension run build
	mkdir -p "$(VENV)/share/jupyter/labextensions"
	ln -sfn "$(CURDIR)/labextension/jupyter_ai_first_labextension/labextension" "$(VENV)/share/jupyter/labextensions/jupyter-ai-first-labextension"

local-build:
	PATH="$(CURDIR)/$(VENV_BIN):$$PATH" SSL_CERT_FILE="$${SSL_CERT_FILE:-$$($(VENV_BIN)/python -m certifi)}" $(NPM) --prefix labextension run build
	mkdir -p "$(VENV)/share/jupyter/labextensions"
	ln -sfn "$(CURDIR)/labextension/jupyter_ai_first_labextension/labextension" "$(VENV)/share/jupyter/labextensions/jupyter-ai-first-labextension"

test:
	"$(VENV_BIN)/python" -m pytest -q
	cd labextension && node --no-warnings test/cellOrder.test.mjs 2>&1 | grep -v "Invalid access"
	cd labextension && node --no-warnings test/staleReads.test.mjs
	cd labextension && node --no-warnings test/planStatus.test.mjs
	cd labextension && node --no-warnings test/kernelCode.test.mjs
	cd labextension && node --no-warnings test/compareDiff.test.mjs

local:
	"$(VENV_BIN)/$(JUPYTER)" lab notebooks/ai_first_blank.ipynb

local-live:
	if test -f .env; then set -a; . ./.env; set +a; fi; AI_FIRST_DISABLE_DETERMINISTIC=true $(VENV_BIN)/$(JUPYTER) lab notebooks/ai_first_blank.ipynb

clean-local:
	rm -rf "$(VENV)"
