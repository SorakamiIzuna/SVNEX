using System;
using System.Runtime.InteropServices;
using System.Threading;
using Community.VisualStudio.Toolkit;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Shell.Interop;
using SVNEX.Vsix.Options;
using SVNEX.Vsix.Services;
using SVNEX.Vsix.ToolWindows;
using Task = System.Threading.Tasks.Task;

[assembly: ProvideCodeBase(AssemblyName = "SVNEX.Core", Culture = "neutral", Version = "1.0.0.0", CodeBase = @"$PackageFolder$\SVNEX.Core.dll")]

namespace SVNEX.Vsix
{
    [PackageRegistration(UseManagedResourcesOnly = true, AllowsBackgroundLoading = true)]
    [InstalledProductRegistration("SVNEX - SVN Source Control for Visual Studio", "SVN Source Control Integration for Visual Studio", "0.1.4")]
    [ProvideMenuResource("Menus.ctmenu", 1)]
    [ProvideToolWindow(typeof(WorkingCopyToolWindow.Pane), Style = VsDockStyle.Tabbed, Window = ToolWindowGuids.SolutionExplorer)]
    [ProvideToolWindow(typeof(CommitGraphToolWindow.Pane), Style = VsDockStyle.Tabbed, Window = ToolWindowGuids.SolutionExplorer)]
    [ProvideToolWindow(typeof(MergeEditorToolWindow.Pane), Style = VsDockStyle.MDI, MultiInstances = true, Transient = true, DocumentLikeTool = true)]
    [ProvideOptionPage(typeof(OptionsProvider.GeneralOptionsPage), "SVNEX", "General", 0, 0, true)]
    [ProvideOptionPage(typeof(OptionsProvider.AiOptionsPage), "SVNEX", "AI Commit", 0, 0, true)]
    [ProvideAutoLoad(UIContextGuids80.SolutionExists, PackageAutoLoadFlags.BackgroundLoad)]
    [ProvideAutoLoad(UIContextGuids80.NoSolution, PackageAutoLoadFlags.BackgroundLoad)]
    [Guid(PackageGuids.PackageGuidString)]
    public sealed class SVNEXPackage : ToolkitPackage
    {
        protected override async Task InitializeAsync(CancellationToken cancellationToken, IProgress<ServiceProgressData> progress)
        {
            await JoinableTaskFactory.SwitchToMainThreadAsync(cancellationToken);
            this.RegisterToolWindows();
            await this.RegisterCommandsAsync();
            await SvnExtensionHost.Instance.InitializeAsync();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                SvnExtensionHost.Instance.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
