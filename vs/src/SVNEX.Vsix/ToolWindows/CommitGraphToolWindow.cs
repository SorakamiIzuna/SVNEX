using System;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows;
using Community.VisualStudio.Toolkit;
using Microsoft.VisualStudio.Imaging;
using Microsoft.VisualStudio.Shell;
using SVNEX.Vsix.Services;

namespace SVNEX.Vsix.ToolWindows
{
    public sealed class CommitGraphToolWindow : BaseToolWindow<CommitGraphToolWindow>
    {
        public override string GetTitle(int toolWindowId) => "SVNEX Commit Graph";

        public override Type PaneType => typeof(Pane);

        public override async Task<FrameworkElement> CreateAsync(int toolWindowId, CancellationToken cancellationToken)
        {
            await SvnExtensionHost.Instance.InitializeAsync();
            await Microsoft.VisualStudio.Shell.ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync(cancellationToken);
            var vm = new CommitGraphViewModel(SvnExtensionHost.Instance);
            return new CommitGraphControl(vm);
        }

        [Guid("867f0b9c-5d55-43a5-9f90-810e3f274c31")]
        internal sealed class Pane : ToolkitToolWindowPane
        {
            public Pane()
            {
                BitmapImageMoniker = KnownMonikers.History;
            }
        }
    }
}
