.DEFAULT_GOAL := help

ifeq ($(OS),Windows_NT)
	NPM := npm.cmd
	NPX := npx.cmd
	CODE := code.cmd
else
	NPM := npm
	NPX := npx
	CODE := code
endif

.PHONY: help setup dev watch bundle build fix format format-check lint lint-fix typecheck test test-watch check ls package install clean

help:
	@echo SVNEX Development Shortcuts:
	@echo   make build        - Build production bundle (/build/extension.js) + .vsix (/build/)
	@echo   make bundle       - Build production JS bundle only (/build/extension.js)
	@echo   make dev          - Fast dev build with sourcemaps (/build)
	@echo   make watch        - Watch src/ and rebuild automatically on save
	@echo   make fix          - Auto-format + ESLint --fix + TypeScript check
	@echo   make format       - Format src/ and test/ with Prettier
	@echo   make format-check - Verify Prettier formatting without writing
	@echo   make lint         - Run ESLint across src/ and test/
	@echo   make lint-fix     - Auto-fix ESLint warnings/errors
	@echo   make typecheck    - Run tsc --noEmit
	@echo   make test         - Run Vitest test suite once
	@echo   make test-watch   - Run Vitest in interactive watch mode
	@echo   make check        - Full verification (format-check, typecheck, lint, test, build)
	@echo   make ls           - List files included in VSIX package
	@echo   make package      - Package extension into /build/svnex-<version>.vsix
	@echo   make install      - Package into /build/svnex-dev.vsix and install to VS Code
	@echo   make setup        - Install dependencies via npm ci
	@echo   make clean        - Remove /build, out, coverage, and .vsix artifacts

setup:
	$(NPM) ci

dev:
	$(NPM) run build:dev

watch:
	$(NPM) run watch

bundle:
	$(NPM) run build

build:
	$(NPX) vsce package --out build/

format:
	$(NPM) run format

format-check:
	$(NPM) run format:check

lint:
	$(NPM) run lint

lint-fix:
	$(NPX) eslint src test --fix

typecheck:
	$(NPM) run typecheck

fix: format lint-fix typecheck

test:
	$(NPM) test

test-watch:
	$(NPM) run test:watch

check: format-check typecheck lint test build

ls:
	$(NPX) vsce ls

package:
	$(NPM) run package

install:
	$(NPX) vsce package --out build/svnex-dev.vsix
	$(CODE) --install-extension build/svnex-dev.vsix --force

clean:
	node -e "const fs=require('node:fs');for(const p of ['build','out','coverage'])fs.rmSync(p,{recursive:true,force:true});for(const f of fs.readdirSync('.'))if(f.endsWith('.vsix'))fs.rmSync(f,{force:true});"
