.DEFAULT_GOAL := help

ifeq ($(OS),Windows_NT)
	NPM := npm.cmd
	NPX := npx.cmd
	MSBUILD := "C:/Program Files/Microsoft Visual Studio/18/Enterprise/MSBuild/Current/Bin/MSBuild.exe"
	VSIXINSTALLER := "C:/Program Files/Microsoft Visual Studio/18/Enterprise/Common7/IDE/VSIXInstaller.exe"
else
	NPM := npm
	NPX := npx
endif

.PHONY: help vsc-setup vsc-dev vsc-watch vsc-bundle vsc-build vsc-test vsc-check vsc-install vsc-clean vs-build vs-test vs-install vs-clean check

help:
	@echo SVNEX Monorepo Commands:
	@echo   --- VS Code / Antigravity (vsc/) ---
	@echo   make vsc-setup    - Install npm dependencies in vsc/
	@echo   make vsc-dev      - Fast dev JS bundle in vsc/build
	@echo   make vsc-watch    - Watch vsc/src and rebuild on save
	@echo   make vsc-bundle   - Production JS bundle in vsc/build/extension.js
	@echo   make vsc-build    - Build VS Code .vsix in vsc/build/
	@echo   make vsc-test     - Run Vitest suite in vsc/
	@echo   make vsc-check    - Format check, typecheck, lint, test, and package vsc/
	@echo   make vsc-install  - Package and install dev VSIX to VS Code
	@echo   make vsc-clean    - Clean vsc/ build artifacts
	@echo.
	@echo   --- Visual Studio IDE (vs/) ---
	@echo   make vs-build     - Build Release .vsix in vs/src/SVNEX.Vsix/bin/Release/
	@echo   make vs-test      - Run xUnit unit & integration tests in vs/
	@echo   make vs-install   - Launch VSIXInstaller for Visual Studio
	@echo   make vs-clean     - Clean vs/ build outputs
	@echo.
	@echo   make check        - Run full check for both vsc/ and vs/

vsc-setup:
	$(MAKE) -C vsc setup

vsc-dev:
	$(MAKE) -C vsc dev

vsc-watch:
	$(MAKE) -C vsc watch

vsc-bundle:
	$(MAKE) -C vsc bundle

vsc-build:
	$(MAKE) -C vsc build

vsc-test:
	$(MAKE) -C vsc test

vsc-check:
	$(MAKE) -C vsc check

vsc-install:
	$(MAKE) -C vsc install

vsc-clean:
	$(MAKE) -C vsc clean

vs-build:
	$(MSBUILD) vs/SVNEX.VisualStudio.sln /t:Restore,Build /p:Configuration=Release /m /v:minimal

vs-test:
	dotnet test vs/tests/SVNEX.Core.Tests/SVNEX.Core.Tests.csproj --configuration Release --verbosity minimal

vs-install:
	$(VSIXINSTALLER) vs/src/SVNEX.Vsix/bin/Release/SVNEX.Vsix.vsix

vs-clean:
	$(MSBUILD) vs/SVNEX.VisualStudio.sln /t:Clean /p:Configuration=Release /v:minimal

check: vsc-check vs-test vs-build
