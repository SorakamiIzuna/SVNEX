.DEFAULT_GOAL := help

ifeq ($(OS),Windows_NT)
	NPM := npm.cmd
	NPX := npx.cmd
	MSBUILD := "C:\Program Files\Microsoft Visual Studio\18\Enterprise\MSBuild\Current\Bin\MSBuild.exe"
	VSIXINSTALLER := "C:\Program Files\Microsoft Visual Studio\18\Enterprise\Common7\IDE\VSIXInstaller.exe"
else
	NPM := npm
	NPX := npx
endif

.PHONY: help setup-vsc dev-vsc watch-vsc bundle-vsc build-vsc test-vsc check-vsc install-vsc clean-vsc build-vs test-vs install-vs clean-vs build test check

help:
	@echo SVNEX Monorepo Commands:
	@echo   [VS Code / Antigravity - vsc/]
	@echo   make setup-vsc    - Install npm dependencies in vsc/
	@echo   make dev-vsc      - Fast dev JS bundle in vsc/build
	@echo   make watch-vsc    - Watch vsc/src and rebuild on save
	@echo   make bundle-vsc   - Production JS bundle in vsc/build/extension.js
	@echo   make build-vsc    - Build VS Code .vsix in vsc/build/
	@echo   make test-vsc     - Run Vitest suite in vsc/
	@echo   make check-vsc    - Format check, typecheck, lint, test, and package vsc/
	@echo   make install-vsc  - Package and install dev VSIX to VS Code
	@echo   make clean-vsc    - Clean vsc/ build artifacts
	@echo   [Visual Studio IDE - vs/]
	@echo   make build-vs     - Build Release .vsix in vs/src/SVNEX.Vsix/bin/Release/
	@echo   make test-vs      - Run xUnit unit and integration tests in vs/
	@echo   make install-vs   - Launch VSIXInstaller for Visual Studio
	@echo   make clean-vs     - Clean vs/ build outputs
	@echo   [Combined]
	@echo   make build        - Build both vsc/ and vs/
	@echo   make test         - Run tests for both vsc/ and vs/
	@echo   make check        - Run full check for both vsc/ and vs/

setup-vsc:
	$(MAKE) -C vsc setup

dev-vsc:
	$(MAKE) -C vsc dev

watch-vsc:
	$(MAKE) -C vsc watch

bundle-vsc:
	$(MAKE) -C vsc bundle

build-vsc:
	$(MAKE) -C vsc build

test-vsc:
	$(MAKE) -C vsc test

check-vsc:
	$(MAKE) -C vsc check

install-vsc:
	$(MAKE) -C vsc install

clean-vsc:
	$(MAKE) -C vsc clean

build-vs:
	$(MSBUILD) vs\SVNEX.VisualStudio.sln /t:Restore,Rebuild /p:Configuration=Release /m /nr:false /v:minimal

test-vs:
	dotnet test vs\tests\SVNEX.Core.Tests\SVNEX.Core.Tests.csproj --configuration Release --verbosity minimal

install-vs:
	$(VSIXINSTALLER) vs\src\SVNEX.Vsix\bin\Release\SVNEX.Vsix.vsix

clean-vs:
	$(MSBUILD) vs\SVNEX.VisualStudio.sln /t:Clean /p:Configuration=Release /nr:false /v:minimal

build: build-vsc build-vs

test: test-vsc test-vs

check: check-vsc test-vs build-vs
